// store 测试:envs/jobs/runs 三集合的原子持久化(场景嵌入各测试注释)。
// 数据目录经 io 注入临时目录,不触碰真实 ~/.dsh。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createStore } from '../src/store.mjs'

async function makeStore(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cron-board-store-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { dir, store: await createStore({ dir }) }
}

for (const key of ['jobs', 'envs']) {
  test(`D08: ${key} 创建写盘失败不污染缓存、后续写入或重开结果`, async (t) => {
    const { dir, store } = await makeStore(t)
    const tmp = join(dir, `${key}.json.tmp`)
    // 用同名目录阻止写临时文件,不依赖权限或操作系统锁行为
    await mkdir(tmp)
    await assert.rejects(store[key].create({ id: 'failed', name: 'failed' }), { path: tmp })
    const ids = (source) => source[key].list().map((row) => row.id)
    const failed = ids(store)
    await rmdir(tmp)
    await store[key].create({ id: 'saved', name: 'saved' })
    assert.deepEqual({ failed, saved: ids(store), reopened: ids(await createStore({ dir })) }, {
      failed: [], saved: ['saved'], reopened: ['saved'],
    })
  })
}

test('D08: 配置更新和删除写盘失败后保留原行与配置版本', async (t) => {
  const { dir, store } = await makeStore(t)
  const { id, updatedAt } = await store.jobs.create({ name: 'original' })
  const tmp = join(dir, 'jobs.json.tmp')
  await mkdir(tmp)
  await assert.rejects(store.jobs.updateIf(id, updatedAt, { name: 'failed' }), { path: tmp })
  const afterUpdate = store.jobs.get(id)
  await assert.rejects(store.jobs.remove(id), { path: tmp })
  const afterRemove = store.jobs.get(id)
  await rmdir(tmp)
  await store.jobs.create({ name: 'other' })
  for (const row of [afterUpdate, afterRemove, (await createStore({ dir })).jobs.get(id)]) {
    assert.equal(row.name, 'original')
    assert.equal(row.updatedAt, updatedAt)
  }
})

test('D08: 未提交的嵌套修改对并发读取不可见,放弃写入后仍保留原值', async (t) => {
  const { store } = await makeStore(t)
  const { id } = await store.jobs.create({ session: { pinnedSessionId: 'original' } })
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const pending = store.jobs.mutate(async ([row]) => {
    row.session.pinnedSessionId = 'draft'
    entered.resolve()
    await release.promise
    return false
  })
  await entered.promise
  const during = store.jobs.get(id).session.pinnedSessionId
  release.resolve()
  await pending
  assert.deepEqual([during, store.jobs.get(id).session.pinnedSessionId], ['original', 'original'])
})

test('store:环境变量增改删持久化,新实例重开同目录数据仍在', async (t) => {
  // Given 空数据目录
  const { dir, store } = await makeStore(t)
  // When 创建一条环境变量并更新
  const created = await store.envs.create({ name: 'WX_KEY', value: 'v1', remarks: '', enabled: true })
  await store.envs.update(created.id, { value: 'v2' })
  // Then 内存读回一致
  const listed = store.envs.list()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].name, 'WX_KEY')
  assert.equal(listed[0].value, 'v2')
  assert.equal(listed[0].enabled, true)
  assert.ok(listed[0].createdAt > 0)
  // Then 新实例重开同目录(模拟重启)数据仍在
  const reopened = await createStore({ dir })
  assert.equal(reopened.envs.list().length, 1)
  assert.equal(reopened.envs.list()[0].value, 'v2')
})

test('store:任务创建携带运行态字段且 nextRunAt 可更新', async (t) => {
  // Given 空数据目录
  const { store } = await makeStore(t)
  // When 创建任务并推进 nextRunAt
  const job = await store.jobs.create({
    name: '签到', kind: 'shell', command: 'echo hi', schedule: '30 8 * * *',
    enabled: true, timeoutMs: 60 * 1000,
  })
  await store.jobs.update(job.id, { nextRunAt: 1750000000000 })
  // Then 读回运行态字段
  const [row] = store.jobs.list()
  assert.equal(row.name, '签到')
  assert.equal(row.nextRunAt, 1750000000000)
  assert.equal(row.enabled, true)
})

test('store:运行记录追加与按任务过滤,删除任务连带删除其记录', async (t) => {
  // Given 一条任务
  const { store } = await makeStore(t)
  const job = await store.jobs.create({ name: 'j', kind: 'shell', command: 'x', schedule: '* * * * *', enabled: true, timeoutMs: 1000 })
  // When 追加两条运行记录(分属两任务)并删除任务
  await store.runs.create({ runId: 'r1', jobId: job.id, trigger: 'manual', status: 'success' })
  await store.runs.create({ runId: 'r2', jobId: 'other', trigger: 'cron', status: 'fail' })
  assert.equal(store.runs.list(job.id).length, 1)
  await store.jobs.remove(job.id)
  // Then 该任务记录连带清除,他任务记录保留
  assert.equal(store.runs.list(job.id).length, 0)
  assert.equal(store.runs.list('other').length, 1)
})

test('store:同名环境变量多条合法', async (t) => {
  // Given 已有一条 WX_KEY
  const { store } = await makeStore(t)
  await store.envs.create({ name: 'WX_KEY', value: 'a', remarks: '', enabled: true })
  // When 再创建同名不同值
  await store.envs.create({ name: 'WX_KEY', value: 'b', remarks: '', enabled: true })
  // Then 两条并存(多账号语义)
  const same = store.envs.list().filter((row) => row.name === 'WX_KEY')
  assert.equal(same.length, 2)
})

test('store:数据文件损坏时备份 .bak 并拒绝写入,他集合不受影响', async (t) => {
  // Given envs.json 内容非法
  const { dir, store } = await makeStore(t)
  const { writeFile } = await import('node:fs/promises')
  await writeFile(join(dir, 'envs.json'), 'not-json', 'utf8')
  const reopened = await createStore({ dir })
  // When 重开实例后尝试写入 envs
  await assert.rejects(() => reopened.envs.create({ name: 'X', value: '1', enabled: true }))
  // Then 坏文件已备份为 .bak,其余集合读写正常
  const backup = await import('node:fs/promises').then((fs) => fs.readFile(join(dir, 'envs.json.bak'), 'utf8'))
  assert.equal(backup, 'not-json')
  await reopened.jobs.create({ name: 'j', kind: 'shell', command: 'x', schedule: '* * * * *', enabled: true, timeoutMs: 1000 })
  assert.equal(reopened.jobs.list().length, 1)
  void store
})

test('store:合法 JSON 但非数组同属损坏,备份 .bak 并拒绝写入防覆盖', async (t) => {
  // Given jobs.json 是合法 JSON 对象(旧实现只认数组,会静默留空并在下次写覆盖)
  const { dir } = await makeStore(t)
  const { readFile, writeFile } = await import('node:fs/promises')
  const original = '{"name":"旧数据"}'
  await writeFile(join(dir, 'jobs.json'), original, 'utf8')
  const reopened = await createStore({ dir })
  // When 重开实例后尝试写入 jobs
  await assert.rejects(() => reopened.jobs.create({ name: 'j', kind: 'shell', command: 'x', schedule: '* * * * *', enabled: true, timeoutMs: 1000 }))
  // Then 原文件被完整备份,内容未丢
  assert.equal(await readFile(join(dir, 'jobs.json.bak'), 'utf8'), original)
})

test('store:损坏已备份后重启仍保持 broken,不静默退化为空集可写', async (t) => {
  const { dir } = await makeStore(t)
  const { writeFile, readFile } = await import('node:fs/promises')
  await writeFile(join(dir, 'jobs.json'), 'not-json', 'utf8')
  const first = await createStore({ dir })
  assert.equal(first.jobs.broken, true)
  assert.equal(first.jobs.list().length, 0)
  await first.close()
  const second = await createStore({ dir })
  assert.equal(second.jobs.broken, true, '重启后仍能看出文件曾损坏')
  await assert.rejects(() => second.jobs.create({ name: 'j', kind: 'shell', command: 'x', schedule: '* * * * *', enabled: true, timeoutMs: 1000 }), /已损坏/)
  await assert.rejects(readFile(join(dir, 'jobs.json'), 'utf8'), { code: 'ENOENT' }, '未恢复前不得生成新的空 jobs.json')
  assert.equal(await readFile(join(dir, 'jobs.json.bak'), 'utf8'), 'not-json', '原损坏内容仍保留')
  await second.envs.create({ name: 'OK', value: '1', enabled: true })
})

test('store:配置版本与运行时版本分离,运行回填不推进 updatedAt', async (t) => {
  // Given 一个任务,记录配置版本基线
  const { store } = await makeStore(t)
  const created = await store.jobs.create({ name: 'j', kind: 'shell', command: 'x', schedule: '* * * * *', enabled: true, timeoutMs: 1000 })
  const baseline = created.updatedAt
  // When 调度/执行回填 nextRunAt/lastStatus
  await store.jobs.updateRuntime(created.id, { nextRunAt: 1750000000000, lastRunAt: 1750000000000, lastStatus: 'success' })
  // Then 运行字段生效但配置版本基线不动
  assert.equal(store.jobs.get(created.id).lastStatus, 'success')
  assert.equal(store.jobs.get(created.id).updatedAt, baseline)
  assert.equal(typeof store.jobs.get(created.id).runtimeUpdatedAt, 'number')
  // When 携带原基线保存编辑
  const outcome = await store.jobs.updateIf(created.id, baseline, { name: '改名' })
  // Then CAS 受理(运行回填不产生 409)
  assert.equal(outcome.ok, true)
  assert.equal(outcome.row.name, '改名')
  assert.ok(outcome.row.updatedAt > baseline, '配置写必须推进配置版本')
})

test('store:updateIf 在临界区内比较并写入,并发同基线仅一个成功', async (t) => {
  // Given 同一配置版本基线
  const { store } = await makeStore(t)
  const created = await store.jobs.create({ name: 'j', kind: 'shell', command: 'x', schedule: '* * * * *', enabled: true, timeoutMs: 1000 })
  // When 两个 CAS 更新并发提交
  const [first, second] = await Promise.all([
    store.jobs.updateIf(created.id, created.updatedAt, { name: 'A' }),
    store.jobs.updateIf(created.id, created.updatedAt, { name: 'B' }),
  ])
  // Then 恰一个成功、另一个冲突,最终值属于成功方
  assert.deepEqual([first.ok, second.ok].sort(), [false, true])
  assert.equal([first, second].find((item) => item.ok).row.name, store.jobs.get(created.id).name)
  assert.equal([first, second].find((item) => !item.ok).reason, 'conflict')
})

test('D08: 启动时回收 jobId 指向已删任务的孤儿运行记录', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cron-board-orphan-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const first = await createStore({ dir })
  const job = await first.jobs.create({ name: 't', kind: 'shell', command: 'x', schedule: '* * * * *', enabled: true, timeoutMs: 1000 })
  await first.runs.create({ jobId: job.id, trigger: 'manual', status: 'success', logFile: 'a' })
  await first.runs.create({ jobId: 'ghost-job', trigger: 'manual', status: 'success', logFile: 'b' })
  await first.flush()
  // When 重启(重新加载两个集合文件)
  const second = await createStore({ dir })
  // Then 无主记录被丢弃,活任务的历史保留
  assert.equal(second.orphanRunsPruned, 1)
  assert.deepEqual(second.runs.list('ghost-job'), [])
  assert.equal(second.runs.list(job.id).length, 1)
})

test('D08: updateRuntime 支持函数补丁,读改写同临界区', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cron-board-runtime-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const store = await createStore({ dir })
  const job = await store.jobs.create({
    name: 't', kind: 'session', schedule: '0 9 * * *', prompt: 'x', enabled: false,
    session: { mode: 'fresh', pinnedSessionId: '', agentPreset: 'standard' },
  })
  // When 并发「配置改名」与「绑定回填」同时发生
  const [renamed] = await Promise.all([
    store.jobs.update(job.id, { name: '改名' }),
    store.jobs.updateRuntime(job.id, (row) => ({ session: { ...row.session, pinnedSessionId: 's-1' } })),
  ])
  // Then 两个字段都保留(旧实现用外部快照写回会覆盖其中一处)
  const row = store.jobs.get(job.id)
  assert.equal(renamed.name, '改名')
  assert.equal(row.session.pinnedSessionId, 's-1')
})

test('D08: 函数补丁不会覆盖并发配置写(会话子字段各自保留)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cron-board-runtime2-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const store = await createStore({ dir })
  const job = await store.jobs.create({
    name: 't', kind: 'session', schedule: '0 9 * * *', prompt: 'x', enabled: false,
    session: { mode: 'pinned', pinnedSessionId: '', agentPreset: 'standard' },
  })
  // When 配置侧改预设与执行侧回填绑定同时发生
  await Promise.all([
    store.jobs.update(job.id, { session: { mode: 'pinned', pinnedSessionId: '', agentPreset: 'reviewer' } }),
    store.jobs.updateRuntime(job.id, (row) => ({ session: { ...row.session, pinnedSessionId: 's-9' } })),
  ])
  // Then 两处改动都在:旧实现用外部快照写回会丢掉其中一个
  const row = store.jobs.get(job.id)
  assert.equal(row.session.agentPreset, 'reviewer')
  assert.equal(row.session.pinnedSessionId, 's-9')
})

test('D08: 任务集合为空而运行记录非空时跳过孤儿回收(防误清历史)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'cron-board-orphan2-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const first = await createStore({ dir })
  await first.runs.create({ jobId: 'ghost', trigger: 'manual', status: 'success', logFile: 'a' })
  await first.flush()
  // When 任务文件缺失后重启(集合为空,运行记录仍在)
  const second = await createStore({ dir })
  // Then 不清空历史
  assert.equal(second.orphanRunsPruned, 0)
  assert.equal(second.runs.list('ghost').length, 1)
})

// 写入次数观测:分片后端每次落盘一个分片文件(写 tmp + 原子改名)后累加 persistStats.runs。
// 直接读计数器,不依赖 fs.watch 事件时序(Windows/Linux 的 watch 合并行为不同)。
function countRunsPersists(store, fn) {
  const before = store.persistStats.runs ?? 0
  return fn().then(() => ({ persists: (store.persistStats.runs ?? 0) - before }))
}

test('Issue19: 未达保留上限时单次运行写入 3 次分片(创建+裁剪合并 1 + running 1 + 终态 1)', async (t) => {
  // Given 目标任务已有 100 条历史(未达上限),另有其他任务历史
  const dir = await mkdtemp(join(tmpdir(), 'cron-board-issue19-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const store = await createStore({ dir })
  const job = await store.jobs.create({ name: 'minute', kind: 'shell', command: 'echo hi', schedule: '* * * * *', enabled: true, timeoutMs: 60 * 1000 })
  const other = await store.jobs.create({ name: 'other', kind: 'shell', command: 'echo x', schedule: '0 9 * * *', enabled: true, timeoutMs: 60 * 1000 })
  const now = Date.now()
  for (let i = 0; i < 100; i++) await store.runs.create({ runId: 'seed-' + i, jobId: job.id, trigger: 'cron', status: 'success', createdAt: now, updatedAt: now })
  for (let i = 0; i < 50; i++) await store.runs.create({ runId: 'o-' + i, jobId: other.id, trigger: 'cron', status: 'success', createdAt: now, updatedAt: now })
  const { createLogger } = await import('../src/logger.mjs')
  const { createExecutor } = await import('../src/executor.mjs')
  const logger = createLogger({ rootDir: join(dir, 'logs') })
  const executor = createExecutor({ store, logger, runner: { run: async () => ({ status: 'success', exitCode: 0 }) }, readMaxConcurrent: () => 2 })
  // When 执行一次
  const counter = await countRunsPersists(store, async () => {
    const [runId] = await executor.dispatch({ ...job }, 'manual')
    for (let i = 0; i < 500; i++) {
      const row = store.runs.get(runId)
      if (row && row.status !== 'queued' && row.status !== 'running') break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    await store.flush()
  })
  // Then 写入次数 = 3(创建 1 + running 1 + 终态 1),旧单文件实现为 4 次全量
  const runs = store.runs.list(job.id)
  assert.equal(runs.length, 101)
  const stable = await countRunsPersists(store, async () => { await store.flush() })
  assert.equal(stable.persists, 0)
  assert.equal(counter.persists, 3, '未达上限单次执行持久化次数应为 3,实际 ' + counter.persists)
})

test('Issue19: 新增与裁剪同一临界区内完成(达上限裁最旧、任务间隔离)', async (t) => {
  // Given 目标任务已有 200 条(达上限),另有其他任务记录
  const dir = await mkdtemp(join(tmpdir(), 'cron-board-issue19b-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const store = await createStore({ dir })
  const job = await store.jobs.create({ name: 'minute', kind: 'shell', command: 'echo hi', schedule: '* * * * *', enabled: true, timeoutMs: 60 * 1000 })
  const other = await store.jobs.create({ name: 'other', kind: 'shell', command: 'echo x', schedule: '0 9 * * *', enabled: true, timeoutMs: 60 * 1000 })
  const now = Date.now()
  for (let i = 0; i < 200; i++) await store.runs.create({ runId: 'mine-' + i, jobId: job.id, trigger: 'cron', status: 'success', createdAt: now, updatedAt: now })
  for (let i = 0; i < 50; i++) await store.runs.create({ runId: 'other-' + i, jobId: other.id, trigger: 'cron', status: 'success', createdAt: now, updatedAt: now })
  // When 写入一条新记录(达上限)
  const created = await store.runs.create({ runId: 'new-1', jobId: job.id, trigger: 'manual', status: 'queued', logFile: job.id + '/new-1.log' })
  // Then 该任务仍为 200 条:最旧一条被裁掉,新记录在列,其他任务记录不受影响
  const mine = store.runs.list(job.id)
  assert.equal(mine.length, 200)
  assert.equal(mine.some((row) => row.runId === created.runId), true)
  assert.equal(mine.some((row) => row.runId === 'mine-0'), false, '最旧记录应被裁剪')
  assert.equal(mine.some((row) => row.runId === 'mine-1'), true)
  assert.equal(store.runs.list(other.id).length, 50)
})

test('Issue19: 分片按大小封口与冷热分层(热分片写、冷分片只读,裁剪删空分片)', async (t) => {
  // Given 单条较大记录,填满多个分片
  const dir = await mkdtemp(join(tmpdir(), 'cron-board-issue19d-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const store = await createStore({ dir })
  const job = await store.jobs.create({ name: 'big', kind: 'shell', command: 'x', schedule: '* * * * *', enabled: true, timeoutMs: 1000 })
  const { readdir, stat } = await import('node:fs/promises')
  const jobDir = join(dir, 'runs', job.id)
  const payload = 'x'.repeat(4000)
  for (let i = 0; i < 30; i++) {
    await store.runs.create({ runId: 'r' + i, jobId: job.id, trigger: 'cron', status: 'success', message: payload, createdAt: 1000 + i, updatedAt: 1000 + i })
  }
  const shardFiles = (await readdir(jobDir)).filter((name) => name.startsWith('shard-'))
  assert.ok(shardFiles.length >= 3, '大记录应按大小封口为多个分片,实际 ' + shardFiles.length)
  for (const name of shardFiles) {
    const size = (await stat(join(jobDir, name))).size
    assert.ok(size <= 32 * 1024 + 64 * 1024, '单分片文件应受大小阈值约束,实际 ' + size)
  }
  // When 更新热分片中的记录(running/终态):只重写热分片文件
  const beforeStats = await Promise.all(shardFiles.map(async (name) => [name, (await stat(join(jobDir, name))).mtimeMs]))
  await new Promise((resolve) => setTimeout(resolve, 30))
  await store.runs.update('r29', { status: 'running' })
  const afterStats = await Promise.all(shardFiles.map(async (name) => [name, (await stat(join(jobDir, name))).mtimeMs]))
  const changed = afterStats.filter(([name, mtime]) => beforeStats.find(([n]) => n === name)[1] !== mtime).map(([name]) => name)
  assert.equal(changed.length, 1, '更新热分片记录只应重写一个分片,实际改动了 ' + changed.join(','))
  assert.equal(store.runs.get('r29').status, 'running')
  // Then 重启重开:分片按名字拼接,顺序与数据一致
  const reopened = await createStore({ dir })
  assert.deepEqual(reopened.runs.list(job.id).map((row) => row.runId), Array.from({ length: 30 }, (_, i) => 'r' + i))
  assert.equal(reopened.runs.get('r29').status, 'running')
})

test('Issue19: 写入中途进程退出,tmp 不污染分片主文件(原子替换语义保持)', async (t) => {
  // Given 未写完的 shard-000001.json.tmp 残留在任务目录(模拟写 tmp 时进程被杀)
  const dir = await mkdtemp(join(tmpdir(), 'cron-board-issue19c-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const first = await createStore({ dir })
  const job = await first.jobs.create({ name: 'j', kind: 'shell', command: 'x', schedule: '* * * * *', enabled: true, timeoutMs: 1000 })
  await first.runs.create({ runId: 'good', jobId: job.id, trigger: 'manual', status: 'success', logFile: 'a' })
  await first.flush()
  const { readFile, writeFile } = await import('node:fs/promises')
  const shard = join(dir, 'runs', job.id, 'shard-000001.json')
  const good = await readFile(shard, 'utf8')
  await writeFile(shard + '.tmp', '{"broken":', 'utf8')
  // When 重启加载
  const reopened = await createStore({ dir })
  // Then 主分片完好(未受 tmp 污染),数据完整可读
  assert.equal(reopened.runs.get('good').status, 'success')
  assert.equal(await readFile(shard, 'utf8'), good)
})

test('Issue19: 旧单文件 runs.json 一次性迁移为分片并改名 .bak(校验失败保留原文件)', async (t) => {
  // Given 旧数据目录:jobs.json 与 runs.json(数组)
  const dir = await mkdtemp(join(tmpdir(), 'cron-board-migrate-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const { readFile, writeFile, readdir, stat } = await import('node:fs/promises')
  const first = await createStore({ dir })
  const job = await first.jobs.create({ name: 'm', kind: 'shell', command: 'x', schedule: '* * * * *', enabled: true, timeoutMs: 1000 })
  const legacy = [
    { runId: 'old-1', jobId: job.id, trigger: 'cron', status: 'success', message: '旧记录', createdAt: 10, updatedAt: 10 },
    { runId: 'old-2', jobId: job.id, trigger: 'manual', status: 'fail', message: '旧失败', createdAt: 20, updatedAt: 20 },
  ]
  await writeFile(join(dir, 'runs.json'), JSON.stringify(legacy), 'utf8')
  // When 重启加载
  const reopened = await createStore({ dir })
  // Then 历史迁入分片目录,读接口一致;旧文件改名 .bak 保留
  assert.deepEqual(reopened.runs.list(job.id).map((row) => row.runId), ['old-1', 'old-2'])
  assert.equal(reopened.runs.get('old-1').message, '旧记录')
  const top = await readdir(dir)
  assert.equal(top.includes('runs.json'), false)
  assert.ok(top.includes('runs.json.bak'), '旧 runs.json 应改名保留')
  assert.equal(await readFile(join(dir, 'runs.json.bak'), 'utf8'), JSON.stringify(legacy))
  const shards = (await readdir(join(dir, 'runs', job.id))).filter((name) => name.startsWith('shard-'))
  assert.ok(shards.length >= 1)
  assert.ok((await stat(join(dir, 'runs', job.id, shards[0]))).size > 0)
})

test('Issue19: 导入导出与校验(导出为分片全量等价数组;校验失败不落盘)', async (t) => {
  // Given 分片存储中有两条记录
  const { dir, store } = await makeStore(t)
  const job = await store.jobs.create({ name: 'e', kind: 'shell', command: 'x', schedule: '* * * * *', enabled: true, timeoutMs: 1000 })
  await store.runs.create({ runId: 'e1', jobId: job.id, trigger: 'cron', status: 'success', createdAt: 1, updatedAt: 2 })
  await store.runs.create({ runId: 'e2', jobId: job.id, trigger: 'manual', status: 'fail', createdAt: 3, updatedAt: 4 })
  // When 导出
  const exported = JSON.parse(await store.exportRunsJson())
  // Then 与全量记录逐项等价
  assert.deepEqual(exported.map((row) => row.runId), ['e1', 'e2'])
  // When 校验非法输入
  assert.equal(store.validateRunsJson('not json').ok, false)
  assert.equal(store.validateRunsJson(JSON.stringify([{ jobId: 'j' }])).ok, false)
  const rejected = await store.importRunsJson('not json')
  assert.equal(rejected.ok, false)
  assert.equal(rejected.imported, 0)
  assert.equal(store.runs.list(job.id).length, 2, '校验失败不得落盘')
  // When 导入新记录(追加)与 replace 导入
  const appended = await store.importRunsJson(JSON.stringify([{ runId: 'e3', jobId: job.id, trigger: 'cron', status: 'success', createdAt: 5, updatedAt: 5 }]))
  assert.equal(appended.ok, true)
  assert.deepEqual(store.runs.list(job.id).map((row) => row.runId), ['e1', 'e2', 'e3'])
  const replaced = await store.importRunsJson(JSON.stringify([{ runId: 'z1', jobId: job.id, trigger: 'cron', status: 'success', createdAt: 9, updatedAt: 9 }]), { replace: true })
  assert.equal(replaced.ok, true)
  assert.deepEqual(store.runs.list(job.id).map((row) => row.runId), ['z1'])
})

test('Issue19: 删除任务连带删除 runs/<jobId>/ 目录(整目录清理)', async (t) => {
  // Given 任务有运行历史
  const { dir, store } = await makeStore(t)
  const { stat } = await import('node:fs/promises')
  const job = await store.jobs.create({ name: 'rm', kind: 'shell', command: 'x', schedule: '* * * * *', enabled: true, timeoutMs: 1000 })
  await store.runs.create({ runId: 'x1', jobId: job.id, trigger: 'cron', status: 'success' })
  assert.ok((await stat(join(dir, 'runs', job.id))).isDirectory())
  // When 删除任务
  await store.jobs.remove(job.id)
  // Then 运行历史目录整删,读接口为空
  await assert.rejects(() => stat(join(dir, 'runs', job.id)), /ENOENT/)
  assert.deepEqual(store.runs.list(job.id), [])
})
