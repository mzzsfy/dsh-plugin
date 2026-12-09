// 工作目录解析:配置落盘与项目扫描都跟随"宿主当前工作区",不跟随进程启动目录。
//
// 宿主 0.2.2 起把工作区做成 durable registry(ctx.workspaceRegistry),没有同步的
// "当前工作区"读取口:活动上下文只存在于 Web 客户端的连接状态里。因此按优先级取:
//   1. options.workspace —— 调用方显式指定(测试与多工位隔离);
//   2. env DSH_RUN_DASHBOARD_WORKSPACE —— 部署侧显式钉住;
//   3. ctx.get('workspaceRegistry').list()[0] —— 宿主工作区注册表的首条(注册表顺序即显示顺序,
//      新建的工作区排在最前;单工作区部署下它就是用户的工程目录);
//   4. ctx.get('workspace')?.list() —— 旧代际/别名服务,形状同 list()[].path;
//   5. process.cwd() —— 最后退路。走到这里说明上面全部缺失或解析失败,
//      必须打日志说明落点与原因,不能静默使用启动目录。
//
// 返回值带 source,健康面与 UI 据此解释"配置写到了哪里、为什么"。
import { env as processEnv } from 'node:process'

export const WORKSPACE_ENV = 'DSH_RUN_DASHBOARD_WORKSPACE'
export const WORKSPACE_SOURCES = Object.freeze({
  option: 'option',
  env: 'env',
  registry: 'registry',
  service: 'service',
  cwd: 'cwd',
})

const textOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)

// 工作区实体只有一个形状约定:path 是绝对目录
const pathOf = (entry) => textOf(entry?.path)

const firstWorkspacePath = (list) => {
  const items = Array.isArray(list) ? list : []
  for (const item of items) {
    const path = pathOf(item)
    if (path !== null) return path
  }
  return null
}

/**
 * 从宿主上下文解析工作区目录。
 * @param ctx - 宿主上下文;允许为 null(纯测试)
 * @param options - `{ option, env, cwd, logger }`:option 来自插件配置,env/cwd 只在测试里替换
 * @returns `{ workspace, source, reason }`;source=cwd 时 reason 说明为什么回落
 */
export function resolveWorkspace(ctx, {
  option = null,
  env = processEnv,
  cwd = process.cwd(),
  logger = console,
} = {}) {
  const asked = textOf(option)
  if (asked !== null) return { workspace: asked, source: WORKSPACE_SOURCES.option, reason: '插件配置显式指定' }
  const fromEnv = textOf(env?.[WORKSPACE_ENV])
  if (fromEnv !== null) return { workspace: fromEnv, source: WORKSPACE_SOURCES.env, reason: `${WORKSPACE_ENV} 显式指定` }

  const get = typeof ctx?.get === 'function' ? (name) => ctx.get(name) : () => undefined
  const failures = []
  for (const name of ['workspaceRegistry', 'workspace']) {
    let service
    try {
      service = get(name)
    } catch (error) {
      failures.push(`${name}: ${String(error && error.message || error)}`)
      continue
    }
    if (service === null || service === undefined) {
      failures.push(`${name}: 服务不存在`)
      continue
    }
    if (typeof service.list !== 'function') {
      failures.push(`${name}: 无 list()`)
      continue
    }
    try {
      const path = firstWorkspacePath(service.list())
      if (path !== null) {
        return { workspace: path, source: name === 'workspaceRegistry' ? WORKSPACE_SOURCES.registry : WORKSPACE_SOURCES.service, reason: `宿主 ${name}.list()[0].path` }
      }
      failures.push(`${name}: 注册表为空`)
    } catch (error) {
      failures.push(`${name}: list() 抛错 ${String(error && error.message || error)}`)
    }
  }

  const reason = failures.length === 0 ? '宿主未提供工作区服务' : failures.join('; ')
  logger?.warn?.(`[run-dashboard] 取不到宿主工作区(${reason}), 回落到进程启动目录 ${cwd}:配置与扫描都会落在这里, 请在插件配置 workspace 或 env ${WORKSPACE_ENV} 显式指定工程目录`)
  return { workspace: cwd, source: WORKSPACE_SOURCES.cwd, reason }
}