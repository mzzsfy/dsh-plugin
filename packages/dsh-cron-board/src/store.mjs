// store:envs/jobs 两份 JSON 的原子读写 + 运行历史分片文件(runs/<jobId>/shard-N.json)。
// 读走内存缓存,写经进程内互斥链串行化,单次写 = 临时文件 + 改名(原子替换);
// 坏文件备份 .bak 后拒绝该集合写入,防空 store 覆盖。
// 任务行把「配置版本」与「运行时状态」分开:只有配置写推进 updatedAt(客户端乐观锁基线),
// 调度/执行回填走 updateRuntime 只记 runtimeUpdatedAt,活跃任务不会因运行态变化而编辑 409。
// 运行历史不再单文件全量重写(见 Issue #19):按任务分片、按分片大小封口、热分片写入,
// 旧 runs.json 首次启动一次性迁移为分片并改名 .bak。

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import { createRunsStore, RUNS_KEEP_PER_JOB } from './runs-shards.mjs'
import { validateRunRows, validateRunRowsText } from './runs-record.mjs'

export { RUNS_KEEP_PER_JOB, validateRunRows }

const BAK_SUFFIX = '.bak'
const TMP_SUFFIX = '.tmp'

// Windows 下对刚写入目标的替换 rename 会报瞬态 EACCES/EBUSY/EPERM(Defender/索引器短暂锁定),
// 有界重试消解;节奏镜像官方 dsh-atomic-write 的同名处理
const RETRY_INITIAL_MS = 20
const RETRY_MAX_MS = 200
const RETRY_LIMIT = 8

function isTransientRenameError(error) {
  return process.platform === 'win32' && ['EACCES', 'EBUSY', 'EPERM'].includes(error && error.code)
}

async function renameWithRetry(temp, file) {
  let delay = RETRY_INITIAL_MS
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temp, file)
      return
    } catch (error) {
      if (!isTransientRenameError(error) || attempt >= RETRY_LIMIT) throw error
    }
    await new Promise((resolve) => setTimeout(resolve, delay))
    delay = Math.min(delay * 2, RETRY_MAX_MS)
  }
}

function isMissing(error) {
  return Boolean(error) && error.code === 'ENOENT'
}

// 配置版本严格单调:同一毫秒内连续写也推进,避免并发 PATCH 的比较基线与新写入相同
function nextConfigVersion(previous) {
  const floor = Number.isFinite(previous) ? previous + 1 : 0
  return Math.max(Date.now(), floor)
}

function applyPatch(row, patch) {
  // undefined 值 = 显式清空(删键):JSON 落盘本就丢弃 undefined,原地保留会留下幽灵键
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete row[key]
    else row[key] = value
  }
}

// 单集合持久化:加载/读缓存/互斥链写。所有集合经 link 容器共享一条写链(link.chain 重绑),
// 保证跨文件写序与进程内串行;损坏标记集合级隔离:单文件损坏只禁该集合写,其余集合不受连坐
function createCollection({ file, link, idKey }) {
  let rows = []
  let loaded = false
  let broken = false

  function assertUsable() {
    if (broken) throw new Error('数据文件已损坏已备份,已暂停写入以防数据丢失: ' + file)
  }

  async function persistLocked(draft) {
    await mkdir(dirname(file), { recursive: true })
    const tmp = file + TMP_SUFFIX
    const text = JSON.stringify(draft)
    await writeFile(tmp, text, 'utf8')
    await renameWithRetry(tmp, file)
    rows = draft
    const name = basename(file)
    link.persistCounts[name] = (link.persistCounts[name] ?? 0) + 1
    link.persistBytes[name] = (link.persistBytes[name] ?? 0) + Buffer.byteLength(text, 'utf8')
  }

  return {
    get rows() {
      return rows
    },
    get broken() {
      return broken
    },
    async load() {
      if (loaded) return
      loaded = true
      try {
        const text = await readFile(file, 'utf8')
        const parsed = JSON.parse(text)
        if (Array.isArray(parsed)) {
          rows = parsed
        } else {
          // 合法 JSON 但不是数组同属损坏:不备份就继续写会把原数据整体覆盖丢失
          broken = true
          await rename(file, file + BAK_SUFFIX).catch(() => {})
        }
      } catch (error) {
        if (isMissing(error)) {
          // 上次损坏已备份、主文件尚未恢复:重启后仍保持锁定与告警,不能静默当空集可写
          const backupPresent = await stat(file + BAK_SUFFIX).then(() => true, () => false)
          if (backupPresent) broken = true
          return
        }
        broken = true
        await rename(file, file + BAK_SUFFIX).catch(() => {})
      }
    },
    list(filter) {
      const source = filter ? rows.filter(filter) : rows
      // 对外浅拷贝,避免调用方改写缓存行的顶层字段
      return source.map((row) => ({ ...row }))
    },
    get(id) {
      const row = rows.find((item) => item[idKey] === id)
      return row ? { ...row } : undefined
    },
    // 读改写经共享互斥链串行化;链上失败不传播到后续写,调用方 await 本次结果感知单次失败
    mutate(fn) {
      assertUsable()
      if (link.closed) return Promise.reject(new Error('存储已关闭，拒绝旧实例写入'))
      const result = link.chain.then(async () => {
        // 从前一次提交生成独立草稿,嵌套字段的修改也只在替换文件成功后可见
        const draft = structuredClone(rows)
        const outcome = await fn(draft)
        if (outcome !== false) await persistLocked(draft)
        return outcome
      })
      link.chain = result.catch(() => {})
      return result
    },
    async create(data) {
      const now = Date.now()
      const row = {
        ...data,
        [idKey]: data[idKey] || randomUUID(),
        createdAt: now,
        updatedAt: now,
      }
      await this.mutate((list) => {
        list.push(row)
      })
      return row
    },
    // 回填/终态语义:行存在则改写,行不存在即不写,不凭空造半条坏行
    async update(id, patch) {
      let updated
      await this.mutate((list) => {
        const row = list.find((item) => item[idKey] === id)
        if (row === undefined) return false
        applyPatch(row, patch)
        row.updatedAt = nextConfigVersion(row.updatedAt)
        updated = { ...row }
      })
      return updated
    },
    // 运行时回填:不推进配置版本(updatedAt),只记 runtimeUpdatedAt。
    // 函数补丁在写链内读取最新行;返回 false 放弃本次写入,不更新运行时版本
    async updateRuntime(id, patch) {
      let updated
      await this.mutate((list) => {
        const row = list.find((item) => item[idKey] === id)
        if (row === undefined) return false
        const changes = typeof patch === 'function' ? patch(row) ?? {} : patch
        if (changes === false) return false
        applyPatch(row, changes)
        row.runtimeUpdatedAt = Date.now()
        updated = { ...row }
      })
      return updated
    },
    // 乐观锁 CAS:比较 expectedUpdatedAt 与写入在同一临界区内完成,
    // 两个并发 PATCH 携带同一基线只有一个能成功;expected 缺省 = 不做版本校验
    async updateIf(id, expectedUpdatedAt, patch) {
      const outcome = { ok: false, reason: 'missing', row: undefined }
      await this.mutate((list) => {
        const row = list.find((item) => item[idKey] === id)
        if (row === undefined) return false
        if (expectedUpdatedAt !== undefined && row.updatedAt !== expectedUpdatedAt) {
          outcome.reason = 'conflict'
          return false
        }
        const changes = typeof patch === 'function' ? patch(row) : patch
        if (Object.keys(changes).length === 0) {
          outcome.ok = true
          outcome.reason = null
          outcome.row = { ...row }
          return false
        }
        applyPatch(row, changes)
        row.updatedAt = nextConfigVersion(row.updatedAt)
        outcome.ok = true
        outcome.reason = null
        outcome.row = { ...row }
      })
      return outcome
    },
    async remove(id, expectedUpdatedAt) {
      let removed = false
      await this.mutate((list) => {
        const index = list.findIndex((item) => item[idKey] === id)
        if (index < 0) return false
        if (expectedUpdatedAt !== undefined && list[index].updatedAt !== expectedUpdatedAt) return false
        list.splice(index, 1)
        removed = true
      })
      return removed
    },
  }
}

export async function createStore({ dir }) {
  const link = { chain: Promise.resolve(), persistCounts: {}, persistBytes: {} }
  const makeFile = (name) => join(dir, name)

  const envsBase = createCollection({ file: makeFile('envs.json'), link, idKey: 'id' })
  const jobsBase = createCollection({ file: makeFile('jobs.json'), link, idKey: 'id' })
  const runsBase = createRunsStore({ dir, link })
  await Promise.all([envsBase.load(), jobsBase.load(), runsBase.load])

  // 旧单文件 runs.json 一次性迁移到分片目录(目录已有分片即跳过);成功后原名 .bak 留痕
  await migrateLegacyRuns()

  // 孤儿运行记录回收:任务已不存在则整目录丢弃(删除任务的连带清理已做,此处补上次中断的残留)。
  // 任务集合为空而运行记录非空视为可疑(典型是 jobs.json 缺失),跳过防误清
  const prunedOrphans = await pruneOrphanRuns()

  // 文本导入:清空与批量追加在同一次 mutate 内完成(单次落盘,半导入不可回滚的场景不存在)
  const envs = {
    get rows() {
      return envsBase.rows
    },
    get broken() {
      return envsBase.broken
    },
    load: () => envsBase.load(),
    list: (filter) => envsBase.list(filter),
    get: (id) => envsBase.get(id),
    mutate: (fn) => envsBase.mutate(fn),
    create: (data) => envsBase.create(data),
    update: (id, patch) => envsBase.update(id, patch),
    remove: (id) => envsBase.remove(id),
    importRows(rows, { overwrite = false } = {}) {
      return envsBase.mutate((list) => {
        const now = Date.now()
        if (overwrite) list.length = 0
        for (const row of rows) {
          list.push({
            id: randomUUID(),
            name: row.name,
            value: row.value,
            // multi 必须随导入一起落库:只存换行文本会丢失多值语义
            multi: row.multi === true || (typeof row.value === 'string' && row.value.includes('\n')),
            remarks: row.remarks,
            enabled: true,
            createdAt: now,
            updatedAt: now,
          })
        }
        return rows.length
      })
    },
  }

  // 任务删除连带清除其运行历史目录
  const jobs = {
    get rows() {
      return jobsBase.rows
    },
    get broken() {
      return jobsBase.broken
    },
    load: () => jobsBase.load(),
    list: (filter) => jobsBase.list(filter),
    get: (id) => jobsBase.get(id),
    mutate: (fn) => jobsBase.mutate(fn),
    create: (data) => jobsBase.create(data),
    update: (id, patch) => jobsBase.update(id, patch),
    updateRuntime: (id, patch) => jobsBase.updateRuntime(id, patch),
    updateIf: (id, expectedUpdatedAt, patch) => jobsBase.updateIf(id, expectedUpdatedAt, patch),
    async remove(id, expectedUpdatedAt) {
      const removed = await jobsBase.remove(id, expectedUpdatedAt)
      if (!removed) return false
      await runsBase.removeByJob(id)
      return true
    },
  }

  // 旧 runs.json(数组)→ 分片:仅在分片目录为空时执行;成功即改名 .bak 保留;
  // 损坏/非数组/校验失败保持原样并留痕,不静默丢弃
  async function migrateLegacyRuns() {
    const legacyFile = makeFile('runs.json')
    let legacy
    try {
      legacy = JSON.parse(await readFile(legacyFile, 'utf8'))
    } catch (error) {
      if (isMissing(error)) return
      process.stderr.write('[cron-board] 旧 runs.json 读取失败,跳过迁移: ' + String(error && error.message ? error.message : error) + '\n')
      return
    }
    if (!Array.isArray(legacy) || legacy.length === 0) {
      if (!Array.isArray(legacy)) {
        process.stderr.write('[cron-board] 旧 runs.json 不是数组,跳过迁移(请人工检查)\n')
      }
      return
    }
    try {
      if ((await runsBase.jobIds()).length > 0) return
      const checked = validateRunRows(legacy)
      if (!checked.ok) {
        process.stderr.write('[cron-board] 旧 runs.json 校验失败,跳过迁移: ' + checked.errors.join('; ') + '\n')
        return
      }
      for (const row of checked.rows) {
        if (typeof row.jobId !== 'string' || row.jobId === '') continue
        await runsBase.create(row)
      }
      await renameWithRetry(legacyFile, legacyFile + BAK_SUFFIX)
    } catch (error) {
      process.stderr.write('[cron-board] 旧 runs.json 迁移失败: ' + String(error && error.message ? error.message : error) + '\n')
    }
  }

  async function pruneOrphanRuns() {
    if (jobsBase.broken) return 0
    const jobIds = await runsBase.jobIds()
    if (jobIds.length === 0) return 0
    if (jobsBase.rows.length === 0) {
      process.stderr.write('[cron-board] 任务集合为空但存在运行记录,跳过孤儿回收(疑似任务文件缺失)\n')
      return 0
    }
    try {
      const alive = new Set(jobsBase.rows.map((row) => row.id))
      let pruned = 0
      for (const jobId of jobIds) {
        if (alive.has(jobId)) continue
        pruned += runsBase.list(jobId).length
        await runsBase.removeByJob(jobId)
      }
      return pruned
    } catch (error) {
      process.stderr.write('[cron-board] 孤儿运行记录回收失败: ' + String(error && error.message ? error.message : error) + '\n')
      return 0
    }
  }

  return {
    envs,
    jobs,
    // 持久化观测:persistStats 为按集合/分片的落盘次数,runs 分片写入的字节量见 persistBytes
    get persistStats() {
      return { ...link.persistCounts }
    },
    get persistBytes() {
      return { ...link.persistBytes }
    },
    // 写链排空:等待已提交 mutate 全部结束(不报告写失败);卸载与测试清理前调用,缩小与删除的竞态面
    flush: () => link.chain.catch(() => {}),
    // 先封存写入口再排空，超时的旧执行不能用旧缓存重写下一代的数据。
    async close() {
      link.closed = true
      await link.chain
    },
    // 导入/导出/校验:与分片目录等价的 JSON 数组文本(备份、外部脚本、迁移用)
    async importRunsJson(text, { replace = false } = {}) {
      const checked = validateRunRowsText(text)
      if (!checked.ok) return { ok: false, errors: checked.errors, imported: 0 }
      if (replace) {
        for (const jobId of await runsBase.jobIds()) await runsBase.removeByJob(jobId)
      }
      for (const row of checked.rows) {
        if (typeof row.jobId !== 'string' || row.jobId === '') continue
        await runsBase.create(row)
      }
      return { ok: true, errors: [], imported: checked.rows.length }
    },
    async exportRunsJson() {
      return JSON.stringify(runsBase.rows)
    },
    validateRunsJson(text) {
      return validateRunRowsText(text)
    },
    // 启动期回收结果:供插件在装配后留痕(孤儿运行记录数)
    get orphanRunsPruned() {
      return prunedOrphans
    },
    runs: {
      backend: 'shards',
      get rows() {
        return runsBase.rows
      },
      get broken() {
        return runsBase.broken
      },
      get corruptShards() {
        return runsBase.corruptShards
      },
      list: (jobId) => (jobId ? runsBase.list(jobId) : runsBase.list()),
      get: (runId) => runsBase.get(runId),
      create: (data) => runsBase.create(data),
      update: (runId, patch) => runsBase.update(runId, patch),
      remove: (runId) => runsBase.remove(runId),
      // 时间索引读:分片后端按 createdAt 降序(最新在前)从任务记录派生
      listByTime: (jobId, range = {}) => {
        const from = Number.isFinite(range.from) ? range.from : 0
        const to = Number.isFinite(range.to) ? range.to : Number.MAX_SAFE_INTEGER
        const source = jobId ? runsBase.list(jobId) : runsBase.list()
        return source
          .filter((row) => {
            const at = Number.isFinite(row.createdAt) ? row.createdAt : 0
            return at >= from && at < to
          })
          .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
      },
    },
  }
}
