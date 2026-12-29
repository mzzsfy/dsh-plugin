import { lstatSync, realpathSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const FIRST_LAB_PORT = 9296
const LAST_LAB_PORT = 9310
const REQUIRED_DIRS = ['DSH_HOME', 'DSH_CRON_BOARD_DATA_DIR', 'DSH_HISTORY_CACHE_DIR', 'DSH_USAGE_PANEL_DATA_DIR']

// 副本固定到自身工位；源码只认仓库的隔离根，不由环境变量指定信任锚点。
function labLocation() {
  for (let dir = import.meta.dirname; dir !== dirname(dir); dir = dirname(dir)) {
    if (basename(dirname(dir)) === '.compat') return { compat: dirname(dir), station: dir }
  }
  if (import.meta.dirname.endsWith(sep + join('isolated', 'dsh-web-auth', 'src'))) {
    return { compat: resolve(import.meta.dirname, '../../..', '.compat') }
  }
  throw new Error('Web 认证实验包不在隔离位置')
}

function checkDirectory(path, optional = false) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info && optional) return
  if (!info?.isDirectory() || relative(path, realpathSync.native(path)) !== '') {
    throw new Error('Web 认证实验要求真实目录，禁止重定向')
  }
}

function contains(parent, path) {
  const child = relative(parent, path)
  return !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep)
}

export function isolationDirectory(env, webServer) {
  const { host, port } = webServer ?? {}
  if (env?.DSH_WEB_AUTH_LAB !== '1') throw new Error('未显式开启 Web 认证实验')
  if (!Number.isInteger(port) || port < FIRST_LAB_PORT || port > LAST_LAB_PORT
    || !(host === '::1' || (isIPv4(host) && host.startsWith('127.')))) {
    throw new Error('Web 认证实验仅限隔离端口和回环监听')
  }
  const { compat, station } = labLocation()
  const dirs = []
  let root = station
  checkDirectory(compat)
  for (const key of REQUIRED_DIRS) {
    const path = env[key]
    if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path || !contains(compat, path)) {
      throw new Error(`${key} 必须为隔离工位内的绝对路径`)
    }
    const parts = relative(compat, path).split(sep)
    if (parts.length < 2 || parts.some(part => /:|[. ]$/.test(part))) {
      throw new Error(`${key} 未指向工位内的独立目录`)
    }
    root ??= join(compat, parts[0])
    if (!contains(root, path) || dirs.some(dir => contains(dir, path) || contains(path, dir))) {
      throw new Error(`${key} 跨工位或与其他目录重叠`)
    }
    // 逐层检查，遇到链接即停，不读取重定向后的目录。
    let current = compat
    for (const part of parts) {
      current = join(current, part)
      checkDirectory(current)
    }
    dirs.push(path)
  }
  const directory = join(dirs[0], 'web-auth-lab')
  checkDirectory(directory, true)
  return directory
}
