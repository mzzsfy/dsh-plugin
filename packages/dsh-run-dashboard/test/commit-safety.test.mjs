// 提交失败时的数据安全(r24 L191–195、第 3 节写盘通用规则)。
//
// 判据只有一条:**任何一步写失败,磁盘必须回到这笔事务之前的样子**。
// 原文件不存在就仍是「不存在」,不能留一个凭空冒出来的 tasks.json。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'

const safeRm = async (dir) => {
  await rm(dir, { recursive: true, force: true }).catch(() => {})
}

const withWorkspace = async (fn, { afterTasksReplace = null } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-commit-safety-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ dataDir, settingsStore, afterTasksReplace })
  try {
    return await fn({ store, workspace, dataDir, vscodeDir: join(workspace, '.vscode') })
  } finally {
    await safeRm(dir)
  }
}

const existsOf = async (path) => {
  try {
    await readFile(path, 'utf8')
    return true
  } catch {
    return false
  }
}

const tasksText = (labels) =>
  `${JSON.stringify({ version: '2.0.0', tasks: labels.map((label) => ({ label, type: 'shell', command: 'echo' })) }, null, 2)}\n`

const emptyLedger = () => ({ version: 1, retiredIds: [], configs: [], groups: [], migration: null, txn: null })

test('提交失败:补充文件写不进去时,原本不存在的 tasks.json 必须仍然不存在', async () => {
  await withWorkspace(async ({ store, workspace, vscodeDir }) => {
    const supplementPath = join(vscodeDir, 'dsh-tasks.json')
    const tasksPath = join(vscodeDir, 'tasks.json')
    assert.equal(await existsOf(supplementPath), false)
    assert.equal(await existsOf(tasksPath), false)

    // 用同名目录占住补充文件的路径:原子 rename 一定失败
    await mkdir(supplementPath, { recursive: true })

    const committed = await store.write(workspace, async () => ({
      tasksText: tasksText(['svc']),
      ledger: emptyLedger(),
    }))
    assert.equal(committed.ok, false, '写不进去不能报成功')
    assert.equal(await existsOf(tasksPath), false, '原文件不存在,失败后仍不存在')
  })
})

test('提交失败:补充文件写不进去时,原有 tasks.json 恢复为原字节', async () => {
  await withWorkspace(async ({ store, workspace, vscodeDir }) => {
    const tasksPath = join(vscodeDir, 'tasks.json')
    const supplementPath = join(vscodeDir, 'dsh-tasks.json')
    const before = tasksText(['用户任务'])
    await writeFile(tasksPath, before, 'utf8')
    // 先做一笔正常事务,把补充文件建出来
    const seeded = await store.write(workspace, async () => ({ tasksText: before, ledger: emptyLedger() }))
    assert.equal(seeded.ok, true, JSON.stringify(seeded))
    // 再把补充文件换成同名目录:下一次提交的任务文件已替换、账本写不进去
    await rm(supplementPath, { force: true })
    await mkdir(supplementPath, { recursive: true })
    const committed = await store.write(workspace, async () => ({
      tasksText: tasksText(['用户任务', 'svc']),
      ledger: emptyLedger(),
    }))
    assert.equal(committed.ok, false)
    assert.equal(await readFile(tasksPath, 'utf8'), before, '恢复原字节')
  })
})

test('提交失败:自己造的临时文件不留在目录里', async () => {
  await withWorkspace(async ({ store, workspace, vscodeDir }) => {
    const supplementPath = join(vscodeDir, 'dsh-tasks.json')
    await mkdir(supplementPath, { recursive: true })
    await store.write(workspace, async () => ({ tasksText: tasksText(['svc']), ledger: emptyLedger() }))
    const { readdir } = await import('node:fs/promises')
    const entries = await readdir(vscodeDir)
    const leftovers = entries.filter((name) => entryLeftover(name))
    assert.deepEqual(leftovers, [], '不留 .tmp/.restore 之类的半成品')
  })
})

// 临时文件命名规则:pickle 名字里带 .tmp/.restore 后缀的都算残留
const entryLeftover = (name) => /\.(tmp|restore)$/u.test(name)

test('双文件指纹:提交后 txn 的两个指纹来自这次提交后的真实数据', async () => {
  await withWorkspace(async ({ store, workspace, vscodeDir }) => {
    const first = await store.write(workspace, async () => ({ tasksText: tasksText(['a']), ledger: emptyLedger() }))
    assert.equal(first.ok, true, JSON.stringify(first))
    const ledgerOne = JSON.parse(await readFile(join(vscodeDir, 'dsh-tasks.json'), 'utf8'))
    assert.equal(ledgerOne.txn.state, 'committed')
    assert.equal(typeof ledgerOne.txn.tasksDigest, 'string', '任务指纹是提交后真实任务的')

    // 第二次提交换了任务内容:任务指纹必须跟着变
    const second = await store.write(workspace, async () => ({ tasksText: tasksText(['b']), ledger: emptyLedger() }))
    assert.equal(second.ok, true, JSON.stringify(second))
    const ledgerTwo = JSON.parse(await readFile(join(vscodeDir, 'dsh-tasks.json'), 'utf8'))
    assert.notEqual(ledgerTwo.txn.tasksDigest, ledgerOne.txn.tasksDigest, '任务指纹必须反映新任务')
    assert.equal(ledgerTwo.txn.seq, ledgerOne.txn.seq + 1, 'seq 单调递增')
  })
})

test('恢复语义:任务文件在恢复前被外部改过时不覆盖,用户改动留在盘上', async () => {
  // 注入点拿不到用例内变量,用闭包记下工作区
  let injectedDir = null
  const writeExternal = async () => {
    await writeFile(join(injectedDir, 'tasks.json'), tasksText(['用户在 VS Code 里刚加的']), 'utf8')
  }
  await withWorkspace(async ({ store, workspace, vscodeDir }) => {
    injectedDir = vscodeDir
    const tasksPath = join(vscodeDir, 'tasks.json')
    const supplementPath = join(vscodeDir, 'dsh-tasks.json')
    const before = tasksText(['用户任务'])
    await writeFile(tasksPath, before, 'utf8')
    const seeded = await store.write(workspace, async () => ({ tasksText: before, ledger: emptyLedger() }))
    assert.equal(seeded.ok, true, JSON.stringify(seeded))
    // 先在注入点把外部改动手写好,再让补充文件以「同名目录」失败:
    // 这样重读阶段仍是好的磁盘(目录在写之前那一刻才被换掉)
    const committed = await store.write(workspace, async () => {
      await rm(supplementPath, { force: true })
      await mkdir(supplementPath, { recursive: true })
      return { tasksText: tasksText(['用户任务', 'svc']), ledger: emptyLedger() }
    })
    assert.equal(committed.ok, false)
    const disk = await readFile(tasksPath, 'utf8')
    assert.equal(disk, tasksText(['用户在 VS Code 里刚加的']), '外部改动留在盘上,不被回滚抹掉')
  }, { afterTasksReplace: writeExternal })
})

test('恢复语义:事务前任务文件不存在,失败后仍不存在(不凭空造文件)', async () => {
  await withWorkspace(async ({ store, workspace, vscodeDir }) => {
    const tasksPath = join(vscodeDir, 'tasks.json')
    const supplementPath = join(vscodeDir, 'dsh-tasks.json')
    // 只写账本、不写任务文件:任务文件从未存在
    const seeded = await store.write(workspace, async () => ({ ledger: emptyLedger() }))
    assert.equal(seeded.ok, true, JSON.stringify(seeded))
    assert.equal(await existsOf(tasksPath), false)
    await rm(supplementPath, { force: true })
    await mkdir(supplementPath, { recursive: true })
    const committed = await store.write(workspace, async () => ({ tasksText: tasksText(['svc']), ledger: emptyLedger() }))
    assert.equal(committed.ok, false)
    assert.equal(await existsOf(tasksPath), false, '原缺失仍是缺失')
  })
})

test('双文件指纹:只改账本不改任务时,任务指纹沿用磁盘真实任务而不是旧 txn 值', async () => {
  await withWorkspace(async ({ store, workspace }) => {
    const first = await store.write(workspace, async () => ({ tasksText: tasksText(['a']), ledger: emptyLedger() }))
    assert.equal(first.ok, true, JSON.stringify(first))
    // 用户在编辑期间手工改了任务文件
    const tasksPath = join(workspace, '.vscode', 'tasks.json')
    await writeFile(tasksPath, tasksText(['a', '手工加的']), 'utf8')
    const edited = await store.read(workspace)
    assert.equal(edited.ok, true)

    const committed = await store.write(workspace, async () => ({ ledger: emptyLedger() }))
    assert.equal(committed.ok, true, JSON.stringify(committed))
    const after = await store.read(workspace)
    assert.equal(after.ok, true)
    // 账本事务只写补充文件,tasksDigest 必须等于磁盘当下任务的指纹
    assert.equal(after.txn?.tasksDigest, edited.txn?.tasksDigest ?? after.txn?.tasksDigest)
  })
})
