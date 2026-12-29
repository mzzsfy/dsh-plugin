import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { SESSION_A, WS_A, config, loadPlugin, scanOf, sessionsState, workspacesState } from './helpers/panel-harness.mjs'

const queued = { runId: 'job', configId: 'app', workspace: WS_A.path, state: 'queued', runSeq: 1, cleared: false, queued: true }
const running = { ...queued, state: 'running', cleared: true, queued: false }
const exited = { ...running, state: 'exited', exitCode: 0 }
const missing = { ok: false, code: 'log/unreadable', reason: 'file-missing' }
const page = { ok: true, runId: 'job', runSeq: 1, cleared: true, totalLines: 1, totalBytes: 5,
  lines: [{ line: 1, byteStart: 0, text: 'dev!' }], firstLine: 1, firstLineByte: 0, nextByte: 5, atEnd: true, lossy: false }
const logPath = '/runs/job/log'

async function mount(t, { existing, read = () => page } = {}) {
  let current = existing
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A),
    routes: ({ path, method }) => {
      if (path === '/scan') return scanOf(WS_A.path, [config('app', 1), config('other', 2)], [], [])
      if (path === '/runs' && method === 'POST') {
        current = queued
        return { ok: true, ...current }
      }
      if (path === '/runs') return { ok: true, runs: current ? [current] : [] }
      if (path === logPath) return current.cleared === false ? missing : read()
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  const q = selector => plugin.document.querySelector(selector)
  await plugin.click(q('.rd-ball'))
  await plugin.click(q('.rd-row[data-config-id="app"]'))
  if (!existing) await plugin.click(q('.rd-row[data-config-id="app"] [data-action="run"]'))
  const stream = () => plugin.selectedSources().findLast(s => s.readyState !== 2)
  const deliver = frame => plugin.deliverRaw(stream(), 'message', { data: JSON.stringify(frame) })
  return {
    plugin, q, stream, deliver,
    reads: () => plugin.calls.filter(call => call.path === logPath),
    lines: () => [...plugin.document.querySelectorAll('.rd-log-text')].map(node => node.textContent),
    ready: async (record, via = 'global') => {
      current = record
      const frame = { kind: 'state', ...record }
      if (via === 'global') await plugin.emitFrame(frame)
      if (via === 'selected') await deliver(frame)
    },
    reconnect: async () => {
      const global = plugin.sources.find(source => !source.url.includes('runId='))
      await plugin.deliverRaw(global, 'error', {})
      await plugin.deliverRaw(global, 'open', {})
    },
  }
}

const output = { kind: 'output', runId: 'job', runSeq: 1, startByte: 0, endByte: 5, text: 'dev!\n' }

test('首次启动：排队不读尚不存在的文件，同代清空后读尾页并与实时帧去重，正常退出无误报', async t => {
  const { reads, ready, deliver, lines, q, stream } = await mount(t)
  const selected = stream()
  assert.ok(selected)
  assert.equal(reads().length, 0)
  await ready(running)
  assert.deepEqual(lines(), ['dev!'], '首读不依赖输出帧')
  await deliver(output)
  await ready(exited)
  assert.deepEqual(lines(), ['dev!'])
  assert.match(q('.rd-log-tail').textContent, /退出码 0/)
  assert.equal(q('.rd-log-error'), null)
  assert.equal(reads().length, 1)
  assert.equal(stream(), selected, '同代不换订阅')
})

test('全局状态迟到：选中订阅先确认同代清空，立即读尾页，全局补帧不重复读', async t => {
  const { ready, reads, lines } = await mount(t)
  await ready(running, 'selected')
  assert.deepEqual(lines(), ['dev!'])
  await ready(running)
  assert.equal(reads().length, 1)
})

test('输出先于状态：从有效帧确认文件已创建，合并首读期间到达的后续输出', async t => {
  const pending = Promise.withResolvers()
  const { plugin, ready, deliver, reads, lines, q } = await mount(t, { read: () => pending.promise })
  try {
    await ready(running, 'snapshot')
    await deliver(output)
    await deliver({ ...output, startByte: 5, endByte: 7, text: 'B\n' })
    await ready(exited)
    assert.equal(reads().length, 1)
  } finally {
    pending.resolve(page)
    await plugin.refresh()
  }
  assert.deepEqual(lines(), ['dev!', 'B'])
  assert.equal(q('.rd-log-error'), null)
})

test('排队断线：仍在排队不读；恢复时已同代退出，仅补读一次', async t => {
  const { ready, reads, lines, reconnect, q } = await mount(t)
  await reconnect()
  assert.equal(reads().length, 0)
  await ready(exited, 'snapshot')
  await reconnect()
  assert.deepEqual(lines(), ['dev!'])
  assert.equal(q('.rd-log-error'), null)
  assert.equal(reads().length, 1)
})

test('清空点前失败：保留失败原因，不把尚未创建的文件报成日志丢失', async t => {
  const { ready, reads, q } = await mount(t)
  await ready({ ...queued, state: 'failed-beforeRun', queued: false, failureStage: '清空点', failureDetail: '配置无效' })
  assert.match(q('.rd-log-tail').textContent, /配置无效/)
  assert.equal(q('.rd-log-error'), null)
  assert.equal(reads().length, 0)
})

test('旧快照未给出 cleared：仍读取尾页，以打开响应为准', async t => {
  const { cleared, ...existing } = exited
  const { lines, reads } = await mount(t, { existing })
  assert.deepEqual(lines(), ['dev!'])
  assert.equal(reads().length, 1)
})

test('日志一直缺失：旧快照不隐瞒错误，每次手动重试只读一次，不因同代状态或输出不断重试', async t => {
  const { cleared, ...existing } = running
  const { plugin, reads, ready, deliver, q } = await mount(t, { existing, read: () => missing })
  assert.match(q('.rd-log-error')?.textContent ?? '', /日志文件/)
  await plugin.click(q('.rd-log-error button'))
  await ready(running)
  await deliver(output)
  await ready(exited)
  assert.equal(reads().length, 2)
  assert.equal(q('.rd-log-error button')?.disabled, false)
})

test('记录已清理：不对消失的记录再发重试请求', async t => {
  const { q, reads } = await mount(t, { existing: exited, read: () => ({ ok: false, code: 'log/deleted' }) })
  assert.equal(q('.rd-log-error button'), null)
  assert.equal(reads().length, 1)
})

test('首读失败后手动重试：同代文件落后于实时输出，不丢失已显示行和在途帧，也不回退续传位置', async t => {
  const pending = Promise.withResolvers()
  let result = missing
  const { plugin, reads, lines, q, deliver } = await mount(t, { existing: running, read: () => result })
  await deliver(output)
  await deliver({ ...output, startByte: 5, endByte: 7, text: 'B\n' })
  assert.deepEqual(lines(), ['dev!', 'B'])
  result = pending.promise
  try {
    await plugin.click(q('.rd-log-error button'))
    await deliver({ ...output, startByte: 7, endByte: 9, text: 'C\n' })
  } finally {
    pending.resolve(page)
    await plugin.refresh()
  }
  assert.deepEqual(lines(), ['dev!', 'B', 'C'])
  await deliver({ ...output, startByte: 9, endByte: 11, text: 'D\n' })
  assert.deepEqual(lines(), ['dev!', 'B', 'C', 'D'])
  assert.equal(q('.rd-log-error'), null)
  assert.equal(reads().length, 2)
})

test('重连失败后手动重试：同代文件已短于上次确认长度，替换旧区间，从新末尾继续接帧', async t => {
  let result = page
  const { plugin, q, reads, lines, reconnect, deliver } = await mount(t, { existing: running, read: () => result })
  assert.deepEqual(lines(), ['dev!'])
  result = missing
  await reconnect()
  assert.deepEqual(lines(), ['dev!'])
  result = { ...page, totalBytes: 2, nextByte: 2, lines: [{ line: 1, byteStart: 0, text: 'A' }] }
  await plugin.click(q('.rd-log-error button'))
  await deliver({ ...output, startByte: 2, endByte: 4, text: 'B\n' })
  assert.deepEqual(lines(), ['A', 'B'])
  assert.equal(q('.rd-log-error'), null)
  assert.equal(reads().length, 3)
})

test('首读请求异常：在途实时输出仍可见，手动重试成功后清除错误', async t => {
  const pending = Promise.withResolvers()
  let result = pending.promise
  const { plugin, q, reads, lines, deliver } = await mount(t, { existing: running, read: () => result })
  await deliver(output)
  pending.reject(new Error('network unavailable'))
  await plugin.refresh()
  assert.deepEqual(lines(), ['dev!'])
  assert.match(q('.rd-log-error[role="alert"]')?.textContent ?? '', /network unavailable/)
  result = page
  await plugin.click(q('.rd-log-error button'))
  assert.deepEqual(lines(), ['dev!'])
  assert.equal(q('.rd-log-error'), null)
  assert.equal(reads().length, 2)
})

for (const success of [true, false]) test(`手动重试${success ? '成功' : '失败'}：保留结束前已接收的在途输出，拒绝结束后的迟到帧`, async t => {
  const pending = Promise.withResolvers()
  let result = missing
  const { plugin, q, lines, deliver } = await mount(t, { existing: { ...running, state: 'stop-unconfirmed-live' }, read: () => result })
  await deliver(output)
  result = pending.promise
  await plugin.click(q('.rd-log-error button'))
  await deliver({ ...output, startByte: 5, endByte: 7, text: 'B\n' })
  await deliver({ kind: 'end', reason: 'abandoned', runId: 'job', runSeq: 1 })
  await deliver({ ...output, startByte: 7, endByte: 9, text: 'C\n' })
  pending.resolve(success ? page : missing)
  await plugin.refresh()
  await deliver({ ...output, startByte: 7, endByte: 9, text: 'D\n' })
  assert.deepEqual(lines(), ['dev!', 'B'])
  assert.equal(!!q('.rd-log-error'), !success)
})

test('首读权限不足：显示真实原因及等待期间的实时输出；重试后切行不接收迟到结果', async t => {
  const pending = Promise.withResolvers()
  let result = pending.promise
  const { plugin, q, lines, deliver, reads } = await mount(t, { existing: running, read: () => result })
  await deliver(output)
  pending.resolve({ ok: false, code: 'log/unreadable', reason: 'permission-denied' })
  await plugin.refresh()
  assert.deepEqual(lines(), ['dev!'])
  assert.match(q('.rd-log-error[role="alert"]')?.textContent ?? '', /权限/)
  const late = Promise.withResolvers()
  result = late.promise
  try {
    await plugin.click(q('.rd-log-error button'))
    assert.equal(reads().length, 2)
    await plugin.click(q('.rd-row[data-config-id="other"]'))
  } finally {
    late.resolve(page)
    await plugin.refresh()
  }
  assert.deepEqual(lines(), [])
  assert.equal(q('.rd-log-error'), null)
})

test('清空后确实丢失：即使有输出也保留错误；不随状态帧重试，手动重读单飞且不重复运行', async t => {
  const pending = Promise.withResolvers()
  let result = missing
  const { plugin, reads, ready, deliver, lines, q } = await mount(t, { read: () => result })
  await ready(running)
  await deliver(output)
  await ready(running)
  await ready(exited)
  assert.deepEqual(lines(), ['dev!'])
  assert.match(q('.rd-log-error')?.textContent ?? '', /读取失败/)
  assert.equal(reads().length, 1)
  const retry = q('.rd-log-error button')
  assert.ok(retry)
  result = pending.promise
  try {
    await plugin.click(retry)
    assert.equal(retry.disabled, true)
    await plugin.click(retry)
    assert.equal(reads().length, 2)
    assert.deepEqual(lines(), ['dev!'])
  } finally {
    pending.resolve(page)
    await plugin.refresh()
  }
  assert.equal(q('.rd-log-error'), null)
  assert.deepEqual(lines(), ['dev!'])
  assert.equal(plugin.calls.filter(call => call.method === 'POST' && call.path === '/runs').length, 1)
})
