// REST 路由:面板与 Agent 工具的共同后端。
// 每个处理器首行必须回问宿主闸门(由 withRouteGate 统一保证,见 index.js)。

import { pipeline } from 'node:stream/promises'
import { constants } from 'node:fs'
import { open, lstat } from 'node:fs/promises'
import { isEditorBase } from './editor-util.js'
import { SCAN_IMPORT_MAX_KEYS } from './lib/config-editor.mjs'
import { SCAN_PROGRESS_INTERVAL_MS } from './lib/project-scan.mjs'
import { subprocessUnavailable } from './lib/service.mjs'
import { requiresWindows } from './lib/targets.mjs'

export const API_PREFIX = '/api/dsh-run-dashboard'

// 只接受服务计算的文件名，拒绝跟随软链接或读取替换进来的硬链接。
async function openStoredLog(service, record) {
  const file = service.logPathOf(record)
  let handle
  try {
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const info = await handle.stat({ bigint: true })
    const path = await lstat(file, { bigint: true })
    if (info.isFile() && info.nlink === 1n && path.isFile() && path.dev === info.dev && path.ino === info.ino) return { ok: true, handle }
  } catch { /* 不回传宿主路径 */ }
  await handle?.close().catch(() => {})
  return { ok: false, detail: 'file-unavailable' }
}

export const ROUTES = Object.freeze({
  health: '/health',
  runs: '/runs',
  run: '/runs/:runId',
  runStop: '/runs/:runId/stop',
  runPid: '/runs/:runId/pid',
  runRestart: '/runs/:runId/restart',
  runAbandon: '/runs/:runId/abandon',
  runLog: '/runs/:runId/log',
  runRaw: '/runs/:runId/raw',
  runDisplay: '/runs/:runId/display',
  events: '/events',
  runSearch: '/runs/:runId/search',
  searchPage: '/search/page',
  searchContext: '/search/context',
  searchRelease: '/search/release',
  scan: '/scan',
  groups: '/groups',
  // 浏览器内部契约(第 2/3 节列表整理):单配置显示元数据、配置级立即写盘(隐藏/排序/分组/改名)、新建与移除空分组
  configMeta: '/configs/meta',
  configsOrder: '/configs/order',
  configsGroup: '/configs/group',
  configs: '/configs',
  configsDuplicate: '/configs/duplicate',
  configScan: '/configs/scan',
  configImport: '/configs/import',
  tasksRebuild: '/tasks/rebuild',
  editor: '/editor',
  editorProject: '/editor/project',
  editorRecheck: '/editor/recheck',
  editorSave: '/editor/save',
  editorDuplicate: '/editor/duplicate',
  targets: '/targets',
  sdks: '/sdks',
  sdkTest: '/sdks/test',
  sdkDetect: '/sdks/detect',
  sdkProfiles: '/sdk-profiles',
  dockerServers: '/docker-servers',
  dockerServerTest: '/docker-servers/test',
  settings: '/settings',
  environments: '/environments',
})

// 响应体按原样发出:Agent 工具面与面板拿到的就是服务层给的那份结构,
// 路由不重新序列化它再让调用方解一次
const sendJson = (res, status, payload) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(typeof payload === 'string' ? payload : JSON.stringify(payload))
}

const parseBody = async (req) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

const header = (req, name) => {
  const raw = req?.headers?.[name]
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

const acceptsNdjson = (req) => {
  const accept = header(req, 'accept') ?? header(req, 'Accept')
  if (accept === null) return false
  return accept.split(',').some((part) => part.split(';', 1)[0].trim().toLowerCase() === 'application/x-ndjson')
}

const SESSION_HEADER = 'x-dsh-session-id'
const WORKSPACE_HEADER = 'x-dsh-workspace-id'
export const PANEL_HEADER = 'x-dsh-panel-id'

// 深搜四个调用的参数表(第 7 节那张表):表外的参数名不被接受
// 深搜四个调用的参数表(第 7 节的参数列)。runId 走路径,不在这里
const SEARCH_START_PARAMS = Object.freeze(['pattern', 'caseSensitive', 'wholeWord', 'regex'])
// 修订号只接受安全非负整数:0 是「还没有 txn」的当前修订号,负数不是
const isSafePositiveInteger = (value) =>
  value === undefined || value === null || (Number.isSafeInteger(value) && value >= 0)
// PATCH /groups 的载荷字段(封闭清单)
const GROUP_PATCH_PARAMS = Object.freeze(['name', 'collapsed', 'expectedRevision'])
const SEARCH_PAGE_PARAMS = Object.freeze(['snapshotId', 'page'])
const SEARCH_CONTEXT_PARAMS = Object.freeze(['snapshotId', 'matchIndex'])
const SEARCH_RELEASE_PARAMS = Object.freeze(['snapshotId'])

// 表外的参数名:返回第一个(按调用方书写顺序)
const unknownArgument = (keys, allowed) => keys.find((key) => allowed.includes(key) === false) ?? null

// 四个深搜调用共用的一步:参数名不在表里就按 log/invalid-argument 拒掉并指出是哪个参数(r24 L660),
// 返回 true 表示已经响应。Agent 面的未知参数不走这里(那一面 unknown 归 internal)
const rejectUnknownArgument = (res, body, allowed) => {
  const extra = unknownArgument(Object.keys(body ?? {}), allowed)
  if (extra === null) return false
  sendJson(res, 200, { ok: false, code: 'log/invalid-argument', parameter: extra })
  return true
}

// 面板连接标识:前端连接的身份,决定同一面板那 4 个快照名额;缺省归入同一个桶
const panelIdOf = (req) => header(req, PANEL_HEADER)

export function healthPayloadOf({ ok, name, phase, dataDir, capabilities, notes }) {
  return {
    ok,
    plugin: name,
    phase,
    dataDir,
    capabilities,
    notes: notes ?? [],
  }
}

class SubprocessUnavailableError extends Error {}

export function createRouter({ ctx, name, getService: ensureService, resolver, store, capabilities, dataDir }) {
  // 通道可能在等待请求体、工作区或初始化时被撤销。
  function requireSubprocess() {
    if (capabilities?.().spawnProcess === false) throw new SubprocessUnavailableError()
  }

  async function getService() {
    requireSubprocess()
    const service = await ensureService()
    requireSubprocess()
    return service
  }

  async function readBody(req) {
    const body = await parseBody(req)
    requireSubprocess()
    return body
  }

  // 请求身份 → 工作区
  async function workspaceOf(req, workspaceId = header(req, WORKSPACE_HEADER)) {
    const resolved = await resolver.resolve({
      sessionId: header(req, SESSION_HEADER),
      workspaceId,
    })
    requireSubprocess()
    return resolved
  }

  function onceSnapshot(service, workspace) {
    return { workspace, ...service.withAgentTasks(workspace, [], []) }
  }

  // 临时与归档日志只供所属工作区使用。EventSource 无法设置自定义请求头，改从查询参数传递工作区标识。
  async function checkOnceAccess(service, runId, req, res, url = null) {
    const record = service.recordOf?.(runId)
    if (!record?.ephemeral && !record?.archived) return true
    const resolved = await workspaceOf(req, url?.searchParams.get('workspaceId') ?? header(req, WORKSPACE_HEADER))
    if (resolved.ok && resolved.workspace === record.workspace) return true
    sendJson(res, 200, { ok: false, code: 'workspace/unavailable', reason: 'workspace-mismatch' })
    return false
  }

  const routes = [
    {
      method: 'GET',
      path: ROUTES.health,
      handle: async (req, res) => {
        const current = capabilities()
        sendJson(
          res,
          200,
          healthPayloadOf({
            ok: true,
            name,
            phase: current.spawnProcess ? 'execution' : 'health',
            dataDir,
            capabilities: current,
            notes: resolver.notes(),
          }),
        )
      },
    },
    {
      method: 'GET',
      path: ROUTES.runs,
      handle: async (req, res) => {
        const service = await getService()
        // 运行记录损坏被修好后,面板「重新加载工作区」这次 /runs 就恢复(L82 同一规则)
        await service.recoverIfReadable?.()
        // 浏览器快照:按落盘状态返回,不触发未确认记录探测(那是 Agent `list` 的行为)
        const snapshot = service.runsState()
        // 运行记录损坏时给结构化错误,不能把损坏包成成功响应里的空列表;
        // reason 原样带出(config-duplicate 与 store/corrupted 对用户是两句不同的话)
        if (snapshot.ok === false) {
          sendJson(res, 200, { ok: false, code: 'store/corrupted', store: 'runs', reason: snapshot.reason ?? 'store/corrupted', path: snapshot.path })
          return
        }
        // 名额此刻被谁占着(详情区第 7 项):没人在准备时给 null
        const preparing = typeof service.preparingSnapshot === 'function'
          ? (await service.preparingSnapshot()).preparing ?? null
          : null
        const resolved = header(req, WORKSPACE_HEADER) && service.withAgentTasks ? await workspaceOf(req) : null
        sendJson(res, 200, {
          ok: true,
          runs: snapshot.runs,
          ...(resolved?.ok ? { once: onceSnapshot(service, resolved.workspace) } : {}),
          droppedCount: snapshot.droppedCount ?? 0,
          preparing,
          remoteLogRunIds: snapshot.remoteLogRunIds ?? [],
        })
      },
    },
    {
      method: 'GET',
      path: ROUTES.targets,
      handle: async (req, res) => {
        const service = await getService()
        const result = await service.runAction('target.list', {}, {})
        sendJson(res, 200, { ...result, hostPlatform: process.platform })
      },
    },
    {
      method: 'POST',
      path: ROUTES.targets,
      handle: async (req, res) => {
        const body = await readBody(req)
        if (body === null || typeof body?.target !== 'object' || body.target === null) {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'target-required' })
          return
        }
        const service = await getService()
        const args = { target: body.target }
        if (Object.hasOwn(body, 'base')) args.base = body.base
        const result = await service.runAction('target.save', args, {})
        sendJson(res, 200, result)
      },
    },
    {
      method: 'DELETE',
      path: ROUTES.targets,
      handle: async (req, res, { url }) => {
        const targetId = url.searchParams.get('targetId')
        if (targetId === null || targetId.trim() === '') {
          sendJson(res, 200, { ok: false, code: 'target/not-found' })
          return
        }
        const body = await readBody(req)
        if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'target-required' })
        const service = await getService()
        const result = await service.runAction('target.delete', { targetId, base: body.base }, {})
        sendJson(res, 200, result)
      },
    },
    {
      method: 'GET',
      path: ROUTES.settings,
      handle: async (req, res, { url }) => {
        const service = await getService()
        sendJson(res, 200, await service.runAction('settings.get', { recover: url.searchParams.get('recover') === '1' }, {}))
      },
    },
    {
      method: 'POST',
      path: ROUTES.settings,
      handle: async (req, res) => {
        const body = await readBody(req)
        if (body === null || typeof body !== 'object') {
          sendJson(res, 200, { ok: false, code: 'settings/invalid-argument' })
          return
        }
        const service = await getService()
        sendJson(res, 200, await service.runAction('settings.save', body, {}))
      },
    },
    {
      method: 'GET',
      path: ROUTES.dockerServers,
      handle: async (req, res) => {
        const service = await getService()
        sendJson(res, 200, await service.listDockerServers())
      },
    },
    {
      method: 'POST',
      path: ROUTES.dockerServers,
      handle: async (req, res) => {
        const body = await readBody(req)
        if (!body?.server || typeof body.server !== 'object' || Array.isArray(body.server)) {
          return sendJson(res, 200, { ok: false, field: 'server', reason: '缺少服务器配置' })
        }
        const service = await getService()
        const asEnvironment = typeof body.asEnvironment === 'boolean' ? body.asEnvironment : undefined
        sendJson(res, 200, await service.saveDockerServer(body.server, asEnvironment === undefined ? undefined : { asEnvironment }))
      },
    },
    {
      method: 'POST',
      path: ROUTES.dockerServerTest,
      handle: async (req, res) => {
        const body = await readBody(req)
        sendJson(res, 200, await (await getService()).testDockerServer(body?.server, body?.direct === true))
      },
    },
    {
      method: 'DELETE',
      path: ROUTES.dockerServers,
      handle: async (req, res, { url }) => {
        const id = url.searchParams.get('serverId')
        if (!id?.trim()) return sendJson(res, 200, { ok: false, field: 'serverId', reason: '缺少服务器标识' })
        const service = await getService()
        sendJson(res, 200, await service.removeDockerServer(id))
      },
    },
    {
      method: 'GET',
      path: ROUTES.sdkProfiles,
      handle: async (req, res) => sendJson(res, 200, await (await getService()).listSdkProfiles()),
    },
    {
      method: 'POST',
      path: ROUTES.sdkProfiles,
      handle: async (req, res) => {
        const body = await readBody(req)
        sendJson(res, 200, await (await getService()).saveSdkProfile(body?.profile, body?.base))
      },
    },
    {
      method: 'DELETE',
      path: ROUTES.sdkProfiles,
      handle: async (req, res, { url }) => {
        const id = url.searchParams.get('profileId')
        if (!id?.trim()) return sendJson(res, 200, { ok: false, field: 'id', reason: '缺少类型标识' })
        sendJson(res, 200, await (await getService()).removeSdkProfile(id))
      },
    },
    {
      method: 'POST',
      path: ROUTES.sdkTest,
      handle: async (req, res) => {
        const body = await readBody(req)
        sendJson(res, 200, await (await getService()).testSdk({ sdkId: body?.sdkId }))
      },
    },
    {
      method: 'POST',
      path: ROUTES.sdkDetect,
      handle: async (req, res) => {
        const body = await readBody(req)
        sendJson(res, 200, await (await getService()).detectLocalSdks({ type: body?.type }))
      },
    },
    {
      method: 'GET',
      path: ROUTES.sdks,
      handle: async (req, res) => {
        const service = await getService()
        sendJson(res, 200, await service.runAction('sdks', {}, {}))
      },
    },
    {
      method: 'POST',
      path: ROUTES.sdks,
      handle: async (req, res) => {
        const body = await readBody(req)
        if (body === null || typeof body?.sdk !== 'object' || body.sdk === null) {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'sdk-required' })
          return
        }
        const service = await getService()
        sendJson(res, 200, await service.runAction('sdk.save', { sdk: body.sdk, base: body.base ?? null }, {}))
      },
    },
    {
      method: 'DELETE',
      path: ROUTES.sdks,
      handle: async (req, res, { url }) => {
        const sdkId = url.searchParams.get('sdkId')
        if (sdkId === null || sdkId.trim() === '') {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'sdk-not-found' })
          return
        }
        // 二次确认后带 force=true:第一次不带 force 时服务端返回引用列表,不删除
        const force = url.searchParams.get('force') === 'true'
        const service = await getService()
        sendJson(res, 200, await service.runAction('sdk.delete', { sdkId, force }, {}))
      },
    },
    {
      method: 'GET',
      path: ROUTES.environments,
      handle: async (req, res, { url }) => {
        const service = await getService()
        const options = url.searchParams.get('localOnly') === 'true' ? { localOnly: true } : {}
        if (options.localOnly) {
          for (const key of ['section', 'engine', 'distro']) {
            if (url.searchParams.has(key)) options[key] = url.searchParams.get(key)
          }
        }
        sendJson(res, 200, await service.runAction('environments', options, {}))
      },
    },
    {
      method: 'GET',
      path: ROUTES.scan,
      handle: async (req, res, { url }) => {
        const resolved = await workspaceOf(req)
        if (resolved.ok === false) {
          // 宿主说了原因就原样带走(r24 L776 封闭集):no-workspace 与 directory-unreadable
          // 对用户是两件事,不能糊成一个错误码;拿不到路径时不自己去 probe 新路径
          sendJson(res, 200, {
            ok: false,
            code: 'workspace/unavailable',
            reason: resolved.detail ?? 'no-workspace',
          })
          return
        }
        if (url.searchParams.get('once') === '1') {
          sendJson(res, 200, { ok: true, ...onceSnapshot(await getService(), resolved.workspace) })
          return
        }
        const loaded = await store.read(resolved.workspace)
        if (loaded.ok === false) {
          // 读取失败提示要给出错位置与原因,恢复入口要打开两个文件:路径与详情一起带出
          const detail = typeof loaded.detail === 'string'
            ? loaded.detail
            : (loaded.detail === null || loaded.detail === undefined ? null : JSON.stringify(loaded.detail))
          const pathOf = (fn) => (typeof store?.[fn] === 'function' && resolved.workspace ? store[fn](resolved.workspace) : null)
          sendJson(res, 200, {
            ok: false,
            code: 'config/corrupted',
            reason: loaded.reason,
            detail,
            workspace: resolved.workspace,
            tasksPath: pathOf('tasksPathOf'),
            supplementPath: pathOf('supplementPathOf'),
          })
          return
        }
        const service = await getService()
        // 只有面板显式要求时才探测。目标不可达不能阻断工作区读取。
        if (url.searchParams.get('probe') === '1') {
          await service.probeWorkspace(resolved.workspace).catch(() => {})
        }
        const runs = service.list().filter((run) => run.workspace === resolved.workspace)
        // `.vscode` 可读但不可写是置灰态不是损坏:读取照常返回,同时告诉面板写操作要不要置灰
        const writable = typeof store?.writable === 'function' ? await store.writable(resolved.workspace) : true
        const agentTasks = service.withAgentTasks?.(resolved.workspace, loaded.configs, loaded.groups)
          ?? { configs: loaded.configs, groups: loaded.groups }
        sendJson(res, 200, {
          ok: true,
          workspace: resolved.workspace,
          revision: loaded.revision,
          configs: agentTasks.configs,
          groups: agentTasks.groups,
          runs,
          writable: writable !== false,
          // 对账提示与未归属任务:详情区第 5 项要显示「命令已被修改」「任务类型被改回」
          // 任务缺失与未归属任务提示只给面板。
          notes: loaded.notes ?? [],
          unownedTasks: loaded.unownedTasks ?? [],
        })
      },
    },
    {
      method: 'POST',
      path: ROUTES.runs,
      handle: async (req, res) => {
        const request = new AbortController()
        if (res.destroyed) return
        res.once('close', () => request.abort())
        const body = await readBody(req)
        if (body === null || typeof body?.configId !== 'string') {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'configId-required' })
          return
        }
        const resolved = await workspaceOf(req)
        if (resolved.ok === false) {
          sendJson(res, 200, { ok: false, code: 'workspace/unavailable' })
          return
        }
        const service = await getService()
        const result = await service.start({ configId: body.configId, workspace: resolved.workspace, waitForLaunch: false, signal: request.signal })
        sendJson(res, 200, result)
      },
    },
    {
      method: 'POST',
      path: ROUTES.configs,
      handle: async (req, res) => {
        const body = await readBody(req)
        if (body === null || typeof body?.configuration !== 'object' || body.configuration === null) {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'configuration-required' })
          return
        }
        const resolved = await workspaceOf(req)
        if (resolved.ok === false) {
          sendJson(res, 200, { ok: false, code: 'workspace/unavailable' })
          return
        }
        const service = await getService()
        const result = await service.saveConfig({
          workspace: resolved.workspace,
          configuration: body.configuration,
          expectedRevision: typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined,
        })
        sendJson(res, 200, result)
      },
    },
    {
      method: 'DELETE',
      path: ROUTES.configs,
      handle: async (req, res, { url }) => {
        const configId = url.searchParams.get('configId')
        if (configId === null || configId.trim() === '') {
          sendJson(res, 200, { ok: false, code: 'config/not-found' })
          return
        }
        const resolved = await workspaceOf(req)
        if (resolved.ok === false) {
          sendJson(res, 200, { ok: false, code: 'workspace/unavailable' })
          return
        }
        const revision = url.searchParams.get('expectedRevision')
        // editor=true 是编辑器的删除:载荷里的基准在同一把锁内校验,成功返回继续保存用的 base;
        // 其余调用方(面板与 Agent)走原删除,载荷不参与
        if (url.searchParams.get('editor') === 'true') {
          const body = await readBody(req)
          if (!isEditorBase(body?.base)) {
            sendJson(res, 200, { ok: false, code: 'config/invalid', reason: body === null ? 'invalid-json' : 'invalid-base', parameter: 'base' })
            return
          }
          const service = await getService()
          sendJson(res, 200, await service.deleteConfigEditor({
            workspace: resolved.workspace,
            configId,
            expectedRevision: revision === null ? undefined : Number(revision),
            base: body.base,
          }))
          return
        }
        const service = await getService()
        const result = await service.deleteConfig({
          workspace: resolved.workspace,
          configId,
          expectedRevision: revision === null ? undefined : Number(revision),
        })
        sendJson(res, 200, result)
      },
    },
    // ---- 列表整理(第 2/3 节):单配置显示元数据、配置级立即写盘、新建与移除空分组 ----
    {
      method: 'GET',
      path: ROUTES.configMeta,
      handle: async (req, res, { url }) => {
        const configId = url.searchParams.get('configId')
        const resolved = await workspaceOf(req)
        if (resolved.ok === false) {
          sendJson(res, 200, { ok: false, code: 'workspace/unavailable', reason: resolved.detail ?? resolved.reason ?? 'no-workspace' })
          return
        }
        const service = await getService()
        sendJson(res, 200, await service.configMeta({ workspace: resolved.workspace, configId: configId ?? '' }))
      },
    },
    {
      method: 'PATCH',
      path: ROUTES.configMeta,
      handle: async (req, res) => {
        const body = await readBody(req)
        if (body === null || typeof body?.configId !== 'string' || body.configId === '') {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'configId-required', parameter: 'configId' })
          return
        }
        if (body.patch === undefined || body.patch === null || typeof body.patch !== 'object' || Array.isArray(body.patch)) {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'patch-required', parameter: 'patch' })
          return
        }
        const resolved = await workspaceOf(req)
        if (resolved.ok === false) {
          sendJson(res, 200, { ok: false, code: 'workspace/unavailable', reason: resolved.detail ?? resolved.reason ?? 'no-workspace' })
          return
        }
        const service = await getService()
        sendJson(res, 200, await service.patchConfigMeta({
          workspace: resolved.workspace,
          configId: body.configId,
          patch: body.patch,
          expectedRevision: typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined,
        }))
      },
    },
    {
      method: 'POST',
      path: ROUTES.configsOrder,
      handle: async (req, res) => {
        const body = await readBody(req)
        if (body === null || !Array.isArray(body?.orders)) {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'invalid-orders', parameter: 'orders' })
          return
        }
        const resolved = await workspaceOf(req)
        if (resolved.ok === false) {
          sendJson(res, 200, { ok: false, code: 'workspace/unavailable', reason: resolved.detail ?? resolved.reason ?? 'no-workspace' })
          return
        }
        const service = await getService()
        sendJson(res, 200, await service.reorderConfigs({
          workspace: resolved.workspace,
          orders: body.orders,
          groupOrders: body.groupOrders,
          expectedRevision: body.expectedRevision,
        }))
      },
    },
    {
      method: 'PATCH',
      path: ROUTES.configsGroup,
      handle: async (req, res) => {
        const body = await readBody(req)
        if (body === null || typeof body?.configId !== 'string' || body.configId === '') {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'configId-required', parameter: 'configId' })
          return
        }
        if (body.group !== undefined && body.group !== null && (typeof body.group !== 'string' || body.group.trim() === '')) {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'invalid-group', parameter: 'group' })
          return
        }
        const resolved = await workspaceOf(req)
        if (resolved.ok === false) {
          sendJson(res, 200, { ok: false, code: 'workspace/unavailable', reason: resolved.detail ?? resolved.reason ?? 'no-workspace' })
          return
        }
        const service = await getService()
        sendJson(res, 200, await service.patchConfigMeta({
          workspace: resolved.workspace,
          configId: body.configId,
          patch: { group: body.group ?? null },
          expectedRevision: typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined,
        }))
      },
    },
    {
      method: 'POST',
      path: ROUTES.groups,
      handle: async (req, res) => {
        const body = await readBody(req)
        if (body === null || typeof body?.name !== 'string' || body.name.trim() === '') {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'invalid-name', parameter: 'name' })
          return
        }
        const resolved = await workspaceOf(req)
        if (resolved.ok === false) {
          sendJson(res, 200, { ok: false, code: 'workspace/unavailable', reason: resolved.detail ?? resolved.reason ?? 'no-workspace' })
          return
        }
        const service = await getService()
        sendJson(res, 200, await service.createGroup({
          workspace: resolved.workspace,
          name: body.name,
          expectedRevision: typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined,
        }))
      },
    },
    {
      method: 'DELETE',
      path: ROUTES.groups,
      handle: async (req, res, { url }) => {
        const name = url.searchParams.get('name')
        if (name === null || name.trim() === '') {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'invalid-name', parameter: 'name' })
          return
        }
        const resolved = await workspaceOf(req)
        if (resolved.ok === false) {
          sendJson(res, 200, { ok: false, code: 'workspace/unavailable', reason: resolved.detail ?? resolved.reason ?? 'no-workspace' })
          return
        }
        const revision = url.searchParams.get('expectedRevision')
        const service = await getService()
        sendJson(res, 200, await service.removeGroup({
          workspace: resolved.workspace,
          name,
          expectedRevision: revision === null ? undefined : Number(revision),
        }))
      },
    },
    // ---- 分组折叠(第 3 节 L39 的持久化要求,浏览器内部契约;Agent 动作表不含它) ----
    // 只改补充文件里目标组的 collapsed,任务文件一个字节都不动
    {
      method: 'PATCH',
      path: ROUTES.groups,
      handle: async (req, res) => {
        const body = await readBody(req)
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'body-invalid' })
          return
        }
        const extra = unknownArgument(Object.keys(body), GROUP_PATCH_PARAMS)
        if (extra !== null) {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'unknown-argument', parameter: extra })
          return
        }
        if (typeof body.name !== 'string' || body.name.trim() === '') {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'invalid-name', parameter: 'name' })
          return
        }
        if (typeof body.collapsed !== 'boolean') {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'invalid-collapsed', parameter: 'collapsed' })
          return
        }
        // 修订号只接受安全非负整数;给了别的东西是调用方的错,不是冲突
        if (isSafePositiveInteger(body.expectedRevision) === false) {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'invalid-revision', parameter: 'expectedRevision' })
          return
        }
        const resolved = await workspaceOf(req)
        if (resolved.ok === false) {
          sendJson(res, 200, { ok: false, code: 'workspace/unavailable', reason: resolved.reason ?? 'no-workspace' })
          return
        }
        const service = await getService()
        sendJson(res, 200, await service.setGroupCollapsed({
          workspace: resolved.workspace,
          name: body.name,
          collapsed: body.collapsed,
          expectedRevision: body.expectedRevision ?? undefined,
        }))
      },
    },
    // ---- 工作区扫描与批量导入 ----
    {
      method: 'POST',
      path: ROUTES.configScan,
      handle: async (req, res) => {
        const resolved = await workspaceOf(req)
        if (resolved.ok === false) {
          sendJson(res, 200, { ok: false, code: 'workspace/unavailable', reason: resolved.detail ?? resolved.reason ?? 'no-workspace' })
          return
        }
        const service = await getService()
        if (acceptsNdjson(req) === true) {
          res.writeHead(200, {
            'content-type': 'application/x-ndjson; charset=utf-8',
            'cache-control': 'no-store',
            'x-accel-buffering': 'no',
          })
          res.flushHeaders?.()
          const canWrite = () => res.writableEnded !== true && res.destroyed !== true
          const writeFrame = (frame) => {
            if (canWrite() === false) return
            res.write(`${JSON.stringify(frame)}\n`)
          }
          const finishWith = (frame) => {
            if (canWrite() === false) return
            res.write(`${JSON.stringify(frame)}\n`)
            if (canWrite() === true) res.end()
          }
          let lastProgress = { dir: '', scannedDirs: 0, discovered: 0, elapsedMs: 0 }
          let lastProgressAt = Date.now()
          let lastWriteAt = lastProgressAt
          writeFrame({ kind: 'progress', progress: lastProgress })
          let heartbeat = null
          try {
            heartbeat = setInterval(() => {
              const now = Date.now()
              if (now - lastWriteAt < SCAN_PROGRESS_INTERVAL_MS) return
              writeFrame({
                kind: 'progress',
                progress: {
                  dir: lastProgress.dir,
                  scannedDirs: lastProgress.scannedDirs,
                  discovered: lastProgress.discovered,
                  elapsedMs: lastProgress.elapsedMs + (now - lastProgressAt),
                },
              })
              lastWriteAt = now
            }, SCAN_PROGRESS_INTERVAL_MS)
            heartbeat.unref?.()
            const result = await service.scanConfigProjects({
              workspace: resolved.workspace,
              options: {
                onProgress: (progress) => {
                  const now = Date.now()
                  lastProgress = {
                    dir: progress.dir,
                    scannedDirs: progress.scannedDirs,
                    discovered: progress.discovered,
                    elapsedMs: progress.elapsedMs,
                  }
                  lastProgressAt = now
                  lastWriteAt = now
                  writeFrame({ kind: 'progress', progress })
                },
              },
            })
            finishWith({ kind: 'result', result })
          } catch {
            finishWith({ kind: 'result', result: { ok: false, code: 'internal', reason: 'scan-failed' } })
          } finally {
            if (heartbeat !== null) clearInterval(heartbeat)
          }
          return
        }
        sendJson(res, 200, await service.scanConfigProjects({ workspace: resolved.workspace }))
      },
    },
    {
      method: 'POST',
      path: ROUTES.configImport,
      handle: async (req, res) => {
        const body = await readBody(req)
        if (body === null || Array.isArray(body?.keys) === false || body.keys.length === 0 || body.keys.some((key) => typeof key !== 'string')) {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'keys-required' })
          return
        }
        if (body.keys.length > SCAN_IMPORT_MAX_KEYS) {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'keys-limit-exceeded' })
          return
        }
        const resolved = await workspaceOf(req)
        if (resolved.ok === false) {
          sendJson(res, 200, { ok: false, code: 'workspace/unavailable', reason: resolved.detail ?? resolved.reason ?? 'no-workspace' })
          return
        }
        const service = await getService()
        sendJson(res, 200, await service.importConfigSuggestions({ workspace: resolved.workspace, keys: body.keys }))
      },
    },
    // ---- 配置编辑器(第 3 节):面板内部的调用 ----
    // 载荷的字段校验一律回 config/invalid 并带 parameter,读文件放到后面
    {
      method: 'POST',
      path: ROUTES.configsDuplicate,
      handle: async (req, res) => {
        const body = await readBody(req)
        if (body === null || typeof body?.configId !== 'string' || body.configId === '') {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'configId-required', parameter: 'configId' })
          return
        }
        const resolved = await workspaceOf(req)
        if (resolved.ok === false) {
          sendJson(res, 200, { ok: false, code: 'workspace/unavailable' })
          return
        }
        const service = await getService()
        const result = await service.duplicateConfig({
          workspace: resolved.workspace,
          configId: body.configId,
          label: typeof body.label === 'string' ? body.label : undefined,
          expectedRevision: typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined,
        })
        sendJson(res, 200, result)
      },
    },
    {
      // 独立改名入口；编辑器里的改名随保存提交。
      method: 'PATCH',
      path: ROUTES.configs,
      handle: async (req, res) => {
        const body = await readBody(req)
        if (body === null || typeof body?.configId !== 'string' || body.configId === '') {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'configId-required', parameter: 'configId' })
          return
        }
        const resolved = await workspaceOf(req)
        if (resolved.ok === false) {
          sendJson(res, 200, { ok: false, code: 'workspace/unavailable' })
          return
        }
        const service = await getService()
        const result = await service.saveConfig({
          workspace: resolved.workspace,
          configuration: body.configuration ?? { ...body, configId: body.configId },
          expectedRevision: typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined,
        })
        sendJson(res, 200, result)
      },
    },
    {
      method: 'POST',
      path: ROUTES.tasksRebuild,
      handle: async (req, res) => {
        const body = await readBody(req)
        // 重建前提是用户明确确认:确认之前不写任何文件
        if (body?.confirm !== true) {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'confirm-required', parameter: 'confirm' })
          return
        }
        const resolved = await workspaceOf(req)
        if (resolved.ok === false) {
          sendJson(res, 200, { ok: false, code: 'workspace/unavailable' })
          return
        }
        const service = await getService()
        sendJson(res, 200, await service.rebuildTasksFile({ workspace: resolved.workspace, confirm: true }))
      },
    },
    {
      method: 'GET',
      path: ROUTES.editor,
      handle: async (req, res) => {
        const resolved = await workspaceOf(req)
        if (resolved.ok === false) {
          sendJson(res, 200, { ok: false, code: 'workspace/unavailable', reason: 'no-workspace' })
          return
        }
        const service = await getService()
        const opened = await service.openConfigEditor({ workspace: resolved.workspace })
        if (!opened.ok) return sendJson(res, 200, opened)
        const targets = process.platform !== 'win32' && Array.isArray(opened.targets)
          ? opened.targets.filter(item => !requiresWindows(item.type)) : opened.targets
        sendJson(res, 200, { ...opened, targets, hostPlatform: process.platform })
      },
    },
    {
      method: 'POST',
      path: ROUTES.editorProject,
      handle: async (req, res) => {
        const resolved = await workspaceOf(req)
        if (!resolved.ok) return sendJson(res, 200, { ok: false, code: 'workspace/unavailable', detail: '请先打开工作区。' })
        const { action, targetId, paths, revision, cwd, stepCwds, configId, mode, root, extras, exclude, init } = await readBody(req) ?? {}
        const service = await getService()
        sendJson(res, 200, await service.projectMapping({ workspace: resolved.workspace, action, targetId, paths, revision, cwd, stepCwds,
          ...(configId !== undefined ? { configId, mode, root, extras, exclude, init } : {}) }))
      },
    },
    {
      method: 'POST',
      path: ROUTES.editorRecheck,
      handle: async (req, res) => {
        const body = await readBody(req)
        const resolved = await workspaceOf(req)
        if (resolved.ok === false) {
          sendJson(res, 200, { ok: false, code: 'workspace/unavailable', reason: 'no-workspace' })
          return
        }
        const service = await getService()
        sendJson(res, 200, await service.recheckConfigEditor({ workspace: resolved.workspace, base: body?.base }))
      },
    },
    {
      method: 'POST',
      path: ROUTES.editorSave,
      handle: async (req, res) => {
        const body = await readBody(req)
        if (body === null || typeof body?.configuration !== 'object' || body.configuration === null) {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'configuration-required', parameter: 'configuration' })
          return
        }
        const mode = ['create', 'update', 'save-as'].includes(body.mode) ? body.mode : null
        if (mode === null) {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'invalid-mode', parameter: 'mode' })
          return
        }
        if (mode === 'save-as' && (typeof body.missingConfigId !== 'string' || !body.missingConfigId.trim())) {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'configId-required', parameter: 'missingConfigId' })
          return
        }
        // 单纯追加不需要先打开编辑器；改已有配置或同时改排序则必须提供原快照。
        if ((mode === 'update' || (mode === 'create' && body.orders?.length)) && !isEditorBase(body.base)) {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'invalid-base', parameter: 'base' })
          return
        }
        const resolved = await workspaceOf(req)
        if (resolved.ok === false) {
          sendJson(res, 200, { ok: false, code: 'workspace/unavailable' })
          return
        }
        const service = await getService()
        const result = await service.saveConfigEditor({
          workspace: resolved.workspace,
          configuration: body.configuration,
          mode,
          base: body.base ?? null,
          overwrite: mode === 'update' && body.overwrite === true,
          ...(mode === 'save-as' ? { missingConfigId: body.missingConfigId } : {}),
          expectedRevision: typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined,
          orders: mode === 'save-as' ? undefined : body.orders,
        })
        sendJson(res, 200, result)
      },
    },
    {
      method: 'POST',
      path: ROUTES.editorDuplicate,
      handle: async (req, res) => {
        const body = await readBody(req)
        if (body === null || typeof body?.configId !== 'string' || body.configId === '') {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'configId-required', parameter: 'configId' })
          return
        }
        if (!isEditorBase(body.base)) {
          sendJson(res, 200, { ok: false, code: 'config/invalid', reason: 'invalid-base', parameter: 'base' })
          return
        }
        const resolved = await workspaceOf(req)
        if (resolved.ok === false) {
          sendJson(res, 200, { ok: false, code: 'workspace/unavailable' })
          return
        }
        const service = await getService()
        sendJson(res, 200, await service.duplicateConfigEditor({
          workspace: resolved.workspace,
          configId: body.configId,
          base: body.base,
          label: typeof body.label === 'string' ? body.label : undefined,
          expectedRevision: typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined,
        }))
      },
    },
    {
      method: 'GET',
      path: ROUTES.runRaw,
      handle: async (req, res, { runId, url }) => {
        const service = await getService()
        const resolved = await workspaceOf(req, url.searchParams.get('workspaceId') ?? header(req, WORKSPACE_HEADER))
        const record = service.recordOf(runId)
        if (!record) return sendJson(res, 404, { ok: false, code: 'run/not-found' })
        if (!resolved.ok || resolved.workspace !== record.workspace) return sendJson(res, 403, { ok: false, code: 'workspace/unavailable', reason: 'workspace-mismatch' })
        if (!record.ephemeral && !record.cleared) return sendJson(res, 409, { ok: false, code: 'log/unreadable', reason: 'not-cleared' })
        const opened = record.ephemeral || record.archived ? await record.openReader() : await openStoredLog(service, record)
        if (!opened.ok) return sendJson(res, 404, { ok: false, code: 'log/unreadable', reason: opened.detail })
        try {
          const { size } = await opened.handle.stat()
          const current = service.recordOf(runId)
          if (!current || current.runSeq !== record.runSeq) return sendJson(res, 409, { ok: false, code: 'log/invalid-cursor' })
          res.writeHead(200, {
            'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff',
            'content-length': size,
            'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; sandbox",
          })
          if (size === 0) return res.end()
          // 句柄可能指向被下一轮原位复用的文件，读完每块后再确认其代次。
          await pipeline(opened.handle.createReadStream({ end: size - 1 }), async function* (chunks) {
            let remaining = size
            for await (const chunk of chunks) {
              if (service.recordOf(runId)?.runSeq !== record.runSeq) throw new Error('下载期间日志已换代')
              remaining -= chunk.length
              yield chunk
            }
            if (remaining) throw new Error('下载期间日志被截断')
          }, res)
        } finally {
          await opened.handle.close()
        }
      },
    },
    {
      method: 'GET',
      path: ROUTES.runLog,
      handle: async (req, res, { runId, url }) => {
        const service = await getService()
        if (!await checkOnceAccess(service, runId, req, res)) return
        // 缺参数时必须是 undefined:Number(null) 是 0,会把默认值顶掉;
        // 空串同缺省;不是整数的查串原样交给服务层按 log/invalid-argument 拒绝
        const numberParam = (name) => {
          const raw = url.searchParams.get(name)
          if (raw === null || raw.trim() === '') return undefined
          const value = Number(raw)
          return Number.isFinite(value) ? value : raw
        }
        const result = await service.readLog({
          runId,
          afterByte: numberParam('afterByte'),
          beforeLine: numberParam('beforeLine'),
          runSeq: numberParam('runSeq'),
          limitLines: numberParam('limitLines'),
        })
        sendJson(res, 200, result)
      },
    },
    {
      // 单项显示元数据:只给配置名/分组/排序/隐藏,命令与环境变量不外发
      method: 'GET',
      path: ROUTES.runDisplay,
      handle: async (req, res, { runId }) => {
        const service = await getService()
        sendJson(res, 200, await service.readRunDisplay(runId))
      },
    },
    {
      method: 'POST',
      path: ROUTES.runSearch,
      handle: async (req, res, { runId }) => {
        const body = await readBody(req)
        const service = await getService()
        if (!await checkOnceAccess(service, runId, req, res)) return
        // 参数名不在表里的一律回 internal(与 Agent 面「不认识的参数名」同一口径),
        // 类型不对归 log/invalid-argument,由 deep-search 的第 0 步判。
        if (rejectUnknownArgument(res, body, SEARCH_START_PARAMS)) return
        // 四个深搜调用都是 async:不 await 就会把 Promise 直接 stringify 成 {}
        sendJson(res, 200, await service.startDeepSearch({
          runId,
          pattern: body?.pattern,
          caseSensitive: body?.caseSensitive,
          wholeWord: body?.wholeWord,
          regex: body?.regex,
          panelId: panelIdOf(req),
        }))
      },
    },
    {
      method: 'POST',
      path: ROUTES.searchPage,
      handle: async (req, res) => {
        const body = await readBody(req)
        const service = await getService()
        if (rejectUnknownArgument(res, body, SEARCH_PAGE_PARAMS)) return
        if (!await checkOnceAccess(service, service.searchRunId?.(body?.snapshotId), req, res)) return
        sendJson(res, 200, await service.pageDeepSearch({
          snapshotId: body?.snapshotId,
          page: body?.page,
          panelId: panelIdOf(req),
        }))
      },
    },
    {
      method: 'POST',
      path: ROUTES.searchContext,
      handle: async (req, res) => {
        const body = await readBody(req)
        const service = await getService()
        if (rejectUnknownArgument(res, body, SEARCH_CONTEXT_PARAMS)) return
        if (!await checkOnceAccess(service, service.searchRunId?.(body?.snapshotId), req, res)) return
        sendJson(res, 200, await service.contextDeepSearch({
          snapshotId: body?.snapshotId,
          matchIndex: body?.matchIndex,
          panelId: panelIdOf(req),
        }))
      },
    },
    {
      method: 'POST',
      path: ROUTES.searchRelease,
      handle: async (req, res) => {
        const body = await readBody(req)
        const service = await getService()
        if (rejectUnknownArgument(res, body, SEARCH_RELEASE_PARAMS)) return
        if (!await checkOnceAccess(service, service.searchRunId?.(body?.snapshotId), req, res)) return
        // 释放按面板归属:缺 panelId 时与发起/翻页/上下文同归默认桶,不跨面板释放别人的快照
        sendJson(res, 200, await service.releaseDeepSearch({ snapshotId: body?.snapshotId, panelId: panelIdOf(req) }))
      },
    },
    {
      method: 'GET',
      path: ROUTES.events,
      // 帧通道订阅(SSE)。GET 只过宿主闸门,由 index.js 的 withRouteGate 保证
      handle: async (req, res, { url }) => {
        const service = await getService()
        const runId = url.searchParams.get('runId')?.trim()
        if (runId && !await checkOnceAccess(service, runId, req, res, url)) return
        // 前端标识:优先用面板自带的连接标识,缺省由订阅请求的 clientId 决定
        await service.subscribeFrames({ req, res, url, fallbackClientId: panelIdOf(req) })
      },
    },
    {
      method: 'POST',
      path: ROUTES.runStop,
      handle: async (req, res, { runId }) => {
        const body = await readBody(req)
        const service = await getService()
        if (!await checkOnceAccess(service, runId, req, res)) return
        const result = await service.stop({ runId, force: body?.force === true })
        sendJson(res, 200, { ...result, runId })
      },
    },
    {
      method: 'GET',
      path: ROUTES.runPid,
      handle: async (req, res, { runId }) => {
        const service = await getService()
        if (!await checkOnceAccess(service, runId, req, res)) return
        sendJson(res, 200, { ...await service.pidOf(runId), runId })
      },
    },
    {
      method: 'POST',
      path: ROUTES.runRestart,
      handle: async (req, res, { runId }) => {
        const request = new AbortController()
        if (res.destroyed) return
        res.once('close', () => request.abort())
        const body = await readBody(req)
        const service = await getService()
        const result = await service.restart(runId, { panelCancel: body?.cancelRestart === true, signal: request.signal })
        sendJson(res, 200, { runId, ...result })
      },
    },
    {
      method: 'POST',
      path: ROUTES.runAbandon,
      handle: async (req, res, { runId }) => {
        const body = await readBody(req)
        if (body?.confirm !== true) return sendJson(res, 200, { ok: false, code: 'run/abandon-rejected', reason: 'confirm-required', runId })
        const service = await getService()
        const result = await service.abandon(runId)
        sendJson(res, 200, { ...result, runId })
      },
    },
    {
      method: 'DELETE',
      path: ROUTES.run,
      handle: async (req, res, { runId }) => {
        const body = await readBody(req)
        // 清理是删记录:必须显式确认,与 Agent 路径同一条规则
        if (body?.confirm !== true) {
          sendJson(res, 200, { ok: false, code: 'run/clear-rejected', reason: 'confirm-required', runId })
          return
        }
        const service = await getService()
        if (!await checkOnceAccess(service, runId, req, res)) return
        const result = await service.clear(runId, { expectedArchiveRunId: body.expectedArchiveRunId })
        sendJson(res, 200, { ...result, runId })
      },
    },
  ]

  // 路径匹配:把 :param 位置切出来
  const compiled = routes.map((route) => {
    const segments = route.path.split('/').filter((part) => part !== '')
    return { ...route, segments }
  })

  const match = (method, pathname) => {
    const parts = pathname.split('/').filter((part) => part !== '')
    for (const route of compiled) {
      if (route.method !== method) continue
      if (route.segments.length !== parts.length) continue
      const params = {}
      let matched = true
      for (let i = 0; i < route.segments.length; i += 1) {
        const segment = route.segments[i]
        if (segment.startsWith(':')) {
          params[segment.slice(1)] = decodeURIComponent(parts[i])
          continue
        }
        if (segment !== parts[i]) {
          matched = false
          break
        }
      }
      if (matched) return { route, params }
    }
    return null
  }

  return {
    async handle(req, res) {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const pathname = url.pathname.startsWith(API_PREFIX)
        ? url.pathname.slice(API_PREFIX.length) || '/'
        : url.pathname
      let found
      try {
        found = match(req.method ?? 'GET', pathname)
      } catch (error) {
        if (error instanceof URIError) {
          sendJson(res, 400, { ok: false, code: 'route/invalid-path', message: '请求路径编码非法' })
          return
        }
        throw error
      }
      if (found === null) {
        sendJson(res, 404, { ok: false, code: 'route/not-found', path: pathname })
        return
      }
      try {
        if (found.route.path !== ROUTES.health) requireSubprocess()
        await found.route.handle(req, res, { ...found.params, url })
      } catch (error) {
        if (!res.headersSent) {
          if (error instanceof SubprocessUnavailableError) return sendJson(res, 200, subprocessUnavailable())
          sendJson(res, 500, { ok: false, code: 'internal', message: String(error?.message ?? error) })
        }
      }
    },
    match,
  }
}
