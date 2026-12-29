import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, posix, resolve } from 'node:path'
import { destinationOf } from './project-mapping.mjs'
import { checkProjectLocation, projectInputs } from './project-inputs.mjs'
import { projectPaths, projectSnapshot } from './project-snapshot.mjs'
import { executionPaths, invalidProjectRelativeCwd, projectRootOf } from './remote-project.mjs'
import { isContainerTargetType } from './targets.mjs'
import { initStep } from './project-init.mjs'
import { sshDependencyKey, sshInit } from './project-ssh-init.mjs'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const invalid = '配置、环境或运行文件范围已变化，请重新预览并确认。'
export const unavailablePlan = detail => ({ ok: false, code: 'target/unavailable', reason: 'project-unavailable', detail })
const refuse = detail => { throw new Error(detail) }
const list = values => {
  if (!Array.isArray(values) || values.length > 128 || values.some(v => typeof v !== 'string' || !v.trim() || v.length > 1024 || /[\0\r\n]/.test(v))) refuse('请逐行填写相对路径。')
  return [...new Set(values)]
}

function initialization({ policy, command, watch } = {}) {
  if (!['auto', 'always', 'manual', 'off'].includes(policy) || typeof command !== 'string' || command.length > 8192 || command.includes('\0') || (policy !== 'off' && !command.trim())) refuse('请检查初始化策略及命令。')
  const files = list(watch)
  if (files.length) projectPaths(files)
  return { policy, command, watch: files }
}

function targetLocation(target, cwd) {
  if (['ssh', 'docker-remote'].includes(target.type)) {
    if (target.type === 'ssh' && invalidProjectRelativeCwd(cwd)) refuse('SSH 使用独立项目副本，请将工作目录改为工作区内相对路径。')
    return destinationOf(target, projectRootOf(target, cwd)) ?? refuse('请核对连接身份、容器工作目录与自定义挂载。')
  }
  return isContainerTargetType(target.type) ? `${target.image} → ${projectRootOf(target, cwd)}` : target.distro || '本机'
}

export async function wslWorkspace(workspace, target, inspect) {
  const args = ['-d', target.distro]
  if (target.user) args.push('-u', target.user)
  args.push('--exec', 'wslpath', '-a', '-u', workspace)
  const result = await inspect('wsl.exe', args, { windowsHide: true, timeout: 10000, maxBuffer: 8192 }).catch(() => null)
  const path = result?.stdout?.replace(/\r?\n$/, '')
  if (!path?.startsWith('/') || path === '/' || /[\0\r\n\\]/.test(path) || posix.resolve(path) !== path) refuse('所选 WSL 发行版无法解析当前工作区。')
  return path
}

export function goBuildSpec(config, profile) {
  const values = config.sdkValues ?? {}
  const builtin = config.sdkProfileId === 'go' && profile?.builtin
  if (builtin && !values.projectTool) {
    const flags = values.buildArgs ?? []
    if (!Array.isArray(flags) || flags.some(flag => !/^(?:-trimpath|-v|-tags=[\w.,]+|-ldflags=-[sw](?: -[sw])?|-buildvcs=false)$/.test(flag))) refuse('本机跨平台构建只接受常用纯 Go 编译参数，请去除不兼容参数。')
    return { source: values.source, output: values.output, flags, args: values.programArgs ?? [] }
  }
  if ((!config.sdkProfileId || builtin) && config.command === 'go' && config.args?.[0] === 'run' && config.args[1] === '.') {
    return { source: '.', output: 'dsh-app', flags: [], args: config.args.slice(2) }
  }
  return null
}

// 只绑定执行语义，不因重命名、排序或已授权文件内容变化而失效。
function identity(workspace, { config, target, sdk, profile, plan }) {
  const { configId, args, command, sdkValues, sdkProfileId, options } = config
  const environment = digest([resolve(workspace), configId, target, sdk, options])
  return { environment, binding: digest([environment, command, args, sdkProfileId, sdkValues, profile, plan.steps]) }
}

// 挂载源可缩至项目根，但容器内仍保留工作区相对路径，避免改写命令行。
export function projectLaunch(workspace, { plan, config, profile, target, sdk }, project, root) {
  const result = { ...plan, target, sdk, root, steps: [...plan.steps] }
  if (!project) return result
  const { strategy, artifact, root: dir } = project
  const container = isContainerTargetType(target.type)
  const base = root ?? projectRootOf(target, config.options?.cwd)
  if (strategy === 'shared' && container) {
    result.hostWorkspace = resolve(workspace, dir)
    result.mountRoot = posix.join(base, dir)
    result.checkMount = () => checkProjectLocation(workspace, { config, profile, root: dir, targetType: target.type })
  }
  if (strategy === 'local') {
    const build = goBuildSpec(config, profile)
    result.config = { ...result.config, command: posix.join(base, artifact), args: build.args }
    result.structured = true
    if (result.steps[0]?.kind === 'build') result.steps.shift()
  }
  const init = project.dependencyKey ? sshInit(project) : initStep({ plan: project, target })
  if (init?.python) {
    result.structured = true
    result.config = { ...result.config, command: target.type === 'local' ? resolve(workspace, dir, init.python) : posix.join(base, dir, init.python) }
  }
  if (init?.command) {
    result.steps.unshift({ kind: 'script', initializing: true, label: '环境初始化', command: init.command, args: [], cwd: dir, rootCwd: config.options?.cwd, env: config.options?.env ?? {}, target, sdk })
  }
  return result
}

// 引用由服务单独展开，不在 plan.steps 中，构建顺序以所属配置的完整步骤为准。
function invalidRemoteBuild({ config, plan }, strategy) {
  return plan.steps.some(step => step.kind === 'build' &&
    (strategy !== 'local' || !step.sdkCommand || config.hooks?.[0]?.kind !== 'build'))
}

async function preview(workspace, context, { mode = 'auto', root = '', extras = [], exclude = [], init }) {
  const { config, target, profile, plan } = context
  const cwd = config.options?.cwd
  if (!['auto', 'local', 'direct'].includes(mode) || typeof root !== 'string') refuse('请检查交付方式和项目目录。')
  const destination = targetLocation(target, cwd)
  const remote = ['ssh', 'docker-remote'].includes(target.type)
  if (target.type === 'ssh' && plan.steps.some(step => invalidProjectRelativeCwd(step.cwd))) refuse('SSH 使用独立项目副本，请将准备步骤工作目录改为工作区内相对路径。')
  if (target.type === 'wsl-bare' && [{ target, cwd }, ...plan.steps].some(step =>
    step.target.targetId !== target.targetId || step.kind === 'reference' || invalidProjectRelativeCwd(step.cwd),
  )) refuse('WSL 共享工作区需要同环境的相对工作目录。')
  const build = remote && goBuildSpec(config, profile)
  const strategy = !remote ? 'shared' : build && mode !== 'direct' ? 'local' : 'direct'
  if (mode === 'local' && strategy !== 'local') refuse('本机构建仅适用于通过 SSH 交付的 Go 模板或 go run . 配置。')
  if (strategy === 'shared' && (extras.length || exclude.length)) refuse('共享目录不能按上传清单过滤。')
  if (remote && plan.steps.some(step => step.target.targetId !== target.targetId || step.kind === 'reference')) refuse('独立交付不支持跨环境准备或引用任务，请使用同一项目中的脚本。')
  if (remote && invalidRemoteBuild(context, strategy)) refuse('请移除远程构建步骤；本机 Go 模板构建必须是首个启动前步骤。')
  const inputs = { mode, root, extras: list(extras), exclude: list(exclude) }
  const found = await projectInputs(workspace, { ...inputs, strategy, config, profile, targetType: target.type })
  if (strategy === 'direct' && (build || found.kind === 'go')) refuse('不自动上传 Go 源码编译，请选择本机构建。')
  const paths = found.paths.length ? projectPaths(found.paths) : []
  if (!paths.length && strategy === 'direct') refuse('没有可交付的运行文件。')
  const snapshot = paths.length ? await projectSnapshot(workspace, paths) : { bytes: 0, files: [] }
  const { environment, binding } = identity(workspace, context)
  const cacheKey = digest([environment, found.root])
  if (init !== undefined) inputs.init = initialization(init)
  const result = { ...inputs, inputRoot: inputs.root, root: found.root, strategy, kind: found.kind, paths, initOverride: init !== undefined, init: inputs.init ?? initialization(found.init) }
  if (isContainerTargetType(target.type) && strategy === 'shared') {
    if (target.volumes?.length) refuse('项目挂载不能与自定义卷混用。')
    const base = projectRootOf(target, cwd)
    const mount = posix.join(base, found.root)
    for (const step of [{ target, cwd }, ...plan.steps]) {
      if (step.target.targetId !== target.targetId || step.kind === 'reference') refuse('项目挂载要求所有步骤使用同一项目。')
      const path = executionPaths(target, '', step.cwd, base)?.cwd
      if (!path || (path !== mount && !path.startsWith(mount + '/'))) refuse('请将运行和构建工作目录设在挂载项目内。')
    }
  }
  if (strategy === 'local') {
    const source = build.source?.replaceAll('\\', '/')
    if (!source || source.startsWith('-')) refuse('请指定项目内 Go 入口。')
    if (source !== '.') projectPaths([source.replace(/^\.\//, '')])
    const [output] = projectPaths([build.output?.replaceAll('\\', '/').replace(/^\.\//, '')])
    const base = projectRootOf(target, cwd)
    const dir = posix.relative(base, executionPaths(target, '', cwd, base).cwd)
    result.artifact = posix.join(dir, output)
    projectPaths([...paths, result.artifact])
  }
  const directories = new Set()
  if (remote) {
    const base = projectRootOf(target, cwd)
    const files = result.artifact ? [...paths, result.artifact] : paths
    const steps = [{ cwd }, ...plan.steps.filter(step => step.kind !== 'build')]
    if (result.init.policy !== 'off') steps.push({ cwd: result.root })
    for (const step of steps) {
      const actual = executionPaths(target, '', step.cwd, base)
      if (!actual) refuse('工作目录不能超出项目副本。')
      const dir = posix.relative(base, actual.cwd)
      if (dir && !files.some(path => path.startsWith(`${dir}/`))) refuse('工作目录不在交付清单内，请补充文件或调整运行路径。')
      if (dir) directories.add(dir)
    }
  }
  const revision = digest([binding, result])
  const where = isContainerTargetType(target.type) && strategy === 'shared' ? `${target.image} → ${posix.join(projectRootOf(target, cwd), found.root)}` : destination
  return { plan: { ...result, bytes: snapshot.bytes, destination: where, revision }, snapshot, directories: [...directories], cacheKey, binding, inputs }
}

// 文件选择保存在宿主。重试用独立请求标识，旧运行结束不能消费刚刚提交的新请求。
export function createProjectPlans(dataDir) {
  const folder = join(dataDir, 'project-plans')
  const file = (workspace, id) => join(folder, `${digest([resolve(workspace), id])}.json`)
  const locks = new Map()
  function serial(path, fn) {
    const work = (locks.get(path) ?? Promise.resolve()).catch(() => {}).then(fn)
    locks.set(path, work)
    return work.finally(() => { if (locks.get(path) === work) locks.delete(path) })
  }
  async function read(path) {
    try {
      const saved = JSON.parse(await readFile(path, 'utf8'))
      const { plan, binding, inputs } = saved
      if (!binding || !inputs || typeof plan.root !== 'string' || !Number.isFinite(plan.bytes)) refuse(invalid)
      const { bytes, revision, ...result } = plan
      if (digest([binding, result]) !== revision) refuse(invalid)
      return saved
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw Object.assign(new Error('运行文件计划损坏，请关闭或重新预览确认。'), { code: 'project-corrupt' })
    }
  }
  async function save(path, value) {
    await mkdir(folder, { recursive: true })
    const tmp = `${path}.${randomUUID()}.tmp`
    try {
      await writeFile(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
      await rename(tmp, path)
    } finally { await rm(tmp, { force: true }) }
  }
  async function edit(workspace, context, args) {
    const path = file(workspace, context.config.configId)
    return serial(path, async () => {
      const action = args.action
      if (action === 'disable') { await rm(path, { force: true }); return { ok: true, plan: null } }
      if (action === 'read' || action === 'reinit') {
        const saved = await read(path)
        if (!saved) return action === 'read' ? { ok: true, plan: null } : unavailablePlan(invalid)
        let fresh
        try { fresh = await preview(workspace, context, saved.inputs) } catch { /* 仍允许修改原计划 */ }
        if (saved.plan.revision !== fresh?.plan.revision) {
          return action === 'read' ? { ok: true, plan: { ...saved.plan, destination: '请重新确认目标', stale: true } } : unavailablePlan(invalid)
        }
        if (action === 'reinit') {
          if (fresh.plan.init.policy === 'off') return unavailablePlan('请先启用初始化。')
          saved.request = randomUUID()
          await save(path, saved)
        }
        return { ok: true, plan: { ...fresh.plan, force: Boolean(saved.request) } }
      }
      if (!['preview', 'confirm'].includes(action)) return unavailablePlan('未知的项目操作。')
      const { plan, binding, inputs } = await preview(workspace, context, args)
      if (action === 'confirm') {
        if (args.revision !== plan.revision) return unavailablePlan(invalid)
        const { destination, ...stored } = plan
        await save(path, { plan: stored, binding, inputs })
      }
      return { ok: true, plan }
    }).catch(error => ({ ...unavailablePlan(error.message), ...(error.code === 'project-corrupt' ? { reason: error.code } : {}) }))
  }
  async function prepare(workspace, context) {
    const saved = await read(file(workspace, context.config.configId))
    if (!saved) return null
    if (saved.binding !== identity(workspace, context).binding) refuse(invalid)
    const { plan, snapshot, directories, cacheKey } = await preview(workspace, context, saved.inputs)
    if (plan.revision !== saved.plan.revision) refuse(invalid)
    const dependencyKey = context.target.type === 'ssh' ? sshDependencyKey(plan, snapshot) : undefined
    return { plan: { ...plan, cacheKey, dependencyKey, force: Boolean(saved.request) }, request: saved.request, snapshot, directories }
  }
  async function current(workspace, context, prepared) {
    const saved = await read(file(workspace, context.config.configId))
    if (!saved || !prepared) return !saved && !prepared
    if (saved.binding !== identity(workspace, context).binding || saved.plan.revision !== prepared.plan.revision) return false
    if (prepared.plan.strategy === 'shared') return (await preview(workspace, context, saved.inputs)).plan.revision === saved.plan.revision
    return !invalidRemoteBuild(context, prepared.plan.strategy)
  }
  // 只在串行出队时分配强制请求，不让多个引用或排队快照反复执行同一个请求。
  async function forLaunch(workspace, configId, prepared, assigned) {
    if (!prepared?.request) return prepared?.plan
    const { request, plan } = prepared
    const path = file(workspace, configId)
    const force = !assigned.has(request) && await serial(path, async () => (await read(path))?.request === request)
    if (force) assigned.add(request)
    // 普通策略仍需保留：例如 SSH 的新副本要从缓存还原依赖。
    return { ...plan, force }
  }
  function consume(workspace, configId, request) {
    const path = file(workspace, configId)
    return serial(path, async () => {
      const saved = await read(path)
      if (saved?.request && saved.request === request) { delete saved.request; await save(path, saved) }
    })
  }
  return { edit, prepare, current, forLaunch, consume, remove: (workspace, id) => serial(file(workspace, id), () => rm(file(workspace, id), { force: true })) }
}
