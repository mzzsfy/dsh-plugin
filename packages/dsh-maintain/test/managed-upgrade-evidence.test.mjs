import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLayout } from '../src/managed-layout.mjs'
import { performManagedUpgrade } from '../src/managed-upgrade.mjs'

async function setup(t) {
  const prefix = await mkdtemp(join(tmpdir(), 'maintain-upgrade-evidence-'))
  t.after(() => rm(prefix, { recursive: true, force: true }))
  const root = join(prefix, '.dsh-maintain')
  await mkdir(root, { recursive: true })
  const originalPackage = process.platform === 'win32'
    ? join(prefix, 'node_modules/@deepseek-ai/dsh')
    : join(prefix, 'lib/node_modules/@deepseek-ai/dsh')
  await mkdir(join(originalPackage, 'lib'), { recursive: true })
  await writeFile(join(originalPackage, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '1.0.0', bin: { dsh: 'lib/bin.js' } }))
  await writeFile(join(originalPackage, 'lib/bin.js'), 'original')
  if (process.platform === 'win32') await writeFile(join(prefix, 'dsh.cmd'), 'node.exe node_modules/@deepseek-ai/dsh/lib/bin.js')
  else {
    await mkdir(join(prefix, 'bin'), { recursive: true })
    await symlink(join(originalPackage, 'lib/bin.js'), join(prefix, 'bin/dsh'))
  }
  const layout = Object.freeze({ ...(await createLayout({ prefix, originalPackage, platform: process.platform })), root })
  const install = async ({ slot, version }) => {
    const pkg = join(slot, 'node_modules/@deepseek-ai/dsh')
    await mkdir(join(pkg, 'lib'), { recursive: true })
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version, bin: { dsh: 'lib/bin.js' } }))
    await writeFile(join(pkg, 'lib/bin.js'), 'candidate')
    return { ok: true, code: 0 }
  }
  return { prefix, root, layout, originalPackage, install }
}

const evidenceOf = async (root) => JSON.parse(await readFile(join(root, 'process-evidence.json'), 'utf8'))

test('安装失败: process-evidence 含阶段/超时/退出/输出/最后进展, state 记失败并清锁', async t => {
  const f = await setup(t)
  const error = await performManagedUpgrade({
    ...f, runningPackage: f.originalPackage, targetVersion: '2.0.0',
    validate: async () => ({ ok: true, code: 0 }), beforeSwitch: async () => {},
    install: async () => ({ ok: false, code: 2, timedOut: false, stillRunning: false, stderrTail: 'npm ERR! EBADPLATFORM', stdoutTail: '', lastProgressAt: 111, lastProgressText: 'npm ERR! EBADPLATFORM' }),
  }).then(() => null, (e) => e)
  assert.ok(error)
  assert.equal(error.phase, 'installing')
  assert.equal(error.evidence.stage, 'install')
  assert.equal(error.evidence.code, 2)
  assert.equal(error.evidence.lastProgressText, 'npm ERR! EBADPLATFORM')
  assert.equal(error.evidence.timedOut, false)
  const saved = await evidenceOf(f.root)
  assert.equal(saved.stage, 'install')
  assert.equal(saved.code, 2)
  assert.equal(saved.operationId, error.operationId)
  assert.match(saved.error.message, /npm ERR! EBADPLATFORM/)
  const state = JSON.parse(await readFile(join(f.root, 'state.json'), 'utf8'))
  assert.equal(state.phase, 'failed')
  assert.equal(state.processEvidence.stage, 'install')
  assert.equal(state.processEvidence.stillRunning, false)
  await assert.rejects(readFile(join(f.root, 'upgrade.lock')), { code: 'ENOENT' })
})

test('安装超时且确认退出: 不保留锁、不要求宿主退出、槽位可复用', async t => {
  const f = await setup(t)
  const error = await performManagedUpgrade({
    ...f, runningPackage: f.originalPackage, targetVersion: '2.0.0',
    validate: async () => ({ ok: true, code: 0 }), beforeSwitch: async () => {},
    install: async () => ({ ok: false, timedOut: true, stillRunning: false, code: null, persistent: false, residualPids: [], stderrTail: 'killed' }),
  }).then(() => null, (e) => e)
  assert.ok(error)
  assert.equal(error.evidence.timedOut, true)
  assert.equal(error.evidence.stillRunning, false)
  assert.equal(error.indeterminate, false)
  assert.equal(error.requiresHostExit, false)
  await assert.rejects(readFile(join(f.root, 'upgrade.lock')), { code: 'ENOENT' })
  const saved = await evidenceOf(f.root)
  assert.equal(saved.stage, 'install')
  assert.equal(saved.stillRunning, false)
  const state = JSON.parse(await readFile(join(f.root, 'state.json'), 'utf8'))
  assert.equal(state.phase, 'failed')
  assert.notEqual(state.lockIsolated, true)
})

test('安装超时且仍有写入者: 锁隔离、状态 indeterminate、后续请求阻断', async t => {
  const f = await setup(t)
  const error = await performManagedUpgrade({
    ...f, runningPackage: f.originalPackage, targetVersion: '2.0.0',
    validate: async () => ({ ok: true, code: 0 }), beforeSwitch: async () => {},
    install: async () => ({ ok: false, timedOut: true, stillRunning: true, code: null, residualPids: [4242], stderrTail: 'still writing' }),
  }).then(() => null, (e) => e)
  assert.ok(error)
  assert.equal(error.indeterminate, true)
  assert.equal(error.requiresHostExit, true)
  assert.equal(error.lockIsolated, true)
  const lock = JSON.parse(await readFile(join(f.root, 'upgrade.lock'), 'utf8'))
  assert.equal(lock.isolated, true)
  assert.equal(lock.role, 'upgrade')
  const state = JSON.parse(await readFile(join(f.root, 'state.json'), 'utf8'))
  assert.equal(state.phase, 'indeterminate')
  assert.equal(state.lockIsolated, true)
  assert.equal(state.diagnosticLock.isolated, true)
  const saved = await evidenceOf(f.root)
  assert.equal(saved.stillRunning, true)
  assert.deepEqual(saved.residualPids, [4242])
  const second = await performManagedUpgrade({ ...f, runningPackage: f.originalPackage, targetVersion: '2.0.0' }).then(() => null, (e) => e)
  assert.match(second.message, /锁|隔离/)
})

test('切换前门控失败记录 switch 阶段证据但不要求宿主退出', async t => {
  const f = await setup(t)
  const error = await performManagedUpgrade({
    ...f, runningPackage: f.originalPackage, targetVersion: '2.0.0',
    validate: async () => ({ ok: true, code: 0 }),
    beforeSwitch: async () => { throw new Error('active work') },
  }).then(() => null, (e) => e)
  assert.ok(error)
  assert.equal(error.requiresHostExit, false)
  assert.equal(error.indeterminate, false)
  const saved = await evidenceOf(f.root)
  assert.equal(saved.stage, 'switch')
  assert.match(saved.error.message, /active work/)
  const state = JSON.parse(await readFile(join(f.root, 'state.json'), 'utf8'))
  assert.equal(state.phase, 'failed')
})
