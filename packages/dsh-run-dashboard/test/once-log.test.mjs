import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough, Readable, Writable } from 'node:stream'
import { test } from 'node:test'
import { promisify } from 'node:util'

import { createService } from '../src/lib/service.mjs'
import { createDeepSearch } from '../src/lib/deep-search.mjs'
import { ONCE_OUTPUT_LIMIT_BYTES } from '../src/lib/once.mjs'
import { createRouter } from '../src/routes.mjs'
import { createFakeSubprocess } from './helpers/subprocess.mjs'

async function fixture(t, spawnProcess, root = null) {
  const dataDir = root ?? await mkdtemp(join(tmpdir(), 'rd-once-'))
  const workspace = join(dataDir, 'project')
  await mkdir(workspace, { recursive: true })
  const fake = createFakeSubprocess()
  const deepSearch = createDeepSearch({
    lookup: id => service.recordOf(id), corrupted: () => false, deletedOf: id => service.removedAsCleared(id),
    logPathOf: record => service.logPathOf(record), limitBytes: () => ONCE_OUTPUT_LIMIT_BYTES,
    windowOf: record => service.windowOf(record), windowOfResolved: (...args) => service.windowOfResolved(...args),
  })
  const service = createService({ dataDir, deepSearch, spawnProcess: spawnProcess ?? (spec => fake.spawn(spec)) })
  t.after(async () => {
    await service.shutdown()
    if (!root) await rm(dataDir, { recursive: true, force: true, maxRetries: 3 })
  })
  await service.init()
  const router = createRouter({
    getService: async () => service,
    store: { read: async () => ({ ok: true, configs: [], groups: [] }) },
    resolver: { resolve: async ({ workspaceId }) => ({ ok: true, workspace: workspaceId === 'ws' ? workspace : dataDir }) },
  })
  const request = async (url, { workspaceId = 'ws', method = 'GET', body } = {}) => {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      url, method, headers: workspaceId ? { 'x-dsh-workspace-id': workspaceId } : {},
    })
    const chunks = []
    const res = new Writable({ write(chunk, _, next) { chunks.push(chunk); next() } })
    res.writeHead = (status, headers) => { res.status = status; res.headers = headers }
    await router.handle(req, res)
    const bytes = Buffer.concat(chunks)
    if (res.headers['content-type'].startsWith('text/plain')) return { bytes, headers: res.headers }
    const payload = JSON.parse(bytes)
    Object.defineProperty(payload, 'status', { value: res.status, enumerable: false })
    return payload
  }
  const run = (action, args, ws = workspace) => service.runAction(action, args, { workspace: ws, workspaceScoped: true })
  const exec = script => run('exec', { configuration: {
    command: process.execPath, args: ['-e', script], options: { env: { PRIVATE_ONCE: 'never-expose-this' } },
  } })
  return { service, workspace, dataDir, request, run, exec }
}

test('路由:非法百分号路径按 4xx 拒绝,不落成 500', async t => {
  const { request } = await fixture(t)
  const res = await request('/runs/%E0%A4%A/log')
  assert.equal(res.status, 400)
  assert.equal(res.code, 'route/invalid-path')
})

test('常驻日志原文按运行编号和所属工作区读取，不接受待清空旧内容', async t => {
  const { service, workspace, request } = await fixture(t)
  const record = { runId: 'persistent', configId: 'app', state: 'exited', runSeq: 1, workspace, cleared: true }
  service.store.replace(record)
  const path = service.logPathOf(record)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, '<html>脚本应当作为文本</html>\n')
  const url = '/runs/persistent/raw?workspaceId='
  const raw = await request(url + 'ws', { workspaceId: null })
  assert.equal(raw.bytes?.toString(), '<html>脚本应当作为文本</html>\n')
  assert.equal(raw.headers['x-content-type-options'], 'nosniff')
  assert.equal((await request(url + 'other')).reason, 'workspace-mismatch')
  service.store.update(record.runId, { cleared: false })
  assert.equal((await request(url + 'ws')).reason, 'not-cleared')
})

test('面板放弃确认只接受显式布尔确认，拒绝时保持未确认记录', async t => {
  const { service, workspace, request } = await fixture(t)
  const runId = 'orphan'
  service.store.replace({ runId, configId: 'api', workspace, state: 'stop-unconfirmed-live', runSeq: 1 })
  const abandon = body => request(`/runs/${runId}/abandon`, { method: 'POST', body })
  for (const body of [{}, { confirm: 'true' }, { confirm: false }]) {
    assert.equal((await abandon(body)).reason, 'confirm-required')
    assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live')
  }
  assert.equal((await abandon({ confirm: true })).ok, true)
  assert.equal(service.recordOf(runId).state, 'failed-exit')
})

test('一次性命令：输出在运行时可读；结束后确认清理，临时行、组、日志一起消失', { timeout: 15_000 }, async t => {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const { promise: done, resolve: exit } = Promise.withResolvers()
  const { service, request, exec, dataDir, workspace, run } = await fixture(t, () => ({ stdout, stderr, done }))
  const frames = []
  const started = Promise.withResolvers()
  const output = Promise.withResolvers()
  service.frames.subscribe({ deliver(frame) {
    frames.push(frame)
    if (frame.state === 'running') started.resolve(frame.runId)
    if (frame.kind === 'output') output.resolve(frame)
  } })
  const pending = exec('0')
  t.after(() => { stdout.end(); stderr.end(); exit({ exitCode: 0 }) })
  const runId = await started.promise
  stdout.write('测试\n')
  assert.equal((await output.promise).text, '测试\n')
  const path = `/runs/${encodeURIComponent(runId)}`
  const page = await request(`${path}/log`)
  assert.equal(page.lines[0].text, '测试')
  const confirm = { method: 'DELETE', body: { confirm: true } }
  assert.equal((await request(path, confirm)).reason, 'not-clearable')
  const { configs: [row] } = await request('/scan?once=1')
  assert.equal(row.onceRun.runId, runId)
  assert.equal(row.onceRun.state, 'running')
  assert.equal(row.onceRun.workspace, workspace)
  assert.ok(!JSON.stringify(row).includes('never-expose-this'))
  stderr.end('warn\n')
  stdout.end()
  exit({ exitCode: 3 })
  const result = await pending
  assert.equal(result.runId, runId)
  assert.equal(result.exitCode, 3)
  const view = await request('/runs')
  assert.deepEqual(view.runs, [])
  assert.equal(view.once.configs[0].onceRun.state, 'failed-exit')
  assert.equal(view.once.configs[0].onceRun.exitCode, 3)
  assert.deepEqual((await request('/scan')).configs, view.once.configs)
  assert.equal((await request('/runs', { workspaceId: null })).once, undefined)
  assert.deepEqual((await request('/runs', { workspaceId: 'other' })).once.configs, [])
  assert.deepEqual(service.store.all(), [])
  assert.deepEqual(await readdir(workspace), [])
  assert.equal(await readFile(row.onceRun.logPath, 'utf8'), '测试\nwarn\n')
  const more = await run('log', { runId, runSeq: page.runSeq, afterByte: page.nextByte })
  assert.equal(more.lines[0].text, 'warn')
  for (const action of ['log', 'run.clear']) {
    const args = action === 'log' ? { runId } : { runId, confirm: true }
    assert.equal((await run(action, args, dataDir)).reason, 'workspace-mismatch')
  }
  for (const url of [`${path}/log`, `${path}/search`, `/events?runId=${encodeURIComponent(runId)}&workspaceId=other`, path]) {
    const options = url === path ? confirm : url.endsWith('/search') ? { method: 'POST', body: { pattern: 'warn' } } : {}
    assert.equal((await request(url, { ...options, workspaceId: 'other' })).reason, 'workspace-mismatch')
  }
  assert.equal((await request(path, { method: 'DELETE' })).reason, 'confirm-required')
  assert.equal((await request(path, confirm)).ok, true)
  assert.equal((await request(`${path}/log`)).code, 'log/deleted')
  assert.deepEqual((await request('/runs')).once, { workspace, configs: [], groups: [] })
  assert.equal(service.logWindows.peek(runId), null)
  assert.equal(frames.at(-1).reason, 'cleared')
  assert.ok(!JSON.stringify(frames).includes('never-expose-this'))
  await assert.rejects(access(row.onceRun.logPath), { code: 'ENOENT' })
})

test('15 临时命令的文件截短后先写，保留的前缀仍可续读', { timeout: 15000 }, async t => {
  const stdout = new PassThrough()
  const { promise: done, resolve: exit } = Promise.withResolvers()
  const { service, exec, request } = await fixture(t, () => ({ stdout, done }))
  const first = Promise.withResolvers(), second = Promise.withResolvers(), ready = Promise.withResolvers()
  service.frames.subscribe({ deliver(frame) {
    if (frame.state === 'running') ready.resolve(frame.runId)
    if (frame.kind === 'output') (frame.text === 'C\n' ? second : first).resolve(frame)
  } })
  const pending = exec('0')
  try {
    const runId = await ready.promise
    stdout.write('A\nB\n')
    const frame = await first.promise
    await truncate(service.recordOf(runId).logPath, 2)
    stdout.write('C\n')
    await second.promise
    const page = await request(`/runs/${encodeURIComponent(runId)}/log?afterByte=0&runSeq=${frame.runSeq}`)
    assert.deepEqual(page.lines.map(line => line.text), ['A', 'C'])
    assert.notEqual(page.lossy, true)
  } finally { stdout.end(); exit({ exitCode: 0 }); await pending }
})

test('15 临时命令在截短采样时写入最后一行并退出，重读不丢最后一行', { timeout: 15000 }, async t => {
  const stdout = new PassThrough()
  const { promise: done, resolve: exit } = Promise.withResolvers()
  const { service, exec, request } = await fixture(t, () => ({ stdout, done }))
  const first = Promise.withResolvers()
  service.frames.subscribe({ deliver(frame) { if (frame.kind === 'output') first.resolve(frame) } })
  const pending = exec('0')
  try {
    stdout.write('A\nB\n')
    const { runId } = await first.promise
    const record = service.recordOf(runId)
    await truncate(record.logPath, 2)
    const open = record.openReader
    t.mock.method(record, 'openReader', async () => {
      const reader = await open()
      const stat = reader.handle.stat.bind(reader.handle)
      t.mock.method(reader.handle, 'stat', async options => {
        const snapshot = await stat(options)
        stdout.end('C\n')
        exit({ exitCode: 0 })
        return snapshot
      }, { times: 1 })
      return reader
    }, { times: 1 })
    const path = `/runs/${encodeURIComponent(runId)}/log`
    assert.equal((await request(path)).totalBytes, 2)
    await pending
    assert.deepEqual((await request(path)).lines.map(line => line.text), ['A', 'C'])
  } finally { stdout.end(); exit({ exitCode: 0 }); await pending }
})

test('慢连接跨终态不漏积压前缀，结束后重连从磁盘续读', { timeout: 15_000 }, async t => {
  const stdout = new PassThrough()
  const { promise: done, resolve: exit } = Promise.withResolvers()
  const { service, exec } = await fixture(t, () => ({ stdout, done }))
  const started = Promise.withResolvers()
  service.frames.subscribe({ deliver: frame => started.resolve(frame.runId) })
  const pending = exec('0')
  const runId = await started.promise
  const listen = async (at, block) => {
    const res = new EventEmitter()
    const output = []
    res.writeHead = res.end = () => {}
    res.write = wire => {
      if (!wire.startsWith('data:')) return true
      const frame = JSON.parse(wire.split('\n')[0].slice('data:'.length))
      if (frame.kind === 'output') output.push(frame.text)
      return !block || output.length !== 1
    }
    const url = { searchParams: new URLSearchParams({ runId, at, seq: 1, clientId: 'panel' }) }
    await service.subscribeFrames({ res, req: new EventEmitter(), url })
    return { res, output }
  }
  const slow = await listen(0, true)
  const chunk = Buffer.alloc(64 * 1024, 'x')
  const count = 8
  for (let i = 0; i < count; i++) stdout.write(chunk)
  stdout.end('汉字')
  exit({ exitCode: 0 })
  await pending
  slow.res.emit('drain')
  const total = count * chunk.length
  assert.equal(slow.output.join('').length, total + 2)
  assert.equal(service.logWindows.peek(runId).slice(0, total).length, 0)
  assert.equal((await listen(total + 1, false)).output.join(''), '汉字')
  // 文件标识可能复用；即使窗口仍记得原标识，文件归属复核失败也不能按路径重开。
  service.recordOf(runId).openReader = async () => ({ ok: false, detail: 'file-missing' })
  assert.equal((await listen(total, false)).output.length, 0)
})

test('持久运行库损坏不锁死临时任务，已排队的读取不能复活已清理窗口', async t => {
  const { service, run, exec } = await fixture(t)
  service.store.isCorrupted = () => true
  const { runId } = await exec('console.log(42)')
  assert.equal((await run('log', { runId })).lines[0].text, '42')
  const record = service.recordOf(runId)
  const hold = Promise.withResolvers()
  const reading = service.logWindows.resolve(record, () => hold.promise)
  const queued = service.logWindows.resolve(record)
  try {
    assert.ok((await run('run.clear', { runId, confirm: true })).ok)
  } finally {
    hold.resolve()
  }
  await Promise.all([reading, queued])
  assert.equal(service.logWindows.peek(runId), null)
})

test('临时日志深搜：同面板切工作区也不能翻页、读上下文或释放原快照', async t => {
  const { exec, request, run } = await fixture(t)
  const { runId } = await exec('console.log(42)')
  const post = (url, body, workspaceId = 'ws') => request(url, { method: 'POST', body, workspaceId })
  const search = await post(`/runs/${encodeURIComponent(runId)}/search`, {
    pattern: '42', caseSensitive: false, wholeWord: false, regex: false,
  })
  assert.ok(search.snapshotId, JSON.stringify(search))
  for (const [path, params] of [['page', { page: 1 }], ['context', { matchIndex: 1 }], ['release', {}]]) {
    const url = `/search/${path}`
    const body = { snapshotId: search.snapshotId, ...params }
    assert.equal((await post(url, body, 'other')).reason, 'workspace-mismatch')
    assert.equal((await post(url, body)).ok, true)
  }
  await run('run.clear', { runId, confirm: true })
  assert.equal((await post('/search/page', { snapshotId: search.snapshotId, page: 1 })).code, 'log/deleted')
})

test('临时日志原始文件：浏览器带工作区读取完整字节，拒绝异区、路径替换和已清理的 ID', async t => {
  const { exec, request, run } = await fixture(t)
  const { runId } = await exec('process.stdout.write("<html>raw</html>")')
  const raw = `/runs/${encodeURIComponent(runId)}/raw`
  const view = () => request(`${raw}?workspaceId=ws`, { workspaceId: null })
  const { bytes, headers } = await view()
  assert.equal(bytes?.toString(), '<html>raw</html>')
  assert.equal(headers['x-content-type-options'], 'nosniff')
  assert.equal(headers['cache-control'], 'no-store')
  assert.equal((await request(`${raw}?workspaceId=other`)).reason, 'workspace-mismatch')
  const { logPath } = (await request('/scan')).configs[0].onceRun
  const backup = `${logPath}.original`
  await rename(logPath, backup)
  await writeFile(logPath, 'not a log')
  assert.equal((await view()).code, 'log/unreadable')
  assert.equal((await run('log', { runId })).code, 'log/unreadable')
  await rm(logPath)
  await rename(backup, logPath)
  assert.equal((await run('run.clear', { runId, confirm: true })).ok, true)
  assert.equal((await view()).code, 'run/not-found')
})

test('一次性命令：真实子进程的原始日志不随工具回包截断，删除失败保留并允许重试', async t => {
  const { exec, run, request, service } = await fixture(t)
  const result = await exec(`process.stdout.write('first\\n' + 'x'.repeat(${ONCE_OUTPUT_LIMIT_BYTES}) + '\\nlast\\n')`)
  assert.equal(result.stdoutTruncated, true)
  const { configs: [row] } = await request('/scan')
  assert.ok(row.onceRun, '临时配置必须关联运行摘要')
  const { logPath, runId } = row.onceRun
  assert.equal(service.logWindows.peek(runId)?.slice(0, result.stdoutBytes).length ?? 0, 0, '结束后不让每条命令常驻一份输出缓存')
  assert.equal((await run('log', { runId })).totalBytes, result.stdoutBytes)
  assert.equal(await readFile(logPath, 'utf8'), `first\n${'x'.repeat(ONCE_OUTPUT_LIMIT_BYTES)}\nlast\n`)
  assert.equal((await run('run.clear', { runId })).reason, 'confirm-required')
  const backup = `${logPath}.saved`
  await rename(logPath, backup)
  await mkdir(logPath)
  const clear = () => run('run.clear', { runId, confirm: true })
  assert.equal((await clear()).reason, 'log-remove-failed')
  assert.equal((await request('/scan')).configs[0].configId, runId)
  await rm(logPath, { recursive: true })
  await rename(backup, logPath)
  assert.equal((await clear()).ok, true)
  assert.deepEqual((await request('/scan')).configs, [])
  await assert.rejects(access(logPath), { code: 'ENOENT' })
})

test('异常退出后同一数据目录启动新宿主：刷新和重连均无旧任务，旧文件已删除，旧 ID 不能清新任务', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rd-reopen-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const workspace = join(root, 'project')
  await mkdir(workspace)
  const keep = join(root, 'saved.log')
  await writeFile(keep, 'keep')
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import { createService } from ${JSON.stringify(new URL('../src/lib/service.mjs', import.meta.url).href)}
    import { createFakeSubprocess } from ${JSON.stringify(new URL('./helpers/subprocess.mjs', import.meta.url).href)}
    const [dataDir, workspace] = process.argv.slice(1)
    const fake = createFakeSubprocess()
    const service = createService({ dataDir, spawnProcess: spec => fake.spawn(spec) })
    await service.init()
    const configuration = { command: process.execPath, args: ['-e', 'console.log(42)'] }
    const result = await service.runAction('exec', { configuration }, { workspace })
    if (!result.ok) throw new Error(JSON.stringify(result))
    const row = service.withAgentTasks(workspace, [], []).configs[0]
    process.stdout.write(JSON.stringify(row), () => process.exit(0))
  `, root, workspace])
  const { onceRun } = JSON.parse(stdout)
  assert.ok(onceRun, '进程退出前应有临时日志')
  assert.equal((await readFile(onceRun.logPath, 'utf8')).trim(), '42')
  const { service, request, exec, run } = await fixture(t, undefined, root)
  await assert.rejects(access(onceRun.logPath), { code: 'ENOENT' })
  assert.deepEqual((await request('/scan')).configs, [])
  assert.deepEqual((await request('/runs')).once, { workspace, configs: [], groups: [] })
  const next = await exec('console.log(42)')
  assert.notEqual(next.runId, onceRun.runId)
  assert.equal((await run('run.clear', { runId: onceRun.runId, confirm: true })).code, 'run/not-found')
  const current = (await request('/scan')).configs[0].onceRun
  assert.equal(current.runId, next.runId)
  await access(current.logPath)
  await service.shutdown()
  await assert.rejects(access(current.logPath), { code: 'ENOENT' })
  assert.equal(await readFile(keep, 'utf8'), 'keep')
})
