import { posix, win32 } from 'node:path'
import { expandVars, WORKSPACE_FOLDER } from './vars.mjs'

// 远端工作区指最终执行进程所见的项目目录，不是 SSH 登录目录或宿主的卷源。
export function executionPaths(target, workspace, cwd) {
  if (target.type !== 'ssh' && target.type !== 'docker-remote') return { workspace, cwd: cwd || workspace }
  if (typeof target.cwd !== 'string' || !target.cwd.startsWith('/') || /[\0\r\n\\]/.test(target.cwd)) return null
  if (cwd != null && typeof cwd !== 'string') return null
  const root = posix.normalize(target.cwd)
  const path = expandVars(cwd || '.', { workspace: root })
  if (typeof path !== 'string' || /[\0\r\n\\]/.test(path) || (!posix.isAbsolute(path) && win32.isAbsolute(path))) return null
  const resolved = posix.resolve(root, path)
  if (!posix.isAbsolute(path) || cwd?.startsWith(WORKSPACE_FOLDER)) {
    const relative = posix.relative(root, resolved)
    if (relative === '..' || relative.startsWith('../')) return null
  }
  return { workspace: root, cwd: resolved }
}
