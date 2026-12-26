// 回收站命令构造测试:平台分支与参数、执行失败传播。真实回收只供人工显式运行。

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm, access, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { TRASH_ENV_NAME, moveToQuarantine, restoreFromQuarantine, trashCommandFor, trashPath } from '../src/trash.mjs'

test('Windows 走 PowerShell VisualBasic 回收站,路径经环境变量传递', () => {
  const cmd = trashCommandFor('win32', 'C:\\logs\\a.jsonl')
  assert.equal(cmd.file, 'powershell.exe')
  assert.equal(cmd.env[TRASH_ENV_NAME], 'C:\\logs\\a.jsonl')
  assert.ok(cmd.args.some((arg) => arg.includes('SendToRecycleBin')))
  // 路径不得进入 argv:-Command 会把 argv 空格重拼接进命令文本,存在断裂与注入面
  assert.ok(cmd.args.every((arg) => arg !== 'C:\\logs\\a.jsonl'))
})

test('macOS 走 Finder 回收站', () => {
  const cmd = trashCommandFor('darwin', '/tmp/a.jsonl')
  assert.equal(cmd.file, 'osascript')
  assert.ok(cmd.args.includes('/tmp/a.jsonl'))
})

test('Linux 走 gio trash', () => {
  const cmd = trashCommandFor('linux', '/tmp/a.jsonl')
  assert.equal(cmd.file, 'gio')
  assert.deepEqual(cmd.args, ['trash', '/tmp/a.jsonl'])
})

test('Windows 脚本按 PSIsContainer 分派 DeleteDirectory / DeleteFile', () => {
  const cmd = trashCommandFor('win32', 'C:\\logs\\a.jsonl')
  const script = cmd.args.find((arg) => arg.includes('DeleteDirectory'))
  assert.ok(script.includes('PSIsContainer'))
  assert.ok(script.includes('DeleteFile'))
  assert.ok(script.includes('exit 1'))
  // 脚本从环境变量取路径:变量名与宿主半区约定一致
  assert.ok(script.includes('$env:' + TRASH_ENV_NAME))
})

for (const filename of ['a.jsonl', 'a b.jsonl']) {
  test(`SES-05 Windows 注入回收执行器: ${filename}`, async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'dsh trash test '))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const file = path.join(dir, filename)
    const target = path.join(dir, 'recycled')
    await writeFile(file, '{"header":1}\n')
    await trashPath(file, { platform: 'win32', async run(command, args, { env }) {
      assert.equal(command, 'powershell.exe')
      assert.equal(env.DSH_TRASH_PATH, file)
      assert.ok(!args.join(' ').includes(file))
      await rename(env.DSH_TRASH_PATH, target)
    } })
    await assert.rejects(access(file), { code: 'ENOENT' })
    assert.equal(await readFile(target, 'utf8'), '{"header":1}\n')
  })
}

test('trashPath 向执行器传递超时配置', async () => {
  const captured = []
  const run = async (file, args, options) => { captured.push(options) }
  await trashPath('C:\\x\\a.jsonl', { platform: 'linux', run })
  assert.equal(captured[0].timeout, 60 * 1000)
  await trashPath('C:\\x\\a.jsonl', { platform: 'linux', run, timeoutMs: 5 * 1000 })
  assert.equal(captured[1].timeout, 5 * 1000)
})

test('SES-03 同时戳同名目录互不覆盖；还原到已有空目录也必须拒绝', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'sm-occupied-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const original = path.join(base, 's1')
  async function stage(text) {
    await mkdir(original)
    await writeFile(path.join(original, 'log'), text)
    return moveToQuarantine(original, path.join(base, 'held'), { now: () => 123 })
  }
  const first = await stage('first')
  const second = await stage('second')
  await mkdir(original)
  await assert.rejects(restoreFromQuarantine(first, original))
  assert.equal(await readFile(path.join(first, 'log'), 'utf8'), 'first')
  assert.equal(await readFile(path.join(second, 'log'), 'utf8'), 'second')
})

test('SES-03 跨盘复制中日志新增内容，必须保留更新的原目录', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'sm-cross-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const from = path.join(base, 's1')
  const log = path.join(from, 'session.jsonl')
  await mkdir(from)
  await writeFile(log, 'before')
  const fs = await import('node:fs/promises')
  await assert.rejects(moveToQuarantine(from, path.join(base, 'held'), { fs: { ...fs,
    async rename() { throw Object.assign(new Error('cross device'), { code: 'EXDEV' }) },
    async cp(...args) { await fs.cp(...args); await writeFile(log, 'new content') },
  } }), /源目录变化/)
  assert.equal(await readFile(log, 'utf8'), 'new content')
})

test('SES-03 跨盘复制目标已存在，保留原位置与暂存两份，不合并', async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), 'sm-cross-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const held = path.join(base, 'held')
  const original = path.join(base, 'original')
  await mkdir(held)
  await writeFile(path.join(held, 'log'), 'held')
  const fs = { ...await import('node:fs/promises'), async rename() {
    await mkdir(original)
    await writeFile(path.join(original, 'log'), 'current')
    throw Object.assign(new Error('cross device'), { code: 'EXDEV' })
  } }
  await assert.rejects(restoreFromQuarantine(held, original, { fs }))
  assert.equal(await readFile(path.join(original, 'log'), 'utf8'), 'current')
  assert.equal(await readFile(path.join(held, 'log'), 'utf8'), 'held')
})

// Given 回收区目录不存在与同名基名, When moveToQuarantine, Then 目录整体搬入回收区
// 且返回唯一暂存路径(原路径消失,暂存路径存在)
test('moveToQuarantine:目录整体搬入回收区并返回暂存路径(真实 rename)', { skip: process.platform !== 'win32' && process.platform !== 'linux' && process.platform !== 'darwin' }, async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'dsh-quarantine-'))
  const quarantineDir = path.join(base, 'held')
  const artifactDir = path.join(base, 'sess-1')
  await mkdir(path.join(artifactDir, 'inner'), { recursive: true })
  await writeFile(path.join(artifactDir, 'inner', 'a.jsonl'), '{"header":1}\n')
  try {
    const heldPath = await moveToQuarantine(artifactDir, quarantineDir)
    assert.ok(heldPath.startsWith(quarantineDir), '暂存路径应在回收区目录内')
    await assert.rejects(access(artifactDir), '原路径应消失')
    const moved = await readFile(path.join(heldPath, 'inner', 'a.jsonl'), 'utf8')
    assert.equal(moved, '{"header":1}\n')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('moveToQuarantine:EXDEV 模拟跨盘，真实复制并整组移回', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'sm-exdev-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const source = path.join(base, 's1')
  const nested = path.join('nested', 'log')
  await mkdir(path.join(source, 'nested'), { recursive: true })
  await writeFile(path.join(source, nested), 'original')
  const fs = { ...await import('node:fs/promises'), async rename() {
    throw Object.assign(new Error('cross-device'), { code: 'EXDEV' })
  } }
  const held = await moveToQuarantine(source, path.join(base, 'held'), { fs })
  await assert.rejects(access(source))
  assert.equal(await readFile(path.join(held, nested), 'utf8'), 'original')
  await restoreFromQuarantine(held, source, { fs })
  await assert.rejects(access(held))
  assert.equal(await readFile(path.join(source, nested), 'utf8'), 'original')
})

// Given 回收区暂存的目录与空缺的原位置, When restoreFromQuarantine, Then 目录回到原位置且暂存消失
test('restoreFromQuarantine:移回原位置且暂存消失(真实 rename)', { skip: process.platform !== 'win32' && process.platform !== 'linux' && process.platform !== 'darwin' }, async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'dsh-quarantine-'))
  const quarantineDir = path.join(base, 'held')
  const originalDir = path.join(base, 'sess-2')
  await mkdir(path.join(originalDir, 'inner'), { recursive: true })
  await writeFile(path.join(originalDir, 'inner', 'a.jsonl'), '{"header":1}\n')
  try {
    const heldPath = await moveToQuarantine(originalDir, quarantineDir)
    await restoreFromQuarantine(heldPath, originalDir)
    await assert.rejects(access(heldPath), '暂存路径应消失')
    const restored = await readFile(path.join(originalDir, 'inner', 'a.jsonl'), 'utf8')
    assert.equal(restored, '{"header":1}\n')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

// Given rename 因原位置已被占用而失败, When restoreFromQuarantine, Then 错误原样抛出由调用方响应
test('restoreFromQuarantine:原位置已存在时失败上抛(注入 fs)', async () => {
  const occupied = Object.assign(new Error('not empty'), { code: 'ENOTEMPTY' })
  const fakeFs = {
    lstat: async () => undefined,
    rename: async () => { throw occupied },
    cp: async () => { throw new Error('不应回退复制') },
    rm: async () => { throw new Error('不应删除') },
    mkdir: async () => {},
  }
  await assert.rejects(restoreFromQuarantine('/held/s1', '/data/s1', { fs: fakeFs }), (error) => error.code === 'ENOTEMPTY')
})
