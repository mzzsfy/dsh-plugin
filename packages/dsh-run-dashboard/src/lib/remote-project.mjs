import { posix, win32 } from 'node:path'
import { expandVars, WORKSPACE_FOLDER, WORKSPACE_FOLDER_BASENAME } from './vars.mjs'
import { CONTAINER_WORK_ROOT, isContainerTargetType } from './targets.mjs'

// 目标不带运行路径:承载类目标(非本机)的运行路径由启动时的运行命令指定(配置的 options.cwd)。
// 项目根:启动 cwd 给出时是它自身,否则取目标类型默认根(容器落统一挂载点,SSH 主机落根目录)。
const inTarget = (target) => target.type !== 'local'
const defaultRoot = (target) => isContainerTargetType(target.type) ? CONTAINER_WORK_ROOT : '/'
const validRemotePath = (value) => typeof value === 'string' && value.startsWith('/') && /[\0\r\n\\]/.test(value) === false
// Windows 的盘符/UNC 路径(posix 下不合法)不能当成远端绝对路径
const windowsOnlyPath = (value) => posix.isAbsolute(value) === false && win32.isAbsolute(value)
const badPath = (value) => /[\0\r\n\\]/.test(value) || windowsOnlyPath(value)
const insideOf = (root, path) => {
  const relative = posix.relative(root, path)
  return relative === '..' || relative.startsWith('../') ? null : relative
}

// SSH 副本或 WSL 共享根尚未确定，先检查相对路径，避免在 / 下归一化时吞掉越界的 ..。
export function invalidProjectRelativeCwd(cwd) {
  if (cwd == null || cwd === '' || cwd === WORKSPACE_FOLDER) return false
  if (typeof cwd !== 'string' || badPath(cwd) || posix.isAbsolute(cwd)) return true
  const relative = cwd.startsWith(`${WORKSPACE_FOLDER}/`) ? cwd.slice(WORKSPACE_FOLDER.length + 1) : cwd
  if (relative.includes(WORKSPACE_FOLDER) || relative.includes(WORKSPACE_FOLDER_BASENAME)) return true
  const path = posix.normalize(relative)
  return path === '..' || path.startsWith('../') || posix.isAbsolute(path)
}

// 解析一次启动的运行路径。`cwd` 是这次启动指定的工作目录,承载类目标下是目标内路径;
// `root` 是项目根(启动时的绝对路径或缺省根),`${workspaceFolder}` 就是它。相对路径相对 root,
// 任何路径都不能借 .. 逃出 root。本地目标忽略 root,返回宿主侧路径。
export function executionPaths(target, workspace, cwd, root) {
  if (inTarget(target) === false) return { workspace, cwd: cwd || workspace }
  if (cwd != null && typeof cwd !== 'string') return null
  if (root !== undefined && root !== null && validRemotePath(root) === false) return null
  const base = validRemotePath(root) ? posix.normalize(root) : posix.normalize(defaultRoot(target))
  const given = typeof cwd === 'string' ? cwd : ''
  if (badPath(given)) return null
  const expanded = given === '' ? '' : expandVars(given, { workspace: base })
  if (typeof expanded !== 'string' || badPath(expanded)) return null
  const normalized = expanded === '' ? '' : posix.normalize(expanded)
  const resolved = posix.isAbsolute(normalized) ? normalized : posix.resolve(base, normalized === '' ? '.' : normalized)
  if (insideOf(base, resolved) === null) return null
  return { workspace: base, cwd: resolved }
}

// 项目根:启动时的绝对路径(配置的 options.cwd)就是它;相对/空路径时回落目标默认根。
export function projectRootOf(target, cwd) {
  if (inTarget(target) === false) return null
  const given = typeof cwd === 'string' ? cwd : ''
  if (validRemotePath(given) && posix.isAbsolute(given)) return posix.normalize(given)
  return posix.normalize(defaultRoot(target))
}
