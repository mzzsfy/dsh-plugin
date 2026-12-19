import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, posix, resolve } from 'node:path'
import { projectPaths, projectSnapshot } from './project-snapshot.mjs'
import { CONTAINER_LOG_ROOT, resolveTarget } from './targets.mjs'
import { executionPaths } from './remote-project.mjs'
import { WORKSPACE_FOLDER_BASENAME } from './vars.mjs'

const hash = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex')
const failed = detail => ({ ok: false, code: 'target/unavailable', reason: 'project-unavailable', detail })
const invalid = '本地文件清单或目的连接已变化，请重新检查并确认，或关闭上传。'
const remote = target => ['ssh', 'docker-remote'].includes(target?.type)
const inside = (root, dir) => dir === root || dir.startsWith(`${root}/`)

function destinationOf(target) {
  const server = target?.server
  if (!remote(target) || !server) return null
  // 别名可能在已确认范围之外改指另一台已知主机，不能据其名称复用上传授权。
  if (!server.auth) return null
  const endpoint = `${server.username}@${server.sshHost}:${server.port}`
  if (target.type === 'ssh') return `${endpoint} 的独立临时目录`
  const dir = target.cwd
  if (!dir?.startsWith('/') || dir === '/' || posix.resolve(dir) !== dir || /[\x00-\x1f\x7f,:"\\$]/.test(dir) || target.volumes?.length ||
      inside(dir, CONTAINER_LOG_ROOT) || inside(CONTAINER_LOG_ROOT, dir)) return null
  return `${endpoint} 的独立临时目录 → ${target.image} 内的 ${dir}`
}

// 文件范围属于宿主授权，不读取任务、补充账本或仓库提供的上传选项。
export function createProjectMappings(dataDir) {
  const folder = join(dataDir, 'project-mappings')
  const keyOf = (workspace, target) => hash([resolve(workspace), target.targetId])
  const pathOf = (workspace, target) => join(folder, `${keyOf(workspace, target)}.json`)
  const revisionOf = (workspace, target, paths) => {
    const { name, ...connection } = target.server
    return hash([keyOf(workspace, target), target.type, connection, target.cwd, target.image, paths])
  }

  async function read(workspace, target) {
    if (!remote(target)) return null
    try {
      const item = JSON.parse(await readFile(pathOf(workspace, target), 'utf8'))
      const paths = projectPaths(item.paths)
      if (destinationOf(target) && item.revision === revisionOf(workspace, target, paths)) return { paths, revision: item.revision }
    } catch (error) {
      if (error.code === 'ENOENT') return null
    }
    return { invalid: true }
  }

  async function edit(settings, { workspace, targetId, action, paths, revision }) {
    const resolved = resolveTarget(settings, targetId)
    const target = resolved.target
    if (!workspace || !resolved.ok || !remote(target)) return failed('请先选择可用的远程环境。')
    const file = pathOf(workspace, target)
    if (action === 'disable') {
      try { await rm(file, { force: true }); return { ok: true } }
      catch { return failed('未能关闭本地上传，请检查宿主数据目录权限。') }
    }
    if (action !== 'preview' && action !== 'confirm') return failed('请选择检查或确认文件清单。')
    const destination = destinationOf(target)
    if (!destination) return failed(!target.server?.auth ? '上传需要明确的主机、用户和端口，请使用密码、私钥或 SSH 代理连接。' : '容器项目目录必须是独立绝对路径，不能与日志或自定义卷冲突。')
    let snapshot
    try { snapshot = await projectSnapshot(workspace, paths) }
    catch (error) { return failed(error.message) }
    const approved = snapshot.files.map(file => file.path)
    const current = revisionOf(workspace, target, approved)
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

  async function plan(workspace, target, { config, steps }) {
    const stages = [{ target, cwd: config.options?.cwd }, ...steps]
    const targets = new Map(stages.filter(step => remote(step.target)).map(({ target }) => [target.targetId, target]))
    for (const item of targets.values()) {
      const mapping = await read(workspace, item)
      if (!mapping) continue
      if (mapping.invalid) return failed(invalid)
      if (stages.some(stage => stage.target.targetId !== item.targetId)) return failed('本地文件交付要求启动前步骤和主命令使用同一运行环境。')
      const directories = new Set()
      // 主机副本名与已有项目不同，不能按旧目录（可能是 /）展开或折叠路径。
      const base = item.type === 'ssh' ? { ...item, cwd: '/tmp/project/files' } : item
      for (const { cwd } of stages) {
        const actual = executionPaths(base, '', cwd)
        if (!actual || cwd?.startsWith('/') || (item.type === 'ssh' && cwd?.includes(WORKSPACE_FOLDER_BASENAME))) return failed('上传时请使用项目内相对工作目录或 ${workspaceFolder}。')
        const relative = posix.relative(actual.workspace, actual.cwd)
        if (relative === '..' || relative.startsWith('../')) return failed('工作目录不能超出项目副本。')
        if (relative && !mapping.paths.some(path => path.startsWith(`${relative}/`))) return failed('工作子目录不在已确认的文件清单内，请检查主命令和启动前步骤。')
        if (relative) directories.add(relative)
      }
      return { ok: true, mapping, directories: [...directories] }
    }
    return { ok: true, mapping: null }
  }

  return { read, edit, plan }
}
