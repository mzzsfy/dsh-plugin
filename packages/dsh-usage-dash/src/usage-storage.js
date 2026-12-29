// 用量统计的本地存储:按天一个 JSON 文件,原子整份替换。
//
// 不走宿主存储域的原因:宿主的两种布局都满足不了这里的需求。single 布局每次写入
// 整份重发布(库 4MB 时一次 flush 要重写 4MB),per-record 布局一行一文件(生产库
// 三千多个文件、每天再涨十几个,簇浪费 9 倍)。本存储按天切分:一天一个文件,
// 当天只重写当天那个文件,历史日文件只读——写入量、文件数、冷启动三者同时可控。
//
// 文件布局($DSH_HOME/usage-dash/):
//   buckets/day-YYYY-MM-DD.json    日档行,按桶日期落文件,只写当天
//   buckets/hour-YYYY-MM-DD.json   小时档行,按保留期滚动清理
//   minute/day-YYYY-MM-DD.json     分钟档行,按保留期滚动清理
//   sessions/day-YYYY-MM-DD.json   会话索引
//   cursor.json                    回扫游标
//   backup.json                    重建回退快照
//
// 每个文件都是整份 JSON,写入走 tmp + fsync + rename,不会出现半写文件。
// 尚未落到分片文件的增量由写前日志(journal.js)承载:进程意外退出后重放补齐,
// 分片全部落盘成功后才轮转日志。

import { open, readFile, readdir, rename, rm, unlink, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

// 目录名与分隔约定:DSH_HOME 可重定向(多版本共存与隔离测试的约定),默认 ~/.dsh
export const USAGE_STORE_DIR_NAME = 'usage-dash'

/**
 * 存储根目录。
 * @param override - 测试注入用;生产取 DSH_HOME。
 * @returns 绝对路径。
 */
export function usageStoreRoot(override) {
  if (override) return override
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, USAGE_STORE_DIR_NAME)
}

/**
 * 原子整份替换一个 JSON 文件。
 * @param path - 目标文件绝对路径。
 * @param value - 要序列化的值。
 */
async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${randomUUID()}.tmp`
  let renamed = false
  try {
    const handle = await open(tmp, 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify(value), 'utf8')
      // fsync 是这里唯一的慢操作(实测约 50ms),与文件大小基本无关,
      // 所以「一天一个文件」相对「一行一个文件」不增加单次 flush 的等待
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(tmp, path)
    renamed = true
  } finally {
    // 写入或改名失败时临时文件会留下:同名 .tmp 在目录里越积越多,
    // 既占空间又让下次列目录变慢
    if (!renamed) await rm(tmp, { force: true })
  }
}

/**
 * 读一个 JSON 文件。
 * @param path - 文件绝对路径。
 * @param fallback - 文件不存在时的返回值。
 * @returns 解析结果或 fallback;内容损坏时同样回落,由调用方重建。
 */
async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (err) {
    // 只有「文件不存在」可以当作空库:那是全新安装、当天还没有数据的常态。
    // 内容损坏或读不动是数据风险,必须上抛让 store 降级,而不是静默当成空库——
    // 静默吞掉会让面板显示归零,用户以为数据丢了,实际是读失败
    if (err?.code === 'ENOENT') return fallback
    throw err
  }
}

/** 列出目录下的文件名;目录不存在时为空。 */
async function listFiles(dir) {
  try {
    return (await readdir(dir)).filter((name) => name.endsWith('.json'))
  } catch (err) {
    if (err?.code === 'ENOENT') return []
    throw err
  }
}

/**
 * 按天分文件的行表。
 *
 * 键是行逻辑键(如 `D|w|2026-12-11|p|m`),分片键由 `shardOf` 给出(如 `day-2026-12-11`)。
 * 内存里始终持有全量行——面板查询是按范围扫描,驻留内存比每次读盘简单得多,
 * 生产规模(数千行)也只有几 MB。
 */
export class DayShardedTable {
  /**
   * @param dir - 该表的分区目录。
   * @param shardOf - 从逻辑键推出分片名。
   * @param name - 表名,仅用于错误信息。
   */
  constructor(dir, shardOf, name, now = Date.now) {
    this.dir = dir
    this.name = name
    /** @type {() => number} 判定「今天」用的时钟,测试可注入 */
    this.now = now
    this.shardOf = (key) => shardOf(key, this.now())
    /** @type {Map<string, Map<string, unknown>>} 分片名 → 行 */
    this.shards = new Map()
    /** @type {Set<string>} 本次会话里被改动的分片 */
    this.dirty = new Set()
    /** @type {Map<string, number>} 分片写代次:flush 落盘期间的新写入不能被一并清脏 */
    this.versions = new Map()
    /** @type {Map<string, Set<string>>} 目标块 → 已并入、待块落盘成功后删除的源日分片 */
    this.pendingDayCleanup = new Map()
  }

  get size() {
    let total = 0
    for (const rows of this.shards.values()) total += rows.size
    return total
  }

  /** 全量载入:每个分片文件一次读。 */
  async load() {
    const entries = []
    for (const file of (await listFiles(this.dir)).sort()) {
      const shard = file.slice(0, -'.json'.length)
      const rows = await readJson(join(this.dir, file), {})
      entries.push({ shard, rows: Object.entries(rows) })
    }
    // 目标块先占位:合并已落盘但源日文件尚未删除时会同时存在两份,只认块里的行
    entries.sort((a, b) => Number(a.shard.startsWith(DAY_SHARD_PREFIX)) - Number(b.shard.startsWith(DAY_SHARD_PREFIX)))
    const owners = new Set()
    for (const { shard, rows } of entries) {
      const map = new Map()
      for (const [key, row] of rows) {
        if (owners.has(key)) continue
        owners.add(key)
        map.set(key, row)
      }
      if (map.size > 0) this.shards.set(shard, map)
      else if (shard.startsWith(DAY_SHARD_PREFIX)) {
        // 源日文件里的行都已由目标块承载,残留文件可安全回收
        await rm(join(this.dir, `${shard}.json`), { force: true }).catch(() => {})
      }
    }
    this.dirty.clear()
    return this
  }

  keys() {
    return this.entries().map(([key]) => key)
  }

  *entries() {
    for (const rows of this.shards.values()) yield* rows
  }

  get(key) {
    const shard = this.#shardHolding(key)
    return this.shards.get(shard)?.get(key)
  }

  /** 行所在分片:合并会把行搬进块,不能只按 shardOf 重算。 */
  #shardHolding(key) {
    const direct = this.shardOf(key)
    if (this.shards.get(direct)?.has(key)) return direct
    for (const [shard, rows] of this.shards) if (rows.has(key)) return shard
    return direct
  }

  /**
   * 读-改-写一行。缺键时报与宿主同形的错误:调用方按该形态识别「新行」,
   * 走 put 而不是 update。
   * @param key - 行逻辑键。
   * @param apply - 由当前行算出新行。
   */
  update(key, apply) {
    const failure = this.onWrite?.(key)
    if (failure) throw failure
    const current = this.get(key)
    if (current === undefined) {
      throw new Error(`no record '${key}' to update`)
    }
    this.put(key, apply(current))
  }

  /** 写入一行:只标记所属分片为脏,真正落盘在 flush。 */
  put(key, value) {
    const failure = this.onWrite?.(key)
    if (failure) throw failure
    this.puts = (this.puts ?? 0) + 1
    // 行已并进块时留在原块:换个分片写会让同一个键在两处各存一份
    const shard = this.#shardHolding(key)
    let rows = this.shards.get(shard)
    if (rows === undefined) {
      rows = new Map()
      this.shards.set(shard, rows)
    }
    rows.set(key, value)
    this.#markDirty(shard)
  }

  /** 删除一行。 */
  delete(key) {
    const shard = this.#shardHolding(key)
    const rows = this.shards.get(shard)
    if (rows === undefined || !rows.has(key)) return false
    rows.delete(key)
    this.#markDirty(shard)
    return true
  }

  /** 批量删除,返回删除条数。 */
  deleteMany(keys) {
    let removed = 0
    for (const key of keys) if (this.delete(key)) removed += 1
    return removed
  }

  #markDirty(shard) {
    this.dirty.add(shard)
    this.versions.set(shard, (this.versions.get(shard) ?? 0) + 1)
  }

  /** 把脏分片各写一次;空分片直接删文件。失败的分片保留脏标记,下轮重试。 */
  async flush() {
    // 先归并已结束的日文件,再取脏表:归并会新增脏块,顺序反了就漏写
    await this.#closeFinishedDays()
    const pending = [...this.dirty]
    const failures = []
    for (const shard of pending) {
      const rows = this.shards.get(shard)
      const path = join(this.dir, `${shard}.json`)
      const version = this.versions.get(shard) ?? 0
      try {
        if (rows === undefined || rows.size === 0) {
          await rm(path, { force: true })
          if ((this.versions.get(shard) ?? 0) === version) this.shards.delete(shard)
        } else {
          await writeJson(path, Object.fromEntries(rows))
        }
        // 本代次之后没有新写入才清脏;否则留给下轮,避免 flush 期间的新数据丢标记
        if ((this.versions.get(shard) ?? 0) === version) this.dirty.delete(shard)
      } catch (error) {
        failures.push(error)
      }
    }
    await this.#removeMergedDayFiles()
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, `${this.name} flush failed`)
  }

  /**
   * 把已结束的日文件并进所属十天块并删除日文件。
   *
   * 只有当天那个日文件会天天被写;往前的日期已成定局,留在日文件里只会让文件数
   * 一天涨一个。并块后历史块终生只被写这一次。
   */
  async #closeFinishedDays() {
    if (this.closedDays === undefined) this.closedDays = new Set()
    const today = dayKeyOf(this.now())
    for (const shard of [...this.shards.keys()]) {
      if (!shard.startsWith(DAY_SHARD_PREFIX)) continue
      const date = shard.slice(DAY_SHARD_PREFIX.length)
      // 当天的文件保持日粒度:它今天还会被写,提前并块等于把当天数据塞进块里
      if (date >= today) continue
      const block = `${BLOCK_SHARD_PREFIX}${blockOf(date, BLOCK_DAYS)}`
      const rows = this.shards.get(shard)
      let target = this.shards.get(block)
      if (target === undefined) {
        target = new Map()
        this.shards.set(block, target)
      }
      for (const [key, row] of rows) target.set(key, row)
      this.shards.delete(shard)
      this.dirty.delete(shard)
      this.#markDirty(block)
      const waiting = this.pendingDayCleanup.get(block)
      if (waiting === undefined) this.pendingDayCleanup.set(block, new Set([shard]))
      else waiting.add(shard)
    }
  }

  // 目标块已成功落盘(当前不再有未落盘改动)后才删源日文件,失败留下轮重试;
  // 崩溃在两步之间时 load 的去重负责不双计
  async #removeMergedDayFiles() {
    for (const [block, days] of [...this.pendingDayCleanup]) {
      if (this.dirty.has(block)) continue
      for (const day of [...days]) {
        try {
          await rm(join(this.dir, `${day}.json`), { force: true })
          days.delete(day)
        } catch {
          this.closedDays?.add(day)
        }
      }
      if (days.size === 0) this.pendingDayCleanup.delete(block)
    }
  }

  /** 丢掉指定分片的文件与内存行(保留期清理用)。 */
  async dropShards(shards) {
    for (const shard of shards) {
      this.shards.delete(shard)
      this.dirty.delete(shard)
      await rm(join(this.dir, `${shard}.json`), { force: true })
    }
  }

  /** 现有分片名。 */
  shardNames() {
    return [...this.shards.keys()]
  }
}

/**
 * 单个 JSON 文件承载的文档(游标、备份快照)。
 */
export class SingleDocument {
  /**
   * @param path - 文件绝对路径。
   */
  constructor(path) {
    this.path = path
    this.value = undefined
    this.loaded = false
  }

  async load() {
    if (!this.loaded) {
      this.value = await readJson(this.path, undefined)
      this.loaded = true
    }
    return this
  }

  get() {
    return this.value
  }

  put(value) {
    this.puts = (this.puts ?? 0) + 1
    this.value = value
  }

  async flush() {
    if (this.value === undefined) return
    await writeJson(this.path, this.value)
  }
}

/**
 * 打开整个用量存储:载入全部分片,返回可直接使用的表集合。
 * @param root - 根目录(见 {@link usageStoreRoot})。
 */
export async function openUsageStorage(root, now = Date.now) {
  // 天级历史永久保留,当天块暂存(见 shardOf);时/分级按天一块,过期即整份删文件
  const buckets = new DayShardedTable(join(root, 'buckets'), shardOf, 'buckets', now)
  const sessions = new DayShardedTable(join(root, 'sessions'), shardOf, 'sessions', now)
  const minute = new DayShardedTable(join(root, 'minute'), shardOf, 'minute', now)
  const cursor = new SingleDocument(join(root, 'cursor.json'))
  const backup = new SingleDocument(join(root, 'backup.json'))
  await Promise.all([buckets.load(), sessions.load(), minute.load(), cursor.load(), backup.load()])
  return { root, buckets, sessions, minute, cursor, backup }
}

/**
 * 行键 → 分片名。
 *
 * 各行键形如 `<粒度>|<工作区>|<桶串>|<provider>|<model>`,桶串前可能没有工作区段。
 * 取第一个形如日期的段,按该粒度的自然块长归档。
 *
 * 天级每天一个文件:只有当天那个文件会被写,其余成定局后只读;
 * 一天一个文件也让跨天、重启、多实例各自只碰自己那天,不存在共享暂存状态。
 * 时/分级的留存期短(数十天内),同样按天一块:过期即整份删文件。
 */
export function shardOf(key) {
  const logical = decodeKey(key)
  for (const segment of logical.split('|')) {
    if (!/^\d{4}-\d{2}-\d{2}/.test(segment)) continue
    return DAY_SHARD_PREFIX + segment.slice(0, 10)
  }
  return 'd-unknown'
}

// 旧域的行键是 __enc-<hex> 形态(per-record 文件名做路径安全编码),新存储按逻辑键存;
// 搬迁时传入的是编码键,取日期段前先还原
// 分片名前缀:日文件按天、块文件按十天块
const DAY_SHARD_PREFIX = 'day-'
const BLOCK_SHARD_PREFIX = 'd'
// 天级历史每块天数
const BLOCK_DAYS = 10

/**
 * 本地日期的 `YYYY-MM-DD` 形态。
 * @param now - 毫秒时间戳。
 */
function dayKeyOf(now) {
  const date = new Date(now)
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * 日期串 → 所属十天块编号。
 * @param bucket - 以日期开头的桶串。
 * @param blockDays - 每块天数。
 */
function blockOf(bucket, blockDays) {
  const date = Date.parse(`${bucket.slice(0, 10)}T00:00:00Z`)
  const days = Math.floor((date - Date.parse('2020-01-01T00:00:00Z')) / 86_400_000)
  return String(Math.floor(days / blockDays))
}

const ENCODED_KEY_RE = /^__enc-(?:[0-9a-f]{2})+$/
function decodeKey(key) {
  if (!ENCODED_KEY_RE.test(key)) return key
  const hex = key.slice('__enc-'.length)
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return key
  }
}
