import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { recordFromDisk, recordToDisk } from './record.mjs'
import { isConfirmedTerminal } from './state.mjs'

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const MAX_INDEX_BYTES = 1024 * 1024
const READ = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
const key = ({ workspace, configId }) => JSON.stringify([workspace, configId])
const indexName = row => `${createHash('sha256').update(key(row)).digest('hex')}.json`
const identity = info => `${info.dev}.${info.ino}.${info.birthtimeNs}`
const pathKey = path => process.platform === 'win32' ? path.toLowerCase() : path
const invalid = () => { throw new Error('上一轮记录或日志无效，文件可能已被替换') }

async function inspect(path, directory = false) {
  const info = await lstat(path, { bigint: true })
  if (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n) invalid()
  if (pathKey(await realpath(path)) !== pathKey(resolve(path))) invalid()
  return info
}

async function reader(path, expected) {
  const before = await inspect(path)
  if (expected !== undefined && identity(before) !== expected) invalid()
  const handle = await open(path, READ)
  try {
    if (identity(await handle.stat({ bigint: true })) !== identity(before)) invalid()
    return handle
  } catch (error) {
    await handle.close()
    throw error
  }
}

// 固定读取开始时的长度；源可能仍在追加，既不追尾也不整份读入内存。
async function copyLog(source, target, logEndByte) {
  const input = await reader(source).catch(error => { if (error.code !== 'ENOENT') throw error })
  if (!input) return null
  try {
    const size = Math.min((await input.stat()).size, logEndByte ?? Infinity)
    const output = await open(target, 'wx', 0o600)
    try {
      if (size) {
        const chunks = input.createReadStream({ autoClose: false, end: size - 1 })
        for await (const chunk of chunks) await output.writeFile(chunk)
      }
      const info = await output.stat({ bigint: true })
      if (info.size !== BigInt(size)) invalid()
      return identity(info)
    } finally { await output.close() }
  } finally { await input.close() }
}

export function createPreviousRuns(dataDir) {
  const root = resolve(dataDir, 'previous-runs')
  const byId = new Map()
  const slots = new Map()
  const pending = new Map()
  let directory, initialized, writes = Promise.resolve()

  async function checkRoot() {
    if (identity(await inspect(root, true)) !== directory) invalid()
  }

  function restore(raw, indexId) {
    const parsed = recordFromDisk(raw)
    if (!parsed.ok || !isConfirmedTerminal(parsed.record.state) || !UUID.test(raw.runId) ||
        typeof raw.originalRunId !== 'string' || !raw.originalRunId || raw.originalRunId === raw.runId ||
        (parsed.record.cleared && !validLog(raw))) invalid()
    const row = { ...recordToDisk(parsed.record), archived: true, originalRunId: raw.originalRunId,
      logPath: join(root, `${raw.runId}.log`) }
    async function openReader() {
      try {
        if (!row.cleared || byId.get(row.runId) !== row) invalid()
        await checkRoot()
        return { ok: true, handle: await reader(row.logPath, raw.fileId) }
      } catch (error) {
        return { ok: false, detail: ['EPERM', 'EACCES'].includes(error.code) ? 'permission-denied' : 'file-missing' }
      }
    }
    Object.defineProperties(row, { openReader: { value: openReader }, fileId: { value: raw.fileId }, indexId: { value: indexId } })
    return Object.freeze(row)
  }

  function validLog(item) {
    return typeof item?.runId === 'string' && UUID.test(item.runId) && typeof item.fileId === 'string' && !!item.fileId
  }

  async function removeLog({ runId, fileId }) {
    await checkRoot()
    const path = join(root, `${runId}.log`)
    try {
      if (identity(await inspect(path)) !== fileId) invalid()
      await unlink(path)
    } catch (error) { if (error.code !== 'ENOENT') throw error }
  }

  // 新索引提交即生效。淘汰只清理旧文件，失败留到下一次写入或冷启动复核。
  async function retire(row, items) {
    const retry = []
    for (const item of items) {
      if (!validLog(item) || byId.has(item.runId)) continue
      try { await removeLog(item) } catch { retry.push({ runId: item.runId, fileId: item.fileId }) }
    }
    if (retry.length) pending.set(row.runId, retry)
  }

  async function load() {
    await mkdir(dataDir, { recursive: true })
    await inspect(dataDir, true)
    await mkdir(root, { recursive: true, mode: 0o700 })
    directory = identity(await inspect(root, true))
    const entries = []
    for (const name of await readdir(root)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
      const file = await reader(join(root, name))
      try {
        const stat = await file.stat({ bigint: true })
        if (stat.size > MAX_INDEX_BYTES) invalid()
        const raw = JSON.parse(await file.readFile('utf8'))
        const row = restore(raw, identity(stat))
        if (name !== indexName(row) || !Array.isArray(raw.pending)) invalid()
        entries.push({ row, items: raw.pending })
      } finally { await file.close() }
    }
    if (new Set(entries.map(({ row }) => row.runId)).size !== entries.length) invalid()
    for (const { row } of entries) {
      slots.set(key(row), row)
      byId.set(row.runId, row)
    }
    for (const { row, items } of entries) await retire(row, items)
    return { ok: true }
  }

  const init = () => initialized ??= load().catch(() => {
    initialized = undefined
    return { ok: false, reason: 'previous-runs-unavailable' }
  })
  function serialize(action) {
    const result = writes.then(init).then(status => {
      if (!status.ok) invalid()
      return checkRoot()
    }).then(action)
    writes = result.catch(() => {})
    return result
  }

  function archive(record, sourceLogPath, canCommit = () => true) {
    return serialize(async () => {
      const parsed = recordFromDisk(record)
      if (!parsed.ok || !isConfirmedTerminal(parsed.record.state) || record.archived) invalid()
      const old = slots.get(key(record))
      const runId = randomUUID()
      const logPath = join(root, `${runId}.log`)
      const staging = join(root, `${runId}.tmp`)
      const retired = [...(pending.get(old?.runId) ?? [])]
      if (old?.cleared) retired.push({ runId: old.runId, fileId: old.fileId })
      let row
      try {
        const fileId = parsed.record.cleared && parsed.record.startedAt ? await copyLog(sourceLogPath, logPath, record.logEndByte) : null
        const raw = { ...recordToDisk(parsed.record), runId, originalRunId: record.runId, cleared: !!fileId, fileId, pending: retired }
        const text = JSON.stringify(raw)
        if (Buffer.byteLength(text) > MAX_INDEX_BYTES) invalid()
        const file = await open(staging, 'wx', 0o600)
        try {
          await file.writeFile(text)
          row = restore(raw, identity(await file.stat({ bigint: true })))
        } finally { await file.close() }
        await checkRoot()
        const index = join(root, indexName(row))
        const current = await inspect(index).catch(error => { if (error.code !== 'ENOENT') throw error })
        if ((current && identity(current)) !== old?.indexId) invalid()
        // 复制可能较慢，只有最终准入仍有效才替换索引、淘汰上一轮。
        if (!canCommit()) {
          await unlink(staging)
          if (fileId) await unlink(logPath)
          return null
        }
        await rename(staging, index)
      } catch (error) {
        await checkRoot()
        await Promise.allSettled([unlink(staging), unlink(logPath)])
        throw error
      }
      slots.set(key(row), row)
      byId.set(runId, row)
      if (old) {
        byId.delete(old.runId)
        pending.delete(old.runId)
        await retire(row, retired)
      }
      return row
    })
  }

  function clear(id) {
    return serialize(async () => {
      const row = byId.get(id)
      if (!row) return false
      const index = join(root, indexName(row))
      if (identity(await inspect(index)) !== row.indexId) invalid()
      for (const item of pending.get(id) ?? []) await removeLog(item)
      if (row.cleared) await removeLog(row)
      if (identity(await inspect(index)) !== row.indexId) invalid()
      await unlink(index)
      pending.delete(id)
      byId.delete(id)
      slots.delete(key(row))
      return true
    })
  }

  return { init, archive, clear, flush: () => writes, byRunId: id => byId.get(id) ?? null, of: record => slots.get(key(record)) ?? null }
}
