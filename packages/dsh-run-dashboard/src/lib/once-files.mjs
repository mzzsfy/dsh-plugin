import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open as createFile, readdir, rename, rmdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'

import { createLogWriter } from './log-writer.mjs'
import { identityOf } from './log-windows.mjs'

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const EXT = '.log'

// 不保存任务清单。只凭文件名与文件自身的创建身份核对，重启也不能删掉同名替换物。
const logName = (id, stat) => `${id}.${stat.dev}.${stat.ino}.${stat.birthtimeNs}${EXT}`

// PID 复用、权限不足都不能证明原宿主已死，宁可留给下一次启动。
function abandoned(name) {
  const match = /^once-([1-9]\d*)-(.+)$/.exec(name)
  if (!match || !UUID.test(match[2])) return false
  const pid = Number(match[1])
  if (pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error.code === 'ESRCH'
  }
}

function sameFile(current, original) {
  return current.dev === original.dev && current.ino === original.ino && current.birthtimeNs === original.birthtimeNs
}

async function checkDirectory(path, original) {
  const current = await lstat(path, { bigint: true })
  if (!current.isDirectory() || (original && !sameFile(current, original))) {
    throw new Error('临时日志目录无效或已被替换')
  }
  return current
}

async function dropEmpty(path, original) {
  try {
    await checkDirectory(path, original)
    await rmdir(path)
  } catch (error) {
    if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error
  }
}

export function createOnceFiles({ dataDir, logger = console }) {
  const dir = join(dataDir, `once-${process.pid}-${randomUUID()}`)
  const owned = new Map()
  const pending = new Set()
  let initialized, directory, closing

  function warn(error) {
    if (error.code !== 'ENOENT') logger?.warn?.(`[run-dashboard] 清理临时日志失败: ${error.message}`)
  }

  async function sweep(path) {
    const original = await checkDirectory(path)
    for (const item of await readdir(path, { withFileTypes: true })) {
      const [id] = item.name.split('.')
      if (!item.isFile() || !UUID.test(id)) continue
      const isPending = item.name === `${id}.pending`
      if (!isPending && !item.name.endsWith(EXT)) continue
      await checkDirectory(path, original)
      const file = join(path, item.name)
      const current = await lstat(file, { bigint: true }).catch(warn)
      if (current?.isFile() && (isPending || item.name === logName(id, current))) await unlink(file).catch(warn)
    }
    await dropEmpty(path, original)
  }

  async function cleanAbandoned() {
    await checkDirectory(dataDir)
    for (const item of await readdir(dataDir, { withFileTypes: true })) {
      if (item.isDirectory() && abandoned(item.name)) await sweep(join(dataDir, item.name)).catch(warn)
    }
  }

  function init() {
    return initialized ??= closing ?? cleanAbandoned().catch(warn)
  }

  async function makeDirectory() {
    try {
      await mkdir(dataDir, { recursive: true })
      await checkDirectory(dataDir)
      await mkdir(dir, { mode: 0o700 })
      return await checkDirectory(dir)
    } catch (error) {
      directory = undefined
      throw error
    }
  }

  async function create(id, onTruncate) {
    await init()
    const parent = await (directory ??= makeDirectory())
    await checkDirectory(dir, parent)
    const staging = join(dir, `${id}.pending`)
    const handle = await createFile(staging, 'wx', 0o600)
    let original, file
    try {
      original = await handle.stat({ bigint: true }).finally(() => handle.close())
      file = join(dir, logName(id, original))
      await rename(staging, file)
    } catch (error) {
      const current = await lstat(staging, { bigint: true }).catch(warn)
      if (current?.isFile() && current.size === 0n && (!original || sameFile(current, original))) {
        await unlink(staging).catch(warn)
      }
      throw error
    }
    const writer = createLogWriter({ file, onTruncate })
    let removing

    // 临时日志不轮转。只读创建时的文件，不接受路径被替换后指向的新内容。
    async function openReader() {
      let handle
      try {
        await checkDirectory(dir, parent)
        const current = await lstat(file, { bigint: true })
        if (!current.isFile() || !sameFile(current, original)) throw new Error('临时日志已被替换')
        handle = await createFile(file, 'r')
        if (!sameFile(await handle.stat({ bigint: true }), original)) throw new Error('临时日志已被替换')
        return { ok: true, handle }
      } catch (error) {
        await handle?.close().catch(() => {})
        return { ok: false, detail: ['EPERM', 'EACCES'].includes(error.code) ? 'permission-denied' : 'file-missing' }
      }
    }

    async function clear() {
      await writer.close()
      try {
        await checkDirectory(dir, parent)
        const current = await lstat(file, { bigint: true })
        if (!current.isFile() || !sameFile(current, original)) {
          throw new Error('临时日志已被替换，拒绝删除')
        }
        await unlink(file)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      owned.delete(id)
    }

    function remove() {
      return removing ??= clear().catch(error => {
        removing = undefined
        throw error
      })
    }

    owned.set(id, remove)
    try {
      await writer.openAtEnd()
      return { file, writer, remove, openReader, identity: identityOf(original) }
    } catch (error) {
      await remove().catch(warn)
      throw error
    }
  }

  async function open(id, onTruncate) {
    if (closing) throw new Error('临时日志已关闭')
    if (typeof id !== 'string' || !UUID.test(id)) throw new TypeError('临时日志 id 必须是 UUID')
    if (owned.has(id)) throw new Error('重复的临时日志 id')
    owned.set(id, null)
    const task = create(id, onTruncate)
    pending.add(task)
    try {
      const log = await task
      if (closing) throw new Error('临时日志已关闭')
      return log
    } finally {
      pending.delete(task)
      if (owned.get(id) === null) owned.delete(id)
    }
  }

  async function shutdown() {
    await initialized
    await Promise.allSettled(pending)
    await Promise.all([...owned.values()].map(remove => remove().catch(warn)))
    if (directory) await dropEmpty(dir, await directory).catch(warn)
  }

  return { init, open, close: () => closing ??= shutdown() }
}
