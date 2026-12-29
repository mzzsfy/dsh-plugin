// 工作区身份解析:把宿主请求里的会话换成工作区路径。
// 工作区身份只接受宿主给出的记录,不猜测路径、不把 fallback cwd 当会话工作区。

import { posix, win32 } from 'node:path'

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)
// 空白路径不可用，但合法目录名末尾的空格属于路径本身。
const pathOf = (value) => textOf(value) === null ? null : value
const AMBIGUOUS = Symbol('ambiguous-workspace')

// 直接提供工作目录的实体同时通过 status 报告目录状态。
// status 给 ok / missing-dir;没有这个方法或抛错时按「未知」处理,不据此判不可访问
function statusOf(record) {
  if (typeof record?.status !== 'function') return 'unknown'
  try {
    const value = record.status()
    return typeof value === 'string' ? value : 'unknown'
  } catch {
    return 'unknown'
  }
}

/**
 * 工作区解析:把 sessionId / workspaceId / cwd 换成工作区路径。
 * 宿主没有注册表时回落到 fallbackDir,但只在调用方显式要求时(构造参数 allowFallback)——
 * 把装配期的工作目录当成「当前会话的工作区」会让没有工作区的会话看起来像有工作区。
 */
export function createWorkspaceResolver({ ctx, fallbackDir, allowFallback = true, platform = process.platform } = {}) {
  const notes = []
  const paths = platform === 'win32' ? win32 : posix
  const registryOf = () => typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : undefined

  function mainDirectory(record) {
    if (record?.defaultEnvironmentId === undefined) return pathOf(record?.path)
    try {
      return pathOf(registryOf().environments.mainDirectory(record.defaultEnvironmentId))
    } catch { return null }
  }

  async function usable(record, path) {
    if (record.defaultEnvironmentId === undefined) return statusOf(record) !== 'missing-dir'
    try {
      const missing = await registryOf().environments.unavailable([{ kind: 'dir', path }])
      return missing.length === 0 && mainDirectory(record) === path
    } catch { return false }
  }

  function directoryKey(path) {
    if (typeof path !== 'string' || !paths.isAbsolute(path)) return null
    const normalized = paths === win32 ? path.replaceAll('\\', '/') : path
    return normalized.replace(/\/+$/, '')
  }

  async function registryRecords() {
    const registry = registryOf()
    if (typeof registry?.list !== 'function') return null
    try {
      const records = await registry.list()
      return Array.isArray(records) ? records : null
    } catch {
      return null
    }
  }

  async function findById(workspaceId) {
    const registry = registryOf()
    if (typeof registry?.get === 'function') {
      try {
        const record = await registry.get(workspaceId)
        if (record !== undefined && record !== null) return record
      } catch {
        // 落到 list 兜底
      }
    }
    const records = await registryRecords()
    if (records === null) return null
    return records.find((record) => textOf(record?.workspaceId ?? record?.id) === workspaceId) ?? null
  }

  async function findByIdentity({ sessionId, cwd }) {
    const records = await registryRecords()
    if (records === null) return null
    if (sessionId !== null) {
      const bySession = records.find((record) => {
        const ids = Array.isArray(record?.sessionIds) ? record.sessionIds.map(String) : []
        return ids.includes(sessionId)
      })
      if (bySession !== undefined) return bySession
    }
    const key = directoryKey(cwd)
    if (key === null) return null
    if (paths === posix) return records.find((record) => directoryKey(mainDirectory(record)) === key) ?? null

    // Windows 也能有区分大小写的目录。先按原拼写消歧，只有唯一候选才允许折叠匹配。
    const folded = key.toLowerCase()
    const matches = records.filter((record) => directoryKey(mainDirectory(record))?.toLowerCase() === folded)
    if (matches.length <= 1) return matches[0] ?? null
    const exact = matches.filter((record) => directoryKey(mainDirectory(record)) === key)
    return exact.length === 1 ? exact[0] : AMBIGUOUS
  }

  return {
    notes: () => [...notes],

    // 由请求身份解析出工作区路径;失败给 r24 L776 封闭清单里的 reason。
    // 「目录不可访问」只按宿主注册表的实体状态判,拿不到路径时不自己去 probe 一个新路径:
    // 猜出来一个目录等于替用户决定了「他的工作区是哪儿」
    async resolve({ sessionId = null, workspaceId = null, cwd = null }) {
      const record = workspaceId !== null ? await findById(workspaceId) : await findByIdentity({ sessionId, cwd })
      if (record === AMBIGUOUS) return { ok: false, reason: 'workspace/unavailable', detail: 'no-workspace' }
      if (record !== null) {
        const path = mainDirectory(record)
        if (path !== null && await usable(record, path)) {
          return { ok: true, workspace: path, workspaceId: textOf(record?.workspaceId ?? record?.id), source: 'registry' }
        }
        // 宿主登记过这个工作区(实体存在),只是目录此刻不可访问或没有可用路径。
        // 这是「目录不可访问」而不是「没有工作区」:用户确实选了一个,只是它现在用不了
        return { ok: false, reason: 'workspace/unavailable', detail: 'directory-unreadable', workspaceId: textOf(record?.workspaceId ?? record?.id) }
      }
      // 宿主没有注册表(或没有这个工作区):只有显式允许时才回落到装配期目录
      const fallback = allowFallback ? pathOf(fallbackDir) : null
      if (fallback !== null) {
        return { ok: true, workspace: fallback, workspaceId: null, source: 'fallback' }
      }
      return { ok: false, reason: 'workspace/unavailable', detail: 'no-workspace' }
    },

    // 宿主当前注册的全部工作区(不含回退目录):给「哪些工作区存在」这类只读判断用
    async list() {
      const records = await registryRecords()
      if (records === null) return []
      return records
        .map((record) => ({
          workspaceId: textOf(record?.workspaceId ?? record?.id),
          path: mainDirectory(record),
          sessionIds: Array.isArray(record?.sessionIds) ? record.sessionIds.map(String) : [],
        }))
        .filter((record) => record.path !== null)
    },
  }
}

export { isPlainObject }
