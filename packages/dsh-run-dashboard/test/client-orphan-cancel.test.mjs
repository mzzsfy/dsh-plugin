import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createService } from '../src/lib/service.mjs'
import { runsPathOf } from '../src/lib/runs-store.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createRouter } from '../src/routes.mjs'
import { loadPlugin, SESSION_A, sessionsState, WS_A, workspacesState } from './helpers/panel-harness.mjs'

const group = '后端'
const readTimeout = { timeout: 15 * 1000 }
const check = result => {
  assert.equal(result.ok, true, JSON.stringify(result))
  return result
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'rd-orphan-'))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const starts = []
  let service, panel
  t.after(async () => {
    try {
      await panel?.dispose()
    } finally {
      await service?.shutdown()
      await Promise.allSettled(starts)
      await rm(root, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  await mkdir(dataDir)
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ dataDir, settingsStore })
  // 只替代宿主进程句柄，真实准备步骤一直占用名额，直到被取消或明确放行。
  const entered = Promise.withResolvers()
  const exit = Promise.withResolvers()
  let spawned = 0
  service = createService({
    dataDir, settingsStore, workspaceStore: store,
    loadWorkspace: path => store.read(path),
    spawnProcess() {
      spawned++
      entered.resolve()
      return {
        done: exit.promise,
        terminate: () => exit.resolve({ exitCode: null, signal: 'SIGTERM' }),
        waitForExit: async () => { await exit.promise; return true },
      }
    },
  })
  check(await service.init())
  check(await service.createGroup({ workspace, name: group }))
  const save = async (configId, label, order, extra = {}) => check(await service.saveConfig({
    workspace, configuration: { configId, label, order, command: 'node', ...extra },
  }))
  await save('before', '组内前项', 1000, { group })
  await save('after', '组内后项', 3000, { group })
  await save('build', '编译服务', 2000, { group, hidden: true, hooks: [{ kind: 'build', command: 'node', args: ['--version'] }] })

  const start = configId => {
    const pending = service.start({ workspace, configId })
    starts.push(pending)
    return pending
  }
  const building = start('build')
  const earlyResult = await Promise.race([entered.promise, building])
  assert.equal(earlyResult, undefined, `准备未挂起: ${JSON.stringify(earlyResult)}`)
  const buildId = service.list().find(row => row.configId === 'build').runId
  const remove = async configId => check(await service.deleteConfig({ workspace, configId }))
  const disk = async () => JSON.parse(await readFile(runsPathOf(dataDir), 'utf8')).runs
  const router = createRouter({
    store, dataDir, getService: () => service,
    resolver: { resolve: () => ({ ok: true, workspace }) },
  })
  const responses = new Map()
  const routes = async ({ path, method, search, headers, body }) => {
    // 悬浮球挂载时也读 /runs；迟到的球徽章响应不能算作面板快照。
    const forPanel = panel !== undefined
    const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), { method, url: path + search, headers })
    let result
    await router.handle(req, { writeHead() {}, end(text) { result = JSON.parse(text) } })
    if (forPanel) responses.set(path, result)
    return result
  }
  const open = async () => {
    panel = await loadPlugin({
      sessions: sessionsState(SESSION_A), workspaces: workspacesState({ ...WS_A, path: workspace }), routes,
    })
    const q = selector => panel.document.querySelector(selector)
    await panel.click(q('.rd-ball'))
    // 展开后异步读盘可能超过手势的渲染周期，保持 act 到面板快照返回。
    await panel.React.act(async () => {
      await t.waitFor(() => {
        for (const path of ['/scan', '/runs', '/settings']) assert.ok(responses.has(path), `等待 ${path}`)
      }, readTimeout)
    })
    const snapshot = check(responses.get('/runs'))
    await panel.refresh()
    const labels = () => [...panel.document.querySelectorAll('.rd-list .rd-row__label')].map(el => el.textContent)
    const row = id => q(`.rd-list .rd-row[data-run-id="${id}"]`)
    assert.ok(row(buildId), `未显示已删除配置的记录: ${labels()}`)
    assert.equal(q('.rd-group[data-group-name="后端"] .rd-group__count')?.textContent, '2')
    for (const record of snapshot.runs) {
      assert.equal(row(record.runId)?.dataset.kind, 'orphan')
      assert.equal(row(record.runId).dataset.state, record.state)
    }
    const source = panel.sources.find(item => !item.url.includes('runId='))
    const wire = []
    await service.subscribeFrames({
      req: {}, url: new URL(source.url, panel.document.baseURI),
      res: { writeHead() {}, write(chunk) { wire.push(chunk); return true }, end() {} },
    })
    const baseline = panel.calls.length
    const receiveEnd = async (runId, reason) => {
      assert.ok(row(runId), '终结帧尚未投递，面板应保留孤儿行')
      const data = [...wire.splice(0).join('').matchAll(/^data: (.+)$/gm)].map(match => match[1])
      const record = snapshot.runs.find(item => item.runId === runId)
      assert.deepEqual(data.map(text => JSON.parse(text)), [{ kind: 'end', runId, runSeq: record.runSeq, reason }])
      await panel.deliverRaw(source, 'message', { data: data[0] })
      assert.equal(row(runId), null)
      assert.ok(!panel.calls.slice(baseline).some(call => ['/runs', '/scan'].includes(call.path)), '只靠终结帧移除行')
    }
    return { labels, receiveEnd, runs: snapshot.runs }
  }
  return { service, save, remove, start, disk, open, buildId, building, exit, spawned: () => spawned }
}

test('ACC-LIST-51 删除准备中和排队中的配置后，孤儿保留组内与平铺位置，逐条取消才消失', async t => {
  const fx = await fixture(t)
  await fx.save('left', '平铺前项', 4000)
  await fx.save('right', '平铺后项', 6000)
  await fx.save('queued', '待启动服务', 5000)
  const waiting = fx.start('queued')
  const queued = await t.waitFor(() => {
    const record = fx.service.list().find(item => item.configId === 'queued')
    assert.equal(record?.state, 'queued')
    assert.equal(record.queuePosition, 1)
    return record
  }, readTimeout)
  await fx.remove('build')
  await fx.remove('queued')
  const disk = await fx.disk()
  const panel = await fx.open()
  for (const rows of [disk, panel.runs]) {
    const metadata = id => {
      const { state, configLabel, group, order } = rows.find(row => row.runId === id)
      return [state, configLabel, group, order]
    }
    assert.deepEqual(metadata(fx.buildId), ['building', '编译服务', '后端', 2000])
    assert.deepEqual(metadata(queued.runId), ['queued', '待启动服务', null, 5000])
  }
  const grouped = ['组内前项', '编译服务（配置已删除）', '组内后项']
  assert.deepEqual(panel.labels(), [...grouped, '平铺前项', '待启动服务（配置已删除）', '平铺后项'])
  assert.equal(check(await fx.service.stop({ runId: queued.runId })).outcome, 'dequeued')
  assert.deepEqual((await fx.disk()).map(item => item.runId), [fx.buildId])
  await panel.receiveEnd(queued.runId, 'cancelled')
  assert.deepEqual(panel.labels(), [...grouped, '平铺前项', '平铺后项'])
  assert.equal(check(await fx.service.stop({ runId: fx.buildId })).outcome, 'cancelled')
  check(await waiting)
  check(await fx.building)
  assert.equal(fx.spawned(), 1, '没有拉起主命令或已取消的排队任务')
  assert.deepEqual(await fx.disk(), [])
  await panel.receiveEnd(fx.buildId, 'cancelled')
  assert.deepEqual(panel.labels(), ['组内前项', '组内后项', '平铺前项', '平铺后项'])
})

test('ACC-LIST-51 已删除配置的准备步骤失败后保留孤儿行，清理记录的终结帧才移除', async t => {
  const fx = await fixture(t)
  await fx.remove('build')
  fx.exit.resolve({ exitCode: 1, signal: null })
  check(await fx.building)
  const [record] = await fx.disk()
  assert.deepEqual([record.runId, record.state, record.group, record.order], [fx.buildId, 'failed-build', '后端', 2000])
  const panel = await fx.open()
  assert.deepEqual(panel.labels(), ['组内前项', '编译服务（配置已删除）', '组内后项'])
  check(await fx.service.clear(fx.buildId))
  assert.deepEqual(await fx.disk(), [])
  await panel.receiveEnd(fx.buildId, 'cleared')
  assert.deepEqual(panel.labels(), ['组内前项', '组内后项'])
})
