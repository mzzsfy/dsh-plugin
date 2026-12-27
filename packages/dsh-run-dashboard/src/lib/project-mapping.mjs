import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, posix, resolve } from 'node:path'
import { projectPaths, projectSnapshot } from './project-snapshot.mjs'
import { CONTAINER_LOG_ROOT, resolveTarget } from './targets.mjs'
import { executionPaths, invalidProjectRelativeCwd, projectRootOf } from './remote-project.mjs'

const hash = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex')
const failed = detail => ({ ok: false, code: 'target/unavailable', reason: 'project-unavailable', detail })
const invalid = '本地文件清单或目的连接已变化，请重新检查并确认，或关闭上传。'
const remote = target => ['ssh', 'docker-remote'].includes(target?.type)
const inside = (root, dir) => dir === root || dir.startsWith(`${root}/`)

function uploadDirectories(target, paths, cwd, stepCwds, rootOverride) {
  if (!Array.isArray(stepCwds)) return failed('请检查启动前步骤的工作目录。')
  const root = rootOverride ?? projectRootOf(target, cwd)
  const directories = new Set()
  for (const dir of [cwd, ...stepCwds]) {
    if (target.type === 'ssh' && invalidProjectRelativeCwd(dir)) {
      return failed('SSH 上传使用独立项目副本，主命令和启动前步骤请使用项目内相对工作目录或 ${workspaceFolder}。')
    }
    const actual = executionPaths(target, '', dir, root)
    if (!actual) return failed('工作目录不能超出项目副本。')
    const relative = posix.relative(root, actual.cwd)
    if (!relative) continue
    if (!paths.some(path => path.startsWith(`${relative}/`))) return failed('工作子目录不在已确认的文件清单内，请检查主命令和启动前步骤。')
    directories.add(relative)
  }
  return { ok: true, directories: [...directories] }
}

// 运行路径由启动时指定(配置的 options.cwd):目标不带目录。容器项目目录不能与日志区或自定义卷冲突
// (那会是挂载源,不是工作目录)。
export function destinationOf(target, cwd) {
  const server = target?.server
  if (!remote(target) || !server) return null
  // 别名可能在已确认范围之外改指另一台已知主机，不能据其名称复用上传授权。
  if (!server.auth) return null
  const endpoint = `${server.username}@${server.sshHost}:${server.port}`
  if (target.type === 'ssh') return `${endpoint} 的独立临时目录`
  // 容器项目目录必须是独立绝对路径:相对路径没有确定的挂载目标
  if (typeof cwd !== 'string' || posix.isAbsolute(cwd) === false) return null
  if (posix.resolve(cwd) !== cwd) return null
  const dir = executionPaths(target, '', cwd, projectRootOf(target, cwd))?.cwd
  if (!dir?.startsWith('/') || dir === '/' || posix.resolve(dir) !== dir || /[\x00-\x1f\x7f,:"\\$]/.test(dir) || target.volumes?.length ||
      inside(dir, CONTAINER_LOG_ROOT) || inside(CONTAINER_LOG_ROOT, dir)) return null
  return `${endpoint} 的独立临时目录 → ${target.image} 内的 ${dir}`
}

// 文件范围属于宿主授权，不读取任务、补充账本或仓库提供的上传选项。
export function createProjectMappings(dataDir) {
  const folder = join(dataDir, 'project-mappings')
  const keyOf = (workspace, target) => hash([resolve(workspace), target.targetId])
  const pathOf = (workspace, target) => join(folder, `${keyOf(workspace, target)}.json`)
  const revisionOf = (workspace, target, cwd, paths) => {
    const { name, ...connection } = target.server
    return hash([keyOf(workspace, target), target.type, connection, cwd ?? '', target.image, paths])
  }

  // 读取时给了 cwd 就核对这次启动的路径是否仍匹配已确认的清单;编辑器按目标列清单时不带 cwd,只看是否已确认。
  async function read(workspace, target, cwd) {
    if (!remote(target)) return null
    try {
      const item = JSON.parse(await readFile(pathOf(workspace, target), 'utf8'))
      const paths = projectPaths(item.paths)
      if (cwd === undefined) return { paths, revision: item.revision }
      if (destinationOf(target, cwd) && item.revision === revisionOf(workspace, target, cwd, paths)) return { paths, revision: item.revision }
    } catch (error) {
      if (error.code === 'ENOENT') return null
    }
    return { invalid: true }
  }

  async function edit(settings, { workspace, targetId, action, paths, revision, cwd = '', stepCwds = [] }) {
    const resolved = resolveTarget(settings, targetId)
    const target = resolved.target
    if (!workspace || !resolved.ok || !remote(target)) return failed('请先选择可用的远程环境。')
    const file = pathOf(workspace, target)
    if (action === 'disable') {
      try { await rm(file, { force: true }); return { ok: true } }
      catch { return failed('未能关闭本地上传，请检查宿主数据目录权限。') }
    }
    if (action !== 'preview' && action !== 'confirm') return failed('请选择检查或确认文件清单。')
    const destination = destinationOf(target, cwd)
    if (!destination) return failed(!target.server?.auth ? '上传需要明确的主机、用户和端口，请使用密码、私钥或 SSH 代理连接。' : '容器项目目录必须是独立绝对路径，不能与日志或自定义卷冲突。')
    let snapshot
    try { snapshot = await projectSnapshot(workspace, paths) }
    catch (error) { return failed(error.message) }
    const approved = snapshot.files.map(file => file.path)
    const checked = uploadDirectories(target, approved, cwd, stepCwds)
    if (!checked.ok) return checked
    const current = revisionOf(workspace, target, cwd, approved)
    if (action === 'preview') return { ok: true, paths: approved, bytes: snapshot.bytes, destination, revision: current }
    if (revision !== current) return failed(invalid)
    const temp = `${file}.${randomUUID()}.tmp`
    try {
      await mkdir(folder, { recursive: true, mode: 0o700 })
      await writeFile(temp, JSON.stringify({ paths: approved, revision }), { flag: 'wx', mode: 0o600 })
      await rename(temp, file)
      return { ok: true }
    } catch {
      await rm(temp, { force: true }).catch(() => {})
      return failed('无法保存本地文件清单，请检查宿主数据目录权限。')
    }
  }

  // 启动前的项目清单核对:`launchCwd` 是主命令的启动路径,`root` 是项目根(ssh 交付副本或启动路径自身)。
  async function plan(workspace, target, { config, steps }, rootOverride) {
    const stages = [{ target, cwd: config.options?.cwd }, ...steps]
    const launchCwd = config.options?.cwd ?? ''
    const targets = new Map(stages.filter(step => remote(step.target)).map(({ target }) => [target.targetId, target]))
    for (const item of targets.values()) {
      const mapping = await read(workspace, item, launchCwd)
      if (!mapping) continue
      if (mapping.invalid) return failed(invalid)
      if (stages.some(stage => stage.target.targetId !== item.targetId)) return failed('本地文件交付要求启动前步骤和主命令使用同一运行环境。')
      const checked = uploadDirectories(item, mapping.paths, launchCwd, steps.map(step => step.cwd), rootOverride)
      return checked.ok ? { ...checked, mapping } : checked
    }
    return { ok: true, mapping: null }
  }

  return { read, edit, plan }
}
