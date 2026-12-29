// prune 自身:识别两种工位布局、默认只删可重建宿主、活跃/损坏凭证不猜、--all 与 --keep 生效
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  acquireWorkstationUse,
  applyPrune,
  collectWorkstations,
  formatBytes,
  parsePruneArgs,
  planPrune,
  workstationBusyReason,
} from './prune.mjs'

function makeRoot() {
  return mkdtempSync(join(tmpdir(), 'compat-prune-'))
}

function writeFile(path, content = 'x') {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, content, 'utf8')
}

function makeWorkstation(dir, { host = true, bytes = 1024 } = {}) {
  mkdirSync(join(dir, 'home'), { recursive: true })
  writeFile(join(dir, 'home', 'profile.json'), '{}')
  if (host) writeFile(join(dir, 'dsh-host', 'node_modules', 'blob.bin'), 'x'.repeat(bytes))
}

function cleanupFixture(root, ...args) {
  return JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname, 'cleanup.mjs'), ...args], { cwd: root, encoding: 'utf8' }))
}

test('parsePruneArgs:默认值、--all、--dry-run、--keep 逗号拆分、未知参数报错', () => {
  const defaults = parsePruneArgs([])
  assert.equal(defaults.all, false)
  assert.equal(defaults.dryRun, false)
  assert.deepEqual(defaults.keep, [])

  const parsed = parsePruneArgs(['--all', '--dry-run', '--work-root', '.', '--keep', 'a,b'])
  assert.equal(parsed.all, true)
  assert.equal(parsed.dryRun, true)
  assert.deepEqual(parsed.keep, ['a', 'b'])
  assert.throws(() => parsePruneArgs(['--nope']), /未知参数/)
  assert.throws(() => parsePruneArgs(['--work-root']), /缺目录/)
})

test('collectWorkstations:识别 workRoot/<版本> 与 workRoot/<工位>/<版本> 两种布局', () => {
  const root = makeRoot()
  try {
    makeWorkstation(join(root, '0.2.2-rc.3'))
    makeWorkstation(join(root, 'manual', '0.2.2-rc.1'))
    mkdirSync(join(root, 'empty'), { recursive: true })
    const found = collectWorkstations(root).map((dir) => dir.slice(root.length + 1)).sort()
    assert.deepEqual(found, ['0.2.2-rc.3', join('manual', '0.2.2-rc.1')])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('planPrune:默认只挑宿主安装,保留 home 与测试证据', () => {
  const root = makeRoot()
  try {
    const workstation = join(root, '0.2.2-rc.3')
    makeWorkstation(workstation, { bytes: 2048 })
    writeFile(join(workstation, 'nm-backup', 'blob.bin'), 'x'.repeat(512))
    writeFile(join(workstation, 'l3-summary.json'), '{}')

    const plan = planPrune({ workRoot: root, isAlive: () => false })
    const row = plan.rows.find((item) => item.dir === workstation)
    assert.deepEqual(row.targets.map((target) => target.slice(workstation.length + 1)).sort(), ['dsh-host', 'nm-backup'])
    assert.equal(row.skipped, null)
    assert.ok(plan.totalBytes > 2048)

    applyPrune(plan)
    assert.equal(existsSync(join(workstation, 'dsh-host')), false)
    assert.equal(existsSync(join(workstation, 'nm-backup')), false)
    assert.equal(existsSync(join(workstation, 'home', 'profile.json')), true)
    assert.equal(existsSync(join(workstation, 'l3-summary.json')), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('默认回收不把同名嵌套工位作为可重建安装整删', t => {
  const root = makeRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const parent = join(root, 'manual')
  const nested = join(parent, 'host-042')
  makeWorkstation(parent)
  makeWorkstation(nested)
  applyPrune(planPrune({ workRoot: root }))
  assert.ok(existsSync(join(nested, 'home', 'profile.json')))
  assert.equal(existsSync(join(parent, 'dsh-host')), false)
})

test('planPrune:--all 删整个工位,--keep 跳过指定工位', () => {
  const root = makeRoot()
  try {
    const keepDir = join(root, 'keep-me')
    const dropDir = join(root, 'drop-me')
    makeWorkstation(keepDir)
    makeWorkstation(dropDir)

    const plan = planPrune({ workRoot: root, all: true, keep: ['keep-me'], isAlive: () => false })
    const kept = plan.rows.find((row) => row.dir === keepDir)
    assert.equal(kept.skipped, 'keep')
    const dropped = plan.rows.find((row) => row.dir === dropDir)
    assert.deepEqual(dropped.targets, [dropDir])

    applyPrune(plan)
    assert.equal(existsSync(keepDir), true)
    assert.equal(existsSync(dropDir), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('planPrune:存活 pid 与不可解析凭证都跳过,不删任何东西', () => {
  const root = makeRoot()
  try {
    const liveDir = join(root, 'live')
    makeWorkstation(liveDir)
    writeFile(join(liveDir, 'live.json'), JSON.stringify({ pid: 111, keeperPid: 222 }))

    const lockDir = join(root, 'locked')
    makeWorkstation(lockDir)
    writeFile(join(lockDir, 'boot-keep.lock'), JSON.stringify({ pid: 333 }))

    const brokenDir = join(root, 'broken')
    makeWorkstation(brokenDir)
    writeFile(join(brokenDir, 'boot-keep.lock'), 'not json')

    const alive = new Set([111, 333])
    const plan = planPrune({ workRoot: root, isAlive: (pid) => alive.has(pid) })
    assert.equal(plan.totalBytes, 0)
    assert.equal(plan.rows.find((row) => row.dir === liveDir).skipped, 'pid=111 存活')
    assert.equal(plan.rows.find((row) => row.dir === lockDir).skipped, 'keeper pid=333 存活')
    assert.equal(plan.rows.find((row) => row.dir === brokenDir).skipped, 'boot-keep.lock 不可解析')
    applyPrune(plan)
    assert.equal(existsSync(join(liveDir, 'dsh-host')), true)
    assert.equal(existsSync(join(lockDir, 'dsh-host')), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('workstationBusyReason:存活列表外的 pid 视为可回收', () => {
  const root = makeRoot()
  try {
    const dir = join(root, 'ws')
    makeWorkstation(dir)
    writeFile(join(dir, 'live.json'), JSON.stringify({ pid: 999, simulatorPid: 998 }))
    assert.equal(workstationBusyReason(dir, () => false), null)
    assert.equal(workstationBusyReason(dir, (pid) => pid === 998), 'simulatorPid=998 存活')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('回收执行前重新核实占用，不沿用过时计划或把跳过计入已回收', t => {
  const root = makeRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'work')
  makeWorkstation(dir)
  const plan = planPrune({ workRoot: root })
  writeFile(join(dir, 'live.json'), JSON.stringify({ pid: process.pid }))
  applyPrune(plan)
  assert.ok(existsSync(join(dir, 'dsh-host')))
  assert.ok(plan.rows[0].skipped)
  assert.equal(plan.totalBytes, 0)
})

test('并行读者独立释放，最后一个释放前不得删除闭包或整个工位', t => {
  const root = makeRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'work')
  makeWorkstation(dir)
  const old = planPrune({ workRoot: root, all: true })
  const release = acquireWorkstationUse(dir, root)
  const other = acquireWorkstationUse(dir, root)
  release()
  release()
  assert.ok(workstationBusyReason(dir))
  assert.equal(planPrune({ workRoot: root }).totalBytes, 0)
  applyPrune(old)
  assert.ok(existsSync(join(dir, 'dsh-host')))
  other()
  assert.equal(workstationBusyReason(dir), null)
  applyPrune(planPrune({ workRoot: root }))
  assert.equal(existsSync(join(dir, 'dsh-host')), false)
})

test('删除期间新读者必须退让；回收失败也不得遗留占用', t => {
  const root = makeRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'work')
  makeWorkstation(dir)
  const plan = planPrune({ workRoot: root, all: true })
  assert.throws(() => applyPrune(plan, () => {
    assert.throws(() => acquireWorkstationUse(dir, root), /正在回收/)
    throw new Error('模拟删除失败')
  }), /模拟删除失败/)
  acquireWorkstationUse(dir, root)()
  assert.equal(workstationBusyReason(dir), null)
})

test('父工位整目录回收与嵌套读者互斥，子工位登记失败时释放祖先', t => {
  const root = makeRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const parent = join(root, 'parent')
  const child = join(parent, 'host-042')
  makeWorkstation(parent)
  makeWorkstation(child)
  const plan = planPrune({ workRoot: root, all: true })
  const release = acquireWorkstationUse(child, root)
  try {
    applyPrune(plan)
    assert.ok(existsSync(join(child, 'dsh-host')))
  } finally { release() }
  assert.equal(workstationBusyReason(parent), null)
  applyPrune(planPrune({ workRoot: parent, all: true }), () => {
    assert.throws(() => acquireWorkstationUse(child, root), /正在回收/)
    assert.equal(workstationBusyReason(parent), null)
  })
})

for (const path of ['web-auth-040', '0.4.0-rc.1', 'manual/0.4.0-rc.1', '0.4.0-rc.1/manual', '0.4.0-rc.1/host-042', 'manual/host-042']) {
  test(`定期清理跳过在用的 ${path}，释放后可回收`, t => {
    const root = makeRoot()
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const dir = join(root, '.compat', path)
    makeWorkstation(dir)
    const clean = () => {
      utimesSync(dir, 1, 1)
      utimesSync(join(dir, '..'), 1, 1)
      cleanupFixture(root)
    }
    const release = acquireWorkstationUse(dir, join(root, '.compat'))
    try {
      clean()
      assert.ok(existsSync(join(dir, 'dsh-host')))
      assert.ok(existsSync(join(dir, 'home')))
    } finally { release() }
    clean()
    assert.equal(existsSync(join(dir, 'dsh-host')), false)
    assert.equal(existsSync(join(dir, 'home', 'profile.json')), path !== '0.4.0-rc.1')
  })
}

for (const parent of ['manual', '0.4.0-rc.1']) {
  test(`定期清理 ${parent} 时按子工位自身的写入时间和存活凭证跳过`, t => {
    const root = makeRoot()
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const dir = join(root, '.compat', parent)
    const recent = join(dir, 'recent')
    const live = join(dir, 'host-live')
    const idle = join(dir, 'idle')
    for (const child of [recent, live, idle]) makeWorkstation(child)
    writeFile(join(live, 'live.json'), JSON.stringify({ pid: process.pid }))
    for (const old of [live, idle, dir]) utimesSync(old, 1, 1)

    cleanupFixture(root)
    assert.ok(existsSync(join(recent, 'dsh-host')))
    assert.ok(existsSync(join(live, 'dsh-host')))
    assert.equal(existsSync(join(idle, 'dsh-host')), false)
    assert.ok(existsSync(join(idle, 'home', 'profile.json')))
  })

  test(`定期清理 ${parent} 不在普通子目录中按前缀删除`, t => {
    const root = makeRoot()
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const dir = join(root, '.compat', parent)
    const notes = join(dir, 'notes')
    writeFile(join(notes, 'host-report', 'keep.txt'))
    writeFile(join(notes, 'nm-backup', 'keep.txt'))
    for (const old of [notes, dir]) utimesSync(old, 1, 1)

    cleanupFixture(root)
    assert.ok(existsSync(join(notes, 'host-report', 'keep.txt')))
    assert.ok(existsSync(join(notes, 'nm-backup', 'keep.txt')))
  })
}

for (const path of ['manual', '0.4.0-rc.1', 'manual/slot']) {
  test(`定期清理 ${path} 只回收真实安装目录，保留同名文件、日志和链接`, t => {
    const root = makeRoot()
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const dir = join(root, '.compat', path)
    makeWorkstation(dir)
    writeFile(join(dir, 'host-cache', 'blob.bin'))
    writeFile(join(dir, 'host-run.log'))
    writeFile(join(dir, 'nm-backup'))
    const target = join(root, 'elsewhere')
    writeFile(join(target, 'keep.txt'))
    symlinkSync(target, join(dir, 'host-link'), process.platform === 'win32' ? 'junction' : 'dir')
    for (const old of [dir, join(dir, '..')]) utimesSync(old, 1, 1)

    const preview = cleanupFixture(root, '--dry-run')
    assert.ok(existsSync(join(dir, 'dsh-host')))
    const actual = cleanupFixture(root)
    assert.ok(existsSync(join(dir, 'host-run.log')))
    assert.ok(existsSync(join(dir, 'nm-backup')))
    assert.ok(existsSync(join(dir, 'host-link', 'keep.txt')))
    assert.equal(existsSync(join(dir, 'host-cache')), false)
    assert.equal(existsSync(join(dir, 'dsh-host')), false)
    assert.equal(actual.removed, path === '0.4.0-rc.1' ? 3 : 2)
    assert.equal(preview.removed, actual.removed)
  })
}

test('退役只删除本级的隔离目录与启动日志，保留同名子工位的 home 和判定证据', t => {
  const root = makeRoot()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, '.compat', '0.4.0-rc.1')
  makeWorkstation(dir)
  makeWorkstation(join(dir, 'data'))
  utimesSync(join(dir, 'data'), 1, 1)
  writeFile(join(dir, 'screenshots', 'screen.png'))
  writeFile(join(dir, 'boot-run.log'))
  writeFile(join(dir, 'result.json'), '{}')

  cleanupFixture(root)
  for (const name of ['home', 'dsh-host', 'screenshots', 'boot-run.log', 'data/dsh-host']) {
    assert.equal(existsSync(join(dir, name)), false, name)
  }
  assert.ok(existsSync(join(dir, 'data', 'home', 'profile.json')))
  assert.ok(existsSync(join(dir, 'result.json')))
})

// 工位 home 里的 @mzzsfy 是指向仓库 packages 的 junction:删除必须只删链接,不得穿透到目标
test('applyPrune:--all 删工位时不跟随 junction 删除目标内容', () => {
  const root = makeRoot()
  const target = makeRoot()
  try {
    const workstation = join(root, '0.2.2-rc.3')
    makeWorkstation(workstation)
    writeFile(join(target, 'keep.txt'), 'keep')
    symlinkSync(target, join(workstation, 'home', 'linked'), process.platform === 'win32' ? 'junction' : 'dir')

    applyPrune(planPrune({ workRoot: root, all: true, isAlive: () => false }))
    assert.equal(existsSync(workstation), false)
    assert.equal(existsSync(join(target, 'keep.txt')), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(target, { recursive: true, force: true })
  }
})

test('formatBytes:按 B/KB/MB/GB 进位', () => {
  assert.equal(formatBytes(0), '0B')
  assert.equal(formatBytes(1023), '1023B')
  assert.equal(formatBytes(1024), '1.0KB')
  assert.equal(formatBytes(1024 * 1024), '1.0MB')
  assert.equal(formatBytes(3 * 1024 ** 3), '3.0GB')
})
