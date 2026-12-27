// AI 默认分组与一次性任务的写入边界和扫描可见性。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createActionTools } from '../src/tool.mjs'
import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { API_PREFIX, ROUTES, createRouter } from '../src/routes.mjs'
import { createFakeSubprocess } from './helpers/subprocess.mjs'

const safeRm = async (dir) => {
  await rm(dir, { recursive: true, force: true }).catch(() => {})
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-agent-groups-'))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const services = []
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  t.after(async () => {
    for (const service of services) {
      try { await service.shutdown() } catch {}
    }
    await delay(50)
    await safeRm(root)
  })

  const start = async ({ spawnTransform } = {}) => {
    const settingsStore = createSettingsStore({ dataDir })
    const store = createWorkspaceStore({ dataDir, settingsStore })
    const fake = createFakeSubprocess({ transform: spawnTransform })
    const service = createService({
      dataDir,
      settingsStore,
      workspaceStore: store,
      loadWorkspace: (ws) => store.read(ws),
      scanWorkspace: (ws) => store.scan(ws),
      spawnProcess: (spec) => fake.spawn(spec),
    })
    await service.init()
    services.push(service)
    const context = { workspace, workspaceReason: null }
    const call = (action, args, exec) => service.runAction(action, args, { ...context, exec })
    const [run, config] = createActionTools({ call })
    const panelScan = async () => {
      const router = createRouter({
        ctx: { get: () => undefined },
        getService: async () => service,
        resolver: { resolve: async () => ({ ok: true, workspace }) },
        store,
      })
      let reply
      await router.handle(
        {
          method: 'GET',
          url: `${API_PREFIX}${ROUTES.scan}`,
          headers: { 'x-dsh-workspace-id': 'ws' },
        },
        { writeHead() {}, setHeader() {}, end(text) { reply = JSON.parse(text) } },
      )
      return reply
    }
    return { service, store, fake, run, config, panelScan }
  }

  const first = await start()
  return {
    workspace,
    first,
    start,
    invokeRun: (args) => first.run.execute(args, { workspace, workspaceReason: null }),
    invokeConfig: (args) => first.config.execute(args, { workspace, workspaceReason: null }),
    supplement: async () => JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8')),
  }
}

test('默认帮助：按示例执行一次性命令、保存并启动，再用真实 runId 读日志', async t => {
  const { workspace, first, invokeRun, invokeConfig } = await fixture(t)
  const { modes } = await invokeRun({ action: 'help' })
  const once = modes.find(mode => mode.steps[0].args.action === 'exec')
  const result = await invokeRun(once.steps[0].args)
  assert.equal(result.exitCode, 0)
  assert.match(result.stdout, /^v\d+\./)
  const { steps } = modes.find(mode => mode.steps[0].args.action === 'config.save')
  await writeFile(join(workspace, 'server.js'), 'console.log("example-ready")')
  const saved = await invokeConfig(steps[0].args)
  const started = await invokeRun({ ...steps[1].args, id: saved.config.configId })
  assert.equal(started.ok, true, JSON.stringify(started))
  await t.waitFor(() => assert.equal(first.service.recordOf(started.runId)?.state, 'exited'))
  const log = await invokeRun({ ...steps[2].args, id: started.runId })
  assert.deepEqual(log.lines, ['example-ready'])
})

test('配置帮助：替换远程示例中的目标和同步配置 ID，保存后前置顺序和目录一致', async t => {
  const { first, invokeConfig, supplement } = await fixture(t)
  const server = await first.service.saveDockerServer({ name: '编译机', transport: 'ssh', sshHost: 'example.invalid' }, { asEnvironment: true })
  assert.ok(server.serverId)
  const { modes } = await invokeConfig({ action: 'help' })
  const { steps } = modes.find(mode => mode.steps.some(step => step.args.data?.sdkProfileId === 'rsync'))
  const [local, remote] = steps.filter(step => step.args.action === 'config.save')
  const saved = await invokeConfig(local.args)
  assert.equal(saved.ok, true, JSON.stringify(saved))
  const args = JSON.parse(JSON.stringify(remote.args).replace('<sshTargetId>', server.serverId).replace('<syncConfigId>', saved.config.configId))
  const main = await invokeConfig(args)
  assert.equal(main.ok, true, JSON.stringify(main))
  const { configs } = await supplement()
  const stored = configs.find(item => item.configId === main.config.configId)
  assert.equal(stored.targetId, server.serverId)
  assert.deepEqual(stored.hooks, [{ kind: 'reference', configId: saved.config.configId }, { kind: 'script', command: 'go build -o server .' }])
  assert.ok(local.args.data.sdkValues.destination.endsWith(`:${stored.task.options.cwd}/`))
  assert.equal(first.fake.spawned.length, 0, '保存示例不执行同步或远端命令')
})

test('配置帮助：用 scan 的版本局部更新，不重建配置或清空原命令', async t => {
  const { invokeConfig } = await fixture(t)
  const { actions: [save] } = await invokeConfig({ action: 'help', query: 'target=config.save' })
  const created = await invokeConfig(save.examples[0])
  const patch = save.examples.find(item => item.data.configId && !item.data.command)
  assert.ok(patch, '应有仅更新指定字段的示例')
  const { revision } = await invokeConfig({ action: 'scan' })
  const updated = await invokeConfig({ ...patch, query: `expectedRevision=${revision}`, data: { ...patch.data, configId: created.config.configId } })
  assert.equal(updated.ok, true, JSON.stringify(updated))
  const { items } = await invokeConfig({ action: 'scan', query: 'part=configs' })
  assert.equal(items.length, 1)
  assert.equal(items[0].command, save.examples[0].data.command)
  assert.deepEqual(items[0].args, patch.data.args)
})

test('AI 新建与复制配置默认归 by-ai，更新保留原分组且仅由 AI 入口套用默认', async t => {
  const { workspace, first, invokeConfig, supplement } = await fixture(t)
  const { service } = first

  const created = await invokeConfig({
    action: 'config.save',
    data: { configId: 'svc', label: 'svc', command: process.execPath },
  })
  assert.equal(created.ok, true, JSON.stringify(created))
  assert.equal(created.config.group, 'by-ai')
  let disk = await supplement()
  assert.deepEqual(disk.groups.map((group) => group.name), ['by-ai'])
  assert.equal(disk.configs[0].group, 'by-ai')

  const updated = await invokeConfig({
    action: 'config.save',
    data: { configId: 'svc', label: 'svc-2', command: process.execPath },
  })
  assert.equal(updated.ok, true, JSON.stringify(updated))
  assert.equal(updated.config.group, 'by-ai')
  disk = await supplement()
  assert.deepEqual(disk.groups.map((group) => group.name), ['by-ai'], '更新不得重复补建分组')

  const explicit = await invokeConfig({
    action: 'config.save',
    data: { configId: 'explicit', label: 'explicit', command: process.execPath, group: '开发' },
  })
  assert.equal(explicit.ok, true, JSON.stringify(explicit))
  assert.equal(explicit.config.group, '开发')
  disk = await supplement()
  assert.deepEqual(disk.groups.map((group) => group.name), ['by-ai'], '显式提供分组时不自动补建分组元数据')

  const copied = await invokeConfig({ action: 'config.duplicate', id: 'explicit' })
  assert.equal(copied.ok, true, JSON.stringify(copied))
  assert.equal(copied.config.group, 'by-ai')
  const panelCopied = await service.duplicateConfig({ workspace, configId: 'explicit' })
  assert.equal(panelCopied.ok, true, JSON.stringify(panelCopied))
  assert.equal(panelCopied.config.group, '开发', '面板复制沿用原分组，不套用 AI 默认分组')

  const updatedExplicit = await invokeConfig({
    action: 'config.save',
    data: { configId: 'explicit', label: 'explicit-2', command: process.execPath },
  })
  assert.equal(updatedExplicit.ok, true, JSON.stringify(updatedExplicit))
  assert.equal(updatedExplicit.config.group, '开发', '更新已有配置时必须保留原分组')

  const panelSaved = await service.saveConfig({
    workspace,
    configuration: { configId: 'panel', label: 'panel', command: process.execPath },
  })
  assert.equal(panelSaved.ok, true, JSON.stringify(panelSaved))
  assert.equal(panelSaved.config.group ?? null, null, '面板保存不套用 AI 默认分组')
})

test('exec 成功在当前宿主的 by-ai-once 分组生成临时任务，只读展示且重启不恢复', async t => {
  const { workspace, first, start, invokeRun, invokeConfig, supplement } = await fixture(t)
  const { service, fake, panelScan } = first
  const vscodeDir = join(workspace, '.vscode')
  const diskBefore = { entries: await readdir(vscodeDir) }

  const initial = await panelScan()
  assert.equal(initial.ok, true, JSON.stringify(initial))
  assert.deepEqual(initial.configs, [])
  assert.deepEqual(initial.groups, [])

  const invalid = await invokeRun({ action: 'exec', data: { command: '' } })
  assert.equal(invalid.ok, false, JSON.stringify(invalid))
  assert.equal(fake.spawned.length, 0)
  assert.deepEqual((await panelScan()).configs, [])

  const command = process.execPath
  const args = ['-e', '0']
  const executed = await invokeRun({ action: 'exec', data: { command, args } })
  assert.equal(executed.ok, true, JSON.stringify(executed))

  const scan = await panelScan()
  assert.equal(scan.ok, true, JSON.stringify(scan))
  const group = scan.groups.find((item) => item.name === 'by-ai-once')
  assert.ok(group, JSON.stringify(scan.groups))
  assert.equal(group.ephemeral, true)
  assert.equal(group.collapsed, false)
  const ephemeral = scan.configs.filter((item) => item.group === 'by-ai-once')
  assert.equal(ephemeral.length, 1)
  assert.equal(ephemeral[0].ephemeral, true)
  assert.equal(ephemeral[0].command, command)
  assert.deepEqual(ephemeral[0].args, args)
  assert.equal(ephemeral[0].runnable, false)
  assert.match(ephemeral[0].configId, /^ai-once/)
  assert.equal(typeof ephemeral[0].label, 'string')
  assert.ok(ephemeral[0].label.length > 0)

  const summary = await invokeRun({ action: 'scan' })
  assert.equal(summary.ok, true, JSON.stringify(summary))
  assert.equal(summary.counts.configs, 1)
  assert.equal(summary.counts.groups, 1)
  const ephemeralRows = await invokeRun({ action: 'scan', query: 'part=configs&group=by-ai-once' })
  assert.equal(ephemeralRows.ok, true, JSON.stringify(ephemeralRows))
  assert.equal(ephemeralRows.total, 1)
  assert.equal(ephemeralRows.items[0].runnable, false)
  assert.equal(ephemeralRows.items[0].reason, 'once-only')
  assert.deepEqual(await readdir(vscodeDir), diskBefore.entries, 'exec 不写工作区文件')
  assert.equal(service.store.all().length, 0, 'exec 不产生持久运行记录')
  const otherView = service.withAgentTasks(join(workspace, '..', 'other-workspace'), [], [])
  assert.deepEqual(otherView, { configs: [], groups: [] }, '临时任务只属于执行时的工作区')
  const scannedGroups = await invokeRun({ action: 'scan', query: 'part=groups' })
  assert.equal(scannedGroups.ok, true, JSON.stringify(scannedGroups))
  assert.equal(scannedGroups.items.find((item) => item.name === 'by-ai-once')?.ephemeral, true)

  const saved = await invokeConfig({
    action: 'config.save',
    data: { configId: 'saved', label: 'saved', command },
  })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  const second = await invokeRun({ action: 'exec', data: { command, args: ['-e', '0'] } })
  assert.equal(second.ok, true, JSON.stringify(second))
  const afterTwo = await panelScan()
  const onceRows = afterTwo.configs.filter((item) => item.group === 'by-ai-once')
  assert.equal(onceRows.length, 2)
  assert.equal(new Set(onceRows.map((item) => item.configId)).size, 2)
  assert.ok(onceRows[1].order > onceRows[0].order)
  assert.equal(afterTwo.groups.filter((item) => item.name === 'by-ai-once').length, 1, '临时分组元数据不得重复')

  const diskAfter = await supplement()
  assert.equal(diskAfter.configs.some((item) => item.ephemeral === true || item.group === 'by-ai-once'), false)
  assert.equal(diskAfter.groups.some((item) => item.name === 'by-ai-once'), false)

  const restarted = await start({ spawnTransform: () => null })
  const freshScan = await restarted.panelScan()
  assert.equal(freshScan.ok, true, JSON.stringify(freshScan))
  assert.equal(freshScan.groups.some((item) => item.name === 'by-ai-once'), false)
  assert.equal(freshScan.configs.some((item) => item.group === 'by-ai-once'), false)
  const freshAgent = await restarted.run.execute({ action: 'scan', query: 'part=configs&group=by-ai-once' }, { workspace, workspaceReason: null })
  assert.equal(freshAgent.ok, true, JSON.stringify(freshAgent))
  assert.equal(freshAgent.total, 0)
  const failed = await restarted.run.execute(
    { action: 'exec', data: { command, args: ['-e', '0'] } },
    { workspace, workspaceReason: null },
  )
  assert.equal(failed.ok, false, JSON.stringify(failed))
  assert.equal(failed.code, 'internal')
  const afterFailed = await restarted.panelScan()
  assert.equal(afterFailed.configs.some((item) => item.group === 'by-ai-once'), false, '启动失败时移除预登记的临时任务')
  assert.equal(afterFailed.groups.some((item) => item.name === 'by-ai-once'), false)
})

test('按两工具的 scan 示例找回 exec 临时 runId，可读日志并确认清理', async t => {
  const { invokeRun, invokeConfig } = await fixture(t)
  const result = await invokeRun({ action: 'exec', data: { command: process.execPath, args: ['-e', 'console.log(42)'] } })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.ok(result.runId)
  const { actions } = await invokeRun({ action: 'help' })
  const example = action => actions.find(item => item.action === action).examples[0]
  for (const invoke of [invokeRun, invokeConfig]) {
    const { actions: [scan] } = await invoke({ action: 'help', query: 'target=scan' })
    assert.match(scan.description, /part=configs.*临时 runId/)
    const query = scan.examples.find(item => item.query === 'part=configs&group=by-ai-once')
    assert.ok(query)
    const page = await invoke(query)
    assert.equal(page.total, 1)
    assert.equal(page.items[0].runId, result.runId)
    assert.deepEqual((await invokeRun({ ...example('log'), id: page.items[0].runId })).lines, ['42'])
  }
  const cleared = await invokeRun({ ...example('run.clear'), id: result.runId })
  assert.equal(cleared.ok, true, JSON.stringify(cleared))
  assert.equal((await invokeRun({ action: 'scan', query: 'part=configs' })).total, 0)
})

test('P2-03 先执行临时命令，后保存同名派生 ID 的永久配置，二者各自可辨', async t => {
  const { invokeRun, invokeConfig, first } = await fixture(t)
  const command = process.execPath
  const args = ['-e', '0']
  assert.equal((await invokeRun({ action: 'exec', data: { command, args } })).ok, true)
  const saved = await invokeConfig({ action: 'config.save', data: { label: 'AI Once', command, args } })
  assert.equal(saved.config.configId, 'ai-once')
  const { items } = await invokeRun({ action: 'scan', query: 'part=configs' })
  assert.equal(items.length, 2)
  const once = items.find(item => item.group === 'by-ai-once')
  const permanent = items.find(item => item.group === 'by-ai')
  assert.notEqual(once.configId, permanent.configId)
  assert.equal(once.reason, 'once-only')
  assert.equal(permanent.runnable, true)
  const panel = await first.panelScan()
  assert.equal(panel.configs.find(item => item.ephemeral)?.configId, once.configId)
  assert.equal((await invokeRun({ action: 'start', id: once.configId })).ok, false)
  assert.equal((await invokeRun({ action: 'start', id: permanent.configId })).ok, true)
})

for (const failed of [false, true]) {
  test(`P2-05 旧工作区 exec ${failed ? '拉起失败' : '成功'}，临时登记不触发迁移`, async t => {
    const { workspace, first, start } = await fixture(t)
    const legacyDir = join(workspace, '.dsh', 'run')
    await mkdir(legacyDir, { recursive: true })
    const legacy = JSON.stringify({ version: '1', configurations: [{ id: 'api', name: 'API', run: { command: 'node' } }] })
    const path = join(legacyDir, 'configs.json')
    await writeFile(path, legacy)
    const instance = failed ? await start({ spawnTransform: () => null }) : first
    const result = await instance.run.execute({ action: 'exec', data: { command: process.execPath, args: ['-e', '0'] } }, {})
    assert.equal(result.ok, !failed)
    assert.equal(instance.service.withAgentTasks(workspace, [], []).configs.length, failed ? 0 : 1)
    assert.equal(await readFile(path, 'utf8'), legacy)
    assert.deepEqual(await readdir(join(workspace, '.vscode')), [])
    // 主动读配置同样不应导入或改写旧配置。
    const loaded = await instance.store.read(workspace)
    assert.equal(loaded.ok, true)
    assert.deepEqual(loaded.configs, [])
    assert.deepEqual(await readdir(join(workspace, '.vscode')), [])
    assert.equal(await readFile(path, 'utf8'), legacy)
  })
}
