import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { readRuns, writeRuns } from '../src/lib/runs-store.mjs'

async function setup(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'runner-stop-recover-'))
  const dataDir = join(workspace, 'data')
  const settingsStore = createSettingsStore({ dataDir })
  const config = { configId: 'site', label: '站点', command: 'serve' }
  const context = { workspace, workspaceScoped: true }
  const spawns = []
  let current
  async function open() {
    current = createService({
      dataDir, settingsStore, containerLogHostDir: join(workspace, 'containers'),
      loadWorkspace: async () => ({ ok: true, configs: [config], groups: [] }),
      inspectCarrier: async () => assert.fail('不得向改绑后的容器探测本机任务'),
      spawnProcess() {
        const done = Promise.withResolvers()
        const stdout = new PassThrough()
        spawns.push(stdout)
        return { stdout, done: done.promise, waitForExit: async () => { await done.promise; return true },
          terminate() { stdout.end(); done.resolve({ exitCode: 143 }) } }
      },
    })
    assert.equal((await current.init()).ok, true)
    return current
  }
  t.after(async () => {
    await current.shutdown()
    await rm(workspace, { recursive: true, force: true, maxRetries: 5 })
  })
  return { dataDir, settingsStore, config, context, spawns, open, service: await open() }
}

test('本机运行后改绑容器，卸载确认本机范围为空，冷启动按原日志收口为本地停止', async t => {
  const { dataDir, settingsStore, config, context, spawns, service, open } = await setup(t)
  const { runId } = await service.start({ configId: config.configId, workspace: context.workspace })
  const file = service.logPathOf(service.recordOf(runId))
  spawns[0].write('local output\n')
  const saved = await settingsStore.upsertTargets([{ type: process.platform === 'win32' ? 'wslc' : 'docker-local', image: 'alpine' }])
  assert.equal(saved.ok, true)
  config.targetId = saved.targetIds[0]
  await service.shutdown()
  assert.equal((await readRuns(dataDir)).records[0].localExitConfirmed, true)
  assert.equal(await readFile(file, 'utf8'), 'local output\n')
  const reopened = await open()
  const row = reopened.recordOf(runId)
  assert.deepEqual([row.state, row.exitCode, reopened.logPathOf(row)], ['stopped', -1, file])
  assert.deepEqual((await reopened.runAction('log', { runId }, context)).lines, [{ line: 1, byteStart: 0, text: 'local output' }])
  assert.equal(spawns.length, 1)
})

for (const [label, changed, outcome] of [
  ['同次启动', {}, 'settled'],
  ['日志轮换', { runSeq: 7 }, 'settled'],
  ['启动时间不同', { startedAt: new Date(1).toISOString() }, 'unconfirmed'],
  ['容器记录', { containerLogType: 'docker-local' }, 'unconfirmed'],
]) test(`本机退出回执迟到（${label}），list 落盘后 run.recover 仍校验原启动身份`, async t => {
  const { dataDir, config, context, service, spawns } = await setup(t)
  const row = { runId: 'late', configId: config.configId, workspace: context.workspace, runSeq: 1,
    startedAt: new Date(0).toISOString(), state: 'stop-unconfirmed-live', interruptedFrom: 'running' }
  service.store.replace(row)
  await writeRuns(dataDir, [{ ...row, ...changed, localExitConfirmed: true }])
  assert.equal((await service.runAction('list', {}, context)).ok, true)
  const result = await service.runAction('run.recover', { runId: row.runId }, context)
  assert.equal(result.outcome, outcome)
  const [disk] = (await readRuns(dataDir)).records
  assert.deepEqual([disk.state, disk.startedAt, disk.runSeq, spawns.length],
    [outcome === 'settled' ? 'failed-exit' : 'stop-unconfirmed-live', row.startedAt, row.runSeq, 0])
})
