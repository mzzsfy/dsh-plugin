// 运行历史分片存储:每条 RunRecord 写入所在分片文件,不再全量重写整份历史(见 Issue #19)。
// 布局:runs/<jobId>/shard-<6位序号>.json,每个分片是 RunRecord 数组(旧→新,按插入序)。
// 冷热分层(参照 dsh-usage-dash 的日档/块档):
//   - 热分片 = 该任务最后一个分片:新记录只往这里追加,该 run 的 running/终态更新只重写它;
//   - 冷分片 = 序号更小的已满分片:只在保留上限裁剪时改写「最旧」那一个,其余只读;
//   - 分片文件大小有上限(SHARD_MAX_BYTES):超限即封口,下一条开新分片;
//   - 保留上限 RUNS_KEEP_PER_JOB:超限从最旧分片头裁记录,分片空了整文件删除。
// 单次写入体积与「该分片内记录数」成正比,与历史总量无关;清理按任务目录整删。
// 读:历史常驻内存(每任务 ≤ RUNS_KEEP_PER_JOB 条),list/get/rows 保持同步接口;
// 写:经与 store 共享的写链串行,链内写完再回写受影响的那一个分片文件(tmp + 原子改名)。

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const RUNS_KEEP_PER_JOB = 200
// 分片封口阈值:单分片 JSON 字节上限,控制单次写入的体量(热分片被反复重写)
const SHARD_MAX_BYTES = 32 * 1024
// 分片文件名:shard-000001.json 起递增,按名字排序即插入顺序
const SHARD_PREFIX = 'shard-'
const SHARD_SUFFIX = '.json'
const TMP_SUFFIX = '.tmp'

function isMissing(error) {
  return Boolean(error) && error.code === 'ENOENT'
}

// Windows 瞬态锁(Defender/索引器)与 store 同款有界重试
async function renameWithRetry(temp, file) {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temp, file)
      return
    } catch (error) {
      const retryable = process.platform === 'win32' && ['EACCES', 'EBUSY', 'EPERM'].includes(error && error.code)
      if (!retryable || attempt >= 3) throw error
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function writeShardFile(file, rows) {
  await mkdir(dirname(file), { recursive: true })
  const tmp = file + TMP_SUFFIX
  const text = JSON.stringify(rows)
  await writeFile(tmp, text, 'utf8')
  await renameWithRetry(tmp, file)
  return Buffer.byteLength(text, 'utf8')
}

function shardName(seq) {
  return SHARD_PREFIX + String(seq).padStart(6, '0') + SHARD_SUFFIX
}

// 读一个分片文件:不存在返回 undefined;内容损坏按「该分片不可用」返回 undefined
// (不抛:单个坏分片不应让整个任务历史无法读取;写该分片时会以内存态覆盖修复)
async function readShardFile(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    return Array.isArray(parsed) ? parsed : undefined
  } catch (error) {
    if (isMissing(error)) return undefined
    return undefined
  }
}

export function createRunsStore({ dir, link }) {
  const root = join(dir, 'runs')
  const jobDir = (jobId) => join(root, jobId)
  const shardFile = (jobId, seq) => join(jobDir(jobId), shardName(seq))

  // 内存模型(与旧单文件后端同口径):
  //   rows:所有记录(跨任务,按任务创建顺序分组);jobShards: jobId -> { seq -> rows[] }
  // 读同步直接查内存;写链内先改内存再落盘受影响分片。
  const jobShards = new Map()
  const runToLocation = new Map()
  let loaded = false

  function bump(bytes = 0) {
    link.persistCounts.runs = (link.persistCounts.runs ?? 0) + 1
    link.persistBytes.runs = (link.persistBytes.runs ?? 0) + bytes
  }

  function enqueue(fn) {
    const result = link.chain.then(fn)
    link.chain = result.catch(() => {})
    return result
  }

  function totalOf(jobId) {
    const shards = jobShards.get(jobId)
    if (!shards) return 0
    let total = 0
    for (const rows of shards.values()) total += rows.length
    return total
  }

  // 该任务全部分片(序号升序):[{ seq, rows }]
  function shardList(jobId) {
    const shards = jobShards.get(jobId)
    if (!shards) return []
    return [...shards.entries()].sort((a, b) => a[0] - b[0]).map(([seq, rows]) => ({ seq, rows }))
  }

  // 写一个分片:空分片删文件;非空写数组(整份,体积受 SHARD_MAX_BYTES 约束)
  async function persistShard(jobId, seq) {
    const rows = jobShards.get(jobId)?.get(seq)
    if (!rows || rows.length === 0) {
      jobShards.get(jobId)?.delete(seq)
      await rm(shardFile(jobId, seq), { force: true })
      return
    }
    const bytes = await writeShardFile(shardFile(jobId, seq), rows)
    bump(bytes)
  }

  function indexRow(jobId, seq, row) {
    runToLocation.set(row.runId, { jobId, seq })
  }

  // 加载:扫 runs/<jobId>/shard-*.json,按名字排序拼出顺序
  async function loadAll() {
    if (loaded) return
    loaded = true
    let jobIds = []
    try {
      jobIds = await readdir(root)
    } catch (error) {
      if (isMissing(error)) return
      throw error
    }
    for (const jobId of jobIds) {
      let names
      try {
        names = await readdir(jobDir(jobId))
      } catch {
        continue
      }
      const seqs = names.filter((name) => name.startsWith(SHARD_PREFIX) && name.endsWith(SHARD_SUFFIX))
        .map((name) => Number(name.slice(SHARD_PREFIX.length, -SHARD_SUFFIX.length)))
        .filter((seq) => Number.isInteger(seq) && seq > 0)
        .sort((a, b) => a - b)
      if (seqs.length === 0) continue
      const map = new Map()
      for (const seq of seqs) {
        const rows = await readShardFile(shardFile(jobId, seq))
        if (rows === undefined) continue
        map.set(seq, rows)
        for (const row of rows) if (row && typeof row.runId === 'string') indexRow(jobId, seq, row)
      }
      if (map.size > 0) jobShards.set(jobId, map)
    }
  }

  // 读:某任务全部记录(旧→新),按分片序 + 分片内顺序
  function listJob(jobId) {
    const rows = []
    for (const shard of shardList(jobId)) rows.push(...shard.rows)
    return rows
  }

  // 找记录所在分片内位置:返回 { seq, index, rows } 或 undefined
  function locate(runId) {
    const loc = runToLocation.get(runId)
    if (!loc) return undefined
    const rows = jobShards.get(loc.jobId)?.get(loc.seq)
    if (!rows) return undefined
    const index = rows.findIndex((row) => row.runId === runId)
    if (index < 0) return undefined
    return { seq: loc.seq, index, rows, jobId: loc.jobId }
  }

  // 该 run 所在分片追加新记录前的目标分片:热分片(最大 seq),没有则建 1
  function hotSeqOf(jobId) {
    const shards = jobShards.get(jobId)
    let max = 0
    if (shards) for (const seq of shards.keys()) if (seq > max) max = seq
    return max === 0 ? 1 : max
  }

  // 视图:snapshot 全部记录(给 rows getter / list 无参用)
  function allRows(jobIds) {
    const rows = []
    for (const jobId of jobIds ?? rootsByJob()) rows.push(...listJob(jobId))
    return rows
  }

  function rootsByJob() {
    return [...jobShards.keys()]
  }

  const api = {
    backend: 'shards',
    get broken() {
      return false
    },
    load: enqueue(loadAll),
    get rows() {
      return allRows()
    },
    list(jobId) {
      if (!jobId) return allRows()
      return listJob(jobId).map((row) => ({ ...row }))
    },
    get(runId) {
      const loc = locate(runId)
      return loc ? { ...loc.rows[loc.index] } : undefined
    },
    // 创建:同临界区里「追加 + 超限裁剪」,只写受影响的两个分片(热分片 + 被裁的最旧分片),
    // 分片满了就封口开新分片。已存在同 runId 幂等返回(不重复插入)。
    create(data) {
      return enqueue(async () => {
        const jobId = String(data.jobId ?? '')
        const runId = data.runId || randomUUID()
        if (data.runId !== undefined && runToLocation.has(runId)) {
          const existing = api.get(runId)
          if (existing !== undefined) return existing
        }
        const now = Date.now()
        const row = {
          ...data,
          runId,
          createdAt: data.createdAt ?? now,
          updatedAt: data.updatedAt ?? now,
        }
        const shards = jobShards.get(jobId) ?? new Map()
        jobShards.set(jobId, shards)
        let seq = hotSeqOf(jobId)
        let rows = shards.get(seq)
        if (rows !== undefined && Buffer.byteLength(JSON.stringify(rows), 'utf8') >= SHARD_MAX_BYTES) {
          // 热分片封口:下一条开新分片,老分片转冷(此后只读,除非被裁剪)
          seq += 1
          rows = undefined
        }
        if (rows === undefined) {
          rows = []
          shards.set(seq, rows)
        }
        rows.push(row)
        indexRow(jobId, seq, row)
        await persistShard(jobId, seq)
        // 超限裁剪:从最旧分片头部删记录;空分片整文件删
        let excess = totalOf(jobId) - RUNS_KEEP_PER_JOB
        while (excess > 0) {
          const oldest = shardList(jobId)[0]
          if (!oldest || oldest.rows.length === 0) break
          const cut = Math.min(excess, oldest.rows.length)
          for (const stale of oldest.rows.slice(0, cut)) {
            runToLocation.delete(stale.runId)
          }
          oldest.rows.splice(0, cut)
          excess -= cut
          await persistShard(jobId, oldest.seq)
        }
        return { ...row }
      })
    },
    update(runId, patch) {
      return enqueue(async () => {
        const loc = locate(runId)
        if (!loc) return undefined
        const row = { ...loc.rows[loc.index] }
        for (const [key, value] of Object.entries(patch)) {
          if (value === undefined) delete row[key]
          else row[key] = value
        }
        row.updatedAt = Math.max(Date.now(), Number.isFinite(row.updatedAt) ? row.updatedAt + 1 : 0)
        loc.rows[loc.index] = row
        await persistShard(loc.jobId, loc.seq)
        return { ...row }
      })
    },
    remove(runId) {
      return enqueue(async () => {
        const loc = locate(runId)
        if (!loc) return false
        loc.rows.splice(loc.index, 1)
        runToLocation.delete(runId)
        await persistShard(loc.jobId, loc.seq)
        return true
      })
    },
    // 删任务:整目录 rm(一次清理整个任务历史,不留零散分片)
    removeByJob(jobId) {
      return enqueue(async () => {
        jobShards.delete(jobId)
        for (const [runId, loc] of runToLocation) if (loc.jobId === jobId) runToLocation.delete(runId)
        await rm(jobDir(jobId), { recursive: true, force: true })
        bump()
      })
    },
    // 存在的任务目录(孤儿回收/清理用)
    async jobIds() {
      try {
        return await readdir(root)
      } catch (error) {
        if (isMissing(error)) return []
        throw error
      }
    },
    // 写入内存后的全量视图(给 rows 的无参快照)
    snapshot() {
      return allRows()
    },
  }
  return api
}
