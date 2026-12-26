// AI 工具的默认分组与进程内一次性任务:byAi/byAiOnce 的写入边界与扫描可见性。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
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
      inspectWorkspace: (ws) => store.inspect(ws),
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

test('AI 新建与复制配置默认归 byAi，更新保留原分组且仅由 AI 入口套用默认', async t => {
  const { workspace, first, invokeConfig, supplement } = await fixture(t)
  const { service } = first

  const created = await invokeConfig({
    action: 'config.save',
    data: { configId: 'svc', label: 'svc', command: process.execPath },
  })
  assert.equal(created.ok, true, JSON.stringify(created))
  assert.equal(created.config.group, 'byAi')
  let disk = await supplement()
  assert.deepEqual(disk.groups.map((group) => group.name), ['byAi'])
  assert.equal(disk.configs[0].group, 'byAi')

  const updated = await invokeConfig({
    action: 'config.save',
    data: { configId: 'svc', label: 'svc-2', command: process.execPath },
  })
  assert.equal(updated.ok, true, JSON.stringify(updated))
  assert.equal(updated.config.group, 'byAi')
  disk = await supplement()
  assert.deepEqual(disk.groups.map((group) => group.name), ['byAi'], '更新不得重复补建分组')

  const explicit = await invokeConfig({
    action: 'config.save',
    data: { configId: 'explicit', label: 'explicit', command: process.execPath, group: '开发' },
  })
  assert.equal(explicit.ok, true, JSON.stringify(explicit))
  assert.equal(explicit.config.group, '开发')
  disk = await supplement()
  assert.deepEqual(disk.groups.map((group) => group.name), ['byAi'], '显式提供分组时不自动补建分组元数据')

  const copied = await invokeConfig({ action: 'config.duplicate', id: 'explicit' })
  assert.equal(copied.ok, true, JSON.stringify(copied))
  assert.equal(copied.config.group, 'byAi')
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

test('exec 成功在当前进程的 byAiOnce 分组生成临时任务，只读展示且重启不恢复', async t => {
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
  const group = scan.groups.find((item) => item.name === 'byAiOnce')
  assert.ok(group, JSON.stringify(scan.groups))
  assert.equal(group.ephemeral, true)
  assert.equal(group.collapsed, false)
  const ephemeral = scan.configs.filter((item) => item.group === 'byAiOnce')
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
  const ephemeralRows = await invokeRun({ action: 'scan', query: 'part=configs&group=byAiOnce' })
  assert.equal(ephemeralRows.ok, true, JSON.stringify(ephemeralRows))
  assert.equal(ephemeralRows.total, 1)
  assert.equal(ephemeralRows.items[0].runnable, false)
  assert.equal(ephemeralRows.items[0].reason, 'once-only')
  assert.deepEqual(await readdir(vscodeDir), diskBefore.entries, 'exec 不写工作区文件')
  assert.equal(service.store.all().length, 0, 'exec 不产生运行记录')
  const otherView = service.withAgentTasks(join(workspace, '..', 'other-workspace'), [], [])
  assert.deepEqual(otherView, { configs: [], groups: [] }, '临时任务只属于执行时的工作区')
  const scannedGroups = await invokeRun({ action: 'scan', query: 'part=groups' })
  assert.equal(scannedGroups.ok, true, JSON.stringify(scannedGroups))
  assert.equal(scannedGroups.items.find((item) => item.name === 'byAiOnce')?.ephemeral, true)

  const saved = await invokeConfig({
    action: 'config.save',
    data: { configId: 'saved', label: 'saved', command },
  })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  const second = await invokeRun({ action: 'exec', data: { command, args: ['-e', '0'] } })
  assert.equal(second.ok, true, JSON.stringify(second))
  const afterTwo = await panelScan()
  const onceRows = afterTwo.configs.filter((item) => item.group === 'byAiOnce')
  assert.equal(onceRows.length, 2)
  assert.equal(new Set(onceRows.map((item) => item.configId)).size, 2)
  assert.ok(onceRows[1].order > onceRows[0].order)
  assert.equal(afterTwo.groups.filter((item) => item.name === 'byAiOnce').length, 1, '临时分组元数据不得重复')

  const diskAfter = await supplement()
  assert.equal(diskAfter.configs.some((item) => item.ephemeral === true || item.group === 'byAiOnce'), false)
  assert.equal(diskAfter.groups.some((item) => item.name === 'byAiOnce'), false)

  const restarted = await start({ spawnTransform: () => null })
  const freshScan = await restarted.panelScan()
  assert.equal(freshScan.ok, true, JSON.stringify(freshScan))
  assert.equal(freshScan.groups.some((item) => item.name === 'byAiOnce'), false)
  assert.equal(freshScan.configs.some((item) => item.group === 'byAiOnce'), false)
  const freshAgent = await restarted.run.execute({ action: 'scan', query: 'part=configs&group=byAiOnce' }, { workspace, workspaceReason: null })
  assert.equal(freshAgent.ok, true, JSON.stringify(freshAgent))
  assert.equal(freshAgent.total, 0)
  const failed = await restarted.run.execute(
    { action: 'exec', data: { command, args: ['-e', '0'] } },
    { workspace, workspaceReason: null },
  )
  assert.equal(failed.ok, false, JSON.stringify(failed))
  assert.equal(failed.code, 'internal')
  const afterFailed = await restarted.panelScan()
  assert.equal(afterFailed.configs.some((item) => item.group === 'byAiOnce'), false, '启动失败时移除预登记的临时任务')
  assert.equal(afterFailed.groups.some((item) => item.name === 'byAiOnce'), false)
})
