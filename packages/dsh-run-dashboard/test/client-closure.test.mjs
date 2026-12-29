import { test } from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PAGE_BYTE_BUDGET, readAfterByte, readTailPage, splitLines } from '../src/lib/log-reader.mjs'
import assert from './helpers/dom-assert.mjs'
import {
  SESSION_A, SESSION_B, WS_A, WS_B, buttonByText, config, loadPlugin, logTextOf,
  scanOf, sessionsState, workspacesState,
} from './helpers/panel-harness.mjs'

const run = { runId: 'run-a', configId: 'a', workspace: WS_A.path, state: 'running', runSeq: 7, cleared: true }
const firstPage = { ok: true, ...run, lines: [{ line: 1, byteStart: 0, text: '起\n' }], nextByte: 4, atEnd: true }

async function panel(t, { runs = [], respond } = {}) {
  const configs = [config('a', 1000, { label: '甲', command: 'alpha' }), config('b', 2000, { label: '乙', command: 'beta' })]
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B),
    routes: call => {
      const result = respond?.(call, configs)
      if (result !== undefined) return result
      if (call.path === '/scan') return scanOf(WS_A.path, configs, [], [])
      if (call.path === '/runs') return { ok: true, runs }
      if (call.path === '/runs/run-a/log') return firstPage
      if (call.path === '/editor') return {
        ok: true, workspace: WS_A.path, configs, groups: [], writable: true, targets: [], sdks: [],
        revision: 1, base: { ledger: { configs }, tasks: [] },
      }
      if (call.path === '/editor/save') return { ok: true, configId: 'a', revision: 2, config: configs[0] }
      if (call.path === '/editor/recheck') return { ok: true, changed: true, ledger: { configs }, tasks: [] }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  const q = selector => plugin.document.querySelector(selector)
  const click = selector => plugin.click(q(selector))
  const edit = value => plugin.typeInto(q('[data-field="command"]'), value)
  const row = label => buttonByText(q('.rd-editor__left'), label)
  const writes = () => plugin.calls.filter(call => call.method !== 'GET')
  const dialog = () => q('.rd-editor [role="alertdialog"]')
  const decide = async action => {
    assert.ok(dialog(), '应先询问如何处理未保存的改动')
    const button = buttonByText(dialog(), action)
    assert.ok(button, action)
    await plugin.click(button)
  }
  await click('.rd-ball')
  return { plugin, q, click, edit, row, writes, dialog, decide }
}

test('P1-06 改甲后切乙，取消或 Esc 留在原稿，不写盘；放弃后切回不留旧稿', async t => {
  const { plugin, q, click, edit, row, writes, dialog, decide } = await panel(t)
  await click('[data-role="open-configs"]')
  await edit('changed')
  await plugin.click(row('乙'))
  assert.equal(q('[data-field="command"]').value, 'changed')
  assert.equal(plugin.document.activeElement, buttonByText(dialog(), '取消'))
  await decide('取消')
  assert.equal(row('甲').getAttribute('aria-pressed'), 'true')
  await plugin.contextMenu(row('乙'))
  assert.ok(dialog())
  assert.equal(q('.rd-editor__more-menu'), null)
  await plugin.keyDown(plugin.document.activeElement, 'Escape')
  assert.equal(dialog(), null)
  assert.equal(q('[data-field="command"]').value, 'changed')
  await plugin.click(row('乙'))
  await decide('放弃并切换')
  assert.equal(q('[data-field="command"]').value, 'beta')
  await plugin.click(row('甲'))
  assert.equal(q('[data-field="command"]').value, 'alpha')
  assert.deepEqual(writes(), [])
})

test('P1-06 保存并切换只提交甲；宿主切走仍在原工作区重取基准，乙用新基准保存', async t => {
  const base = { ledger: { revision: 2, configs: [{ configId: 'a' }, { configId: 'b' }] }, tasks: [{ label: '甲', command: 'saved' }] }
  let saved = false
  const { plugin, q, click, edit, row, writes, decide } = await panel(t, { respond: ({ path }, configs) => {
    if (path === '/editor/save') saved = true
    if (path === '/editor' && saved) return { ok: true, revision: 2, base, configs: [{ ...configs[0], command: 'saved' }, configs[1]] }
  } })
  await click('[data-role="open-configs"]')
  await edit('saved')
  await plugin.setSessions(sessionsState(SESSION_B))
  await plugin.click(row('乙'))
  const release = plugin.hold('/editor/save')
  await decide('保存并切换')
  assert.equal(q('[data-field="command"]').value, 'saved')
  assert.ok(q('[data-field="command"]').disabled)
  assert.equal(writes().length, 1)
  release()
  await plugin.refresh()
  assert.equal(q('[data-field="command"]').value, 'beta')
  assert.equal(q('[data-editor-action="scan"]').disabled, false)
  assert.deepEqual(plugin.calls.filter(c => c.path === '/editor').map(c => c.headers['x-dsh-workspace-id']), [WS_A.workspaceId, WS_A.workspaceId])
  await edit('next')
  await click('.rd-editor-save')
  const bodies = writes().map(c => JSON.parse(c.body))
  assert.deepEqual(bodies.map(b => [b.configuration.configId, b.configuration.command]), [['a', 'saved'], ['b', 'next']])
  assert.ok(bodies.every(body => !('order' in body.configuration)), '未编辑顺序不覆盖磁盘排序')
  assert.deepEqual(bodies[1].base, base)
  assert.ok(writes().every(c => c.headers['x-dsh-workspace-id'] === WS_A.workspaceId))
  assert.equal(q('.rd-editor'), null)
})

test('R-EDIT 保存并切换遇到外部改动，明确覆盖成功后仍切到原定配置并重读基准', async t => {
  const { plugin, q, click, edit, row, writes, decide } = await panel(t, { respond: ({ path, body }, configs) => {
    if (path !== '/editor/save') return
    const request = JSON.parse(body)
    if (!request.overwrite) return { ok: false, code: 'config/externally-modified' }
    configs[0] = { ...configs[0], command: request.configuration.command }
  } })
  await click('[data-role="open-configs"]')
  await edit('changed')
  await plugin.click(row('乙'))
  await decide('保存并切换')
  assert.equal(q('[data-field="command"]').value, 'changed')
  await click('[data-action="overwrite"]')
  assert.equal(q('[data-field="command"]')?.value, 'beta')
  assert.equal(plugin.calls.filter(c => c.path === '/editor').length, 2)
  assert.deepEqual(writes().map(c => c.path), ['/editor/save', '/editor/recheck', '/editor/save'])
})

test('P1-06 点击新建先处理甲，字段或网络失败留甲，再放弃进入空白；未落盘新稿也须确认离开', async t => {
  let attempts = 0
  const { plugin, q, click, edit, row, writes, decide } = await panel(t, { respond: ({ path }) => {
    if (path !== '/editor/save') return
    if (++attempts === 1) return { ok: false, code: 'config/invalid', parameter: 'command', reason: 'empty' }
    throw new Error('连接中断')
  } })
  await click('[data-role="open-configs"]')
  await edit('')
  await click('[data-editor-action="new"]')
  await decide('保存并切换')
  assert.ok(q('.rd-editor__field--invalid [data-field="command"]'))
  assert.equal(row('甲').getAttribute('aria-pressed'), 'true')
  await edit('again')
  await click('[data-editor-action="new"]')
  await decide('保存并切换')
  assert.equal(q('[data-field="command"]').value, 'again')
  assert.match(q('.rd-editor').textContent, /保存失败/)
  await click('[data-editor-action="new"]')
  await decide('放弃并切换')
  assert.equal(q('[data-field="label"]').value, '')
  assert.equal(q('.rd-editor__banner--error'), null)
  await edit('temporary')
  await plugin.click(row('乙'))
  await decide('放弃并切换')
  assert.equal(plugin.document.querySelectorAll('.rd-editor__row').length, 2)
  assert.equal(q('[data-field="command"]').value, 'beta')
  assert.equal(writes().length, 2)
})

test('P1-06 环境变量空占位不算改动，有值无名仍须处理草稿', async t => {
  const { plugin, q, click, row, dialog, decide } = await panel(t)
  await click('[data-role="open-configs"]')
  await plugin.typeInto(q('[data-env-key="0"]'), 'X')
  await plugin.typeInto(q('[data-env-key="0"]'), '')
  await plugin.click(row('乙'))
  assert.equal(dialog(), null)
  assert.equal(q('[data-field="command"]').value, 'beta')
  await plugin.typeInto(q('[data-env-value="0"]'), 'unfinished')
  await plugin.click(row('甲'))
  await decide('取消')
  assert.equal(q('[data-env-value="0"]').value, 'unfinished')
})

async function moveAfterB(plugin, row) {
  const drag = new Map()
  const dataTransfer = { setData: (key, value) => drag.set(key, value), getData: key => drag.get(key) }
  await plugin.React.act(async () => {
    for (const [label, type] of [['甲', 'dragstart'], ['乙', 'drop']]) {
      row(label).dispatchEvent(Object.assign(new plugin.dom.window.MouseEvent(type, { bubbles: true, clientY: 10 }), { dataTransfer }))
    }
  })
}

test('P1-06 拖动后再手填顺序，保存并切换以最后填写的数字为准', async t => {
  const { plugin, q, click, row, writes, decide } = await panel(t)
  await click('[data-role="open-configs"]')
  await moveAfterB(plugin, row)
  await plugin.typeInto(q('[data-field="order"]'), '600')
  await plugin.click(row('乙'))
  await decide('保存并切换')
  const { configuration, orders } = JSON.parse(writes()[0].body)
  assert.equal(configuration.configId, 'a')
  assert.deepEqual(orders, [{ configId: 'b', order: 1000 }, { configId: 'a', order: 600 }])
  assert.equal('order' in configuration, false, '同一配置不重复提交两处顺序')
})

test('P1-06 手填顺序后拖动，数字随拖动更新，切换不再询问已被替换的字段', async t => {
  const { plugin, q, click, row, writes, dialog } = await panel(t)
  await click('[data-role="open-configs"]')
  await plugin.typeInto(q('[data-field="order"]'), '600')
  await moveAfterB(plugin, row)
  assert.equal(q('[data-field="order"]').value, '2000')
  await plugin.click(row('乙'))
  assert.equal(dialog(), null)
  assert.equal(q('[data-field="order"]').value, '1000')
  await click('.rd-editor-save')
  assert.deepEqual(JSON.parse(writes()[0].body).orders, [{ configId: 'b', order: 1000 }, { configId: 'a', order: 2000 }])
})

test('P1-06 拖动后放弃手填的顺序，切回来仍是拖动值，保存也保留拖动', async t => {
  const { plugin, q, click, row, writes, decide } = await panel(t)
  await click('[data-role="open-configs"]')
  await moveAfterB(plugin, row)
  await plugin.typeInto(q('[data-field="order"]'), '600')
  await plugin.click(row('乙'))
  await decide('放弃并切换')
  await plugin.click(row('甲'))
  assert.equal(q('[data-field="order"]').value, '2000')
  assert.deepEqual(writes(), [])
  await click('.rd-editor-save')
  assert.deepEqual(JSON.parse(writes()[0].body).orders, [{ configId: 'b', order: 1000 }, { configId: 'a', order: 2000 }])
})

test('P1-06 改回原值与仅拖动排序时直接切换；窄屏放弃字段也保留排序待保存', async t => {
  const { plugin, q, click, edit, row, writes, dialog, decide } = await panel(t)
  await click('[data-role="open-configs"]')
  await edit('changed')
  await edit('alpha')
  assert.equal(q('[data-editor-action="scan"]').disabled, false)
  await moveAfterB(plugin, row)
  await plugin.click(row('乙'))
  assert.equal(dialog(), null)
  assert.equal(q('[data-field="command"]').value, 'beta')
  await edit('discarded')
  await plugin.React.act(async () => {
    const select = q('.rd-editor__switch')
    select.value = 'a'
    select.dispatchEvent(new plugin.dom.window.Event('change', { bubbles: true }))
  })
  await decide('放弃并切换')
  assert.equal(q('[data-editor-action="scan"]').disabled, true)
  await click('.rd-editor-save')
  assert.equal(writes().length, 1)
  assert.deepEqual(JSON.parse(writes()[0].body).orders, [{ configId: 'b', order: 1000 }, { configId: 'a', order: 2000 }])
})

test('P1-06 新建保存并切换到甲，重读失败不再以新建稿重复提交', async t => {
  let created = false
  const { plugin, q, click, edit, row, writes, decide } = await panel(t, { respond: ({ path }) => {
    if (path === '/editor/save') {
      created = true
      return { ok: true, revision: 2, configId: 'c', config: { configId: 'c', label: '丙', command: 'gamma' } }
    }
    if (path === '/editor' && created) return { ok: false, code: 'internal' }
  } })
  await click('[data-role="open-configs"]')
  await click('[data-editor-action="new"]')
  await plugin.typeInto(q('[data-field="label"]'), '丙')
  await edit('gamma')
  await plugin.click(row('甲'))
  await decide('保存并切换')
  assert.match(q('.rd-editor__banner').textContent, /已保存.*重新打开/)
  assert.equal(q('[data-field="command"]').value, 'gamma')
  assert.ok(q('.rd-editor-save').disabled)
  await plugin.click(row('乙'))
  assert.match(q('.rd-editor__banner')?.textContent ?? '', /已保存.*重新打开/)
  await click('.rd-editor-close')
  assert.deepEqual(writes().map(c => JSON.parse(c.body).mode), ['create'])
})

test('P1-06 保存并切换到新建，提交编辑的顺序字段，原配置只保留落盘的版本', async t => {
  const { plugin, q, click, edit, row, writes, decide } = await panel(t, { respond: ({ path }, configs) => {
    if (path === '/editor/save') configs[0] = { ...configs[0], order: 600, command: 'changed' }
  } })
  await click('[data-role="open-configs"]')
  await edit('changed')
  await plugin.typeInto(q('[data-field="order"]'), '600')
  await click('[data-editor-action="new"]')
  await decide('保存并切换')
  assert.equal(q('[data-field="command"]').value, '')
  assert.equal(JSON.parse(writes()[0].body).configuration.order, 600)
  await plugin.click(row('甲'))
  assert.equal(q('[data-field="command"]').value, 'changed')
  assert.equal(plugin.document.querySelectorAll('.rd-editor__row').length, 2)
})

for (const action of ['关闭', '保存']) {
  test(`P2-02 同工作区${action}不误报切换、不重置显示隐藏配置`, async t => {
    const { q, click } = await panel(t)
    await click('[data-role="show-hidden"]')
    assert.ok(q('[data-role="show-hidden"]').checked)
    await click('[data-role="open-configs"]')
    await click(action === '保存' ? '.rd-editor-save' : '.rd-editor-close')
    assert.equal(q('[data-role="reload"]').dataset.refreshHint, 'false')
    assert.ok(q('[data-role="show-hidden"]').checked)
  })
}

test('P2-02 宿主切走后关闭编辑器只重读绑定工作区，保留真实切换提示，回到原会话即消失', async t => {
  const { plugin, click, q } = await panel(t)
  await click('[data-role="open-configs"]')
  await plugin.setSessions(sessionsState(SESSION_B))
  const start = plugin.calls.length
  await click('.rd-editor-close')
  assert.deepEqual(plugin.calls.slice(start).filter(c => ['/scan', '/runs'].includes(c.path)).map(c => c.headers['x-dsh-workspace-id']), [WS_A.workspaceId, WS_A.workspaceId])
  assert.equal(q('[data-role="reload"]').dataset.refreshHint, 'true')
  assert.equal(q('.rd-workspace__title').textContent, WS_A.title)
  await plugin.setSessions(sessionsState(SESSION_A))
  assert.equal(q('[data-role="reload"]').dataset.refreshHint, 'false')
})

const output = (plugin, source, startByte, endByte, text) => plugin.deliverRaw(source, 'message', {
  data: JSON.stringify({ kind: 'output', runId: 'run-a', runSeq: 7, startByte, endByte, text }),
})

test('P2-01 首次读取与重放帧交错，跨过读取终点的帧仍显示未读部分', async t => {
  const { plugin, click } = await panel(t, { runs: [run] })
  const release = plugin.hold('/runs/run-a/log')
  await click('[data-run-id="run-a"]')
  await output(plugin, plugin.selectedSources()[0], 0, 8, '起\n续\n')
  release()
  await plugin.refresh()
  assert.equal(logTextOf(plugin.document), '起续')
})

for (const overwrite of [false, true]) {
  test(`P2-01 ${overwrite ? '覆盖' : '保存'}后同代选中日志继续接收且不重开流`, async t => {
    const { plugin, click } = await panel(t, { runs: [run], respond: ({ path, body }) => {
      if (overwrite && path === '/editor/save' && !JSON.parse(body).overwrite) return { ok: false, code: 'config/conflict' }
    } })
    await click('[data-run-id="run-a"]')
    const [source] = plugin.selectedSources()
    await click('[data-role="open-configs"]')
    await click('.rd-editor-save')
    if (overwrite) await click('.rd-editor [data-action="overwrite"]')
    await output(plugin, source, 4, 8, '续\n')
    assert.equal(logTextOf(plugin.document), '起续')
    assert.equal(plugin.selectedSources().length, 1)
  })
}

// 夹具用零延时定时器排空 React，故只接管有延迟的定时器。
function clock(t, plugin) {
  const timers = new Map()
  const { setTimeout, clearTimeout } = globalThis
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    if (!delay) return setTimeout(callback, delay, ...args)
    const id = Symbol()
    timers.set(id, { callback, delay })
    return id
  })
  t.mock.method(globalThis, 'clearTimeout', id => { if (!timers.delete(id)) clearTimeout(id) })
  return {
    pending: () => timers.size,
    async advance() {
      assert.equal(timers.size, 1, '恰有一次有界重试')
      const [[id, { callback, delay }]] = timers
      timers.delete(id)
      await plugin.React.act(async () => callback())
      return delay
    },
  }
}

test('P2-01 只断选中流：带同代最新字节重连，补回断点输出，重叠中文只接缺段，空闲无周期读取', async t => {
  let page = firstPage
  const { plugin, click } = await panel(t, { runs: [run], respond: ({ path }) => path.endsWith('/log') ? page : undefined })
  await click('[data-run-id="run-a"]')
  const [first] = plugin.selectedSources()
  await plugin.deliverRaw(first, 'open', {})
  await output(plugin, first, 4, 8, '前\n')
  const before = plugin.calls.length
  const timer = clock(t, plugin)
  await plugin.deliverRaw(first, 'error', {})
  assert.equal(first.readyState, 2)
  assert.equal(plugin.selectedSources().length, 1)
  assert.ok(await timer.advance() >= 1000)
  const [, second] = plugin.selectedSources()
  const params = new URL(second.url, 'http://host').searchParams
  assert.deepEqual(['runId', 'seq', 'at'].map(key => params.get(key)), ['run-a', '7', '8'])
  page = { ...firstPage, lines: [...firstPage.lines, { line: 2, byteStart: 4, text: '前\n' }, { line: 3, byteStart: 8, text: '断\n' }], nextByte: 12 }
  const release = plugin.hold('/runs/run-a/log')
  await plugin.deliverRaw(second, 'open', {})
  await output(plugin, second, 8, 16, '断\n后\n')
  release()
  await plugin.refresh()
  await output(plugin, second, 8, 16, '断\n后\n')
  assert.equal(logTextOf(plugin.document), '起前断后')
  assert.deepEqual(plugin.calls.slice(before).map(c => c.path), ['/runs/run-a/log'])
  assert.equal(timer.pending(), 0)
})

function logPage(text, start = 0) {
  const buffer = Buffer.from(text)
  const lines = splitLines(buffer).lines.slice(start).map(({ line, text, byteStart }) => ({ line, text, byteStart }))
  return { ...firstPage, lines, firstLine: lines[0]?.line ?? 1, firstLineByte: lines[0]?.byteStart ?? 0, nextByte: buffer.length }
}

const visibleRows = plugin => [...plugin.document.querySelectorAll('.rd-log .rd-log-text')].map(node => node.textContent)

test('P2-01 初读半行后继续写入且重连，重拉不能追加虚构的下一行', async t => {
  let page = logPage('foo')
  const { plugin, click } = await panel(t, { runs: [run], respond: ({ path }) => path.endsWith('/log') ? page : undefined })
  await click('[data-run-id="run-a"]')
  const [first] = plugin.selectedSources()
  await output(plugin, first, 3, 6, 'bar')
  const before = visibleRows(plugin)
  const timer = clock(t, plugin)
  await plugin.deliverRaw(first, 'error', {})
  await timer.advance()
  page = logPage('foobar')
  const second = plugin.selectedSources()[1]
  await plugin.deliverRaw(second, 'open', {})
  assert.deepEqual(visibleRows(plugin), ['foobar'])
  assert.deepEqual(before, ['foobar'])
  await output(plugin, second, 6, 10, '\nbaz')
  assert.deepEqual(visibleRows(plugin), ['foobar', 'baz'])
})

for (const initial of ['', 'foo', '先\r\nfoo', '先\r\n']) {
  test(`P2-01 已加载${initial ? JSON.stringify(initial) : '空页'}后断开，尾页之外的内容也按断点补回`, async t => {
    const from = Buffer.byteLength(initial.slice(0, initial.lastIndexOf('\n') + 1))
    const extra = Array.from({ length: 101 }, (_, i) => `q${String(i).padStart(3, '0')}\n`).join('')
    const full = initial + extra
    const expected = full.trimEnd().split(/\r?\n/)
    let connected = true
    const { plugin, click } = await panel(t, { runs: [run], respond: ({ path, search }) => {
      if (!path.endsWith('/log')) return
      if (connected) return logPage(initial)
      const query = new URLSearchParams(search)
      if (query.has('afterByte') && Number(query.get('afterByte')) === from) return logPage(full, expected.length - 101)
      return logPage(full, expected.length - 100)
    } })
    await click('[data-run-id="run-a"]')
    const timer = clock(t, plugin)
    await plugin.deliverRaw(plugin.selectedSources()[0], 'error', {})
    connected = false
    await timer.advance()
    const second = plugin.selectedSources()[1]
    const release = plugin.hold('/runs/run-a/log')
    try {
      await plugin.deliverRaw(second, 'open', {})
      await output(plugin, second, Buffer.byteLength(initial), Buffer.byteLength(full), extra)
    } finally {
      release()
      await plugin.refresh()
    }
    assert.deepEqual(visibleRows(plugin), expected)
    const reads = plugin.calls.filter(call => call.search.includes('afterByte=')).map(call => Object.fromEntries(new URLSearchParams(call.search)))
    assert.deepEqual(reads, [{ afterByte: String(from), runSeq: '7', limitLines: '200' }])
  })
}

for (const initial of ['', 'foo']) {
  test(`P2-01 ${initial ? '已读半行' : '已读空页'}后断开，真实超预算长行跨页补齐，后继短行仅显示一次`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'rd-catchup-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const file = join(dir, 'run.log')
    const long = (initial ? 'y'.repeat(PAGE_BYTE_BUDGET - 1) + '\r' : '') + 'x'.repeat(PAGE_BYTE_BUDGET) + 'END'
    const extra = `${initial ? 'bar\n' : ''}${long}\nnext\n`
    const at = Buffer.byteLength(initial + extra)
    await writeFile(file, initial + extra)
    // 真实读取器生成断线前、断线后的磁盘快照；仅冻结响应时机。
    let snapshot = await readTailPage(file, { at: Buffer.byteLength(initial) })
    const tail = await readTailPage(file, { at })
    assert.deepEqual(tail.lines.map(line => line.text), ['next'])
    const pages = new Map()
    for (let from = 0; from < at;) {
      const page = await readAfterByte(file, { afterByte: from, limitLines: 200, at })
      assert.ok(page.ok && page.nextByte > from)
      pages.set(from, page)
      from = page.nextByte
    }
    const { plugin, q, click } = await panel(t, { runs: [run], respond: ({ path, search }) => {
      if (!path.endsWith('/log')) return
      const from = new URLSearchParams(search).get('afterByte')
      const page = from === null ? snapshot : pages.get(Number(from))
      return { ...run, ...page }
    } })
    await click('[data-run-id="run-a"]')
    const timer = clock(t, plugin)
    await plugin.deliverRaw(plugin.selectedSources()[0], 'error', {})
    snapshot = tail
    await timer.advance()
    const second = plugin.selectedSources()[1]
    const release = plugin.hold('/runs/run-a/log')
    try {
      await plugin.deliverRaw(second, 'open', {})
      await output(plugin, second, Buffer.byteLength(initial), at, extra)
    } finally {
      release()
      await plugin.refresh()
    }
    const cursors = plugin.calls.filter(call => call.search.includes('afterByte=')).map(call => Number(new URLSearchParams(call.search).get('afterByte')))
    assert.deepEqual(cursors, [...pages.keys()])
    const rows = visibleRows(plugin)
    assert.equal(rows.at(-2)?.length, long.length)
    assert.deepEqual(rows, initial ? ['foobar', long, 'next'] : [long, 'next'])
    assert.equal(q('[data-role="log-truncated"]'), null)
  })
}

test('P2-01 首次打开仍只读取末尾一页，不从空游标补读全部历史', async t => {
  const full = Array.from({ length: 101 }, (_, i) => `row${i}\n`).join('')
  const { plugin, click } = await panel(t, { runs: [run], respond: ({ path }) => path.endsWith('/log') ? logPage(full, 1) : undefined })
  await click('[data-run-id="run-a"]')
  assert.equal(visibleRows(plugin).length, 100)
  assert.equal(visibleRows(plugin)[0], 'row1')
  assert.equal(plugin.calls.filter(call => call.path.endsWith('/log')).length, 1)
})

test('P2-01 选中流连续失败时退避有上界，切换选择和卸载都清除待发重连', async t => {
  const { plugin, click } = await panel(t, { runs: [run] })
  await click('[data-run-id="run-a"]')
  const timer = clock(t, plugin)
  const disconnect = () => plugin.deliverRaw(plugin.selectedSources().at(-1), 'error', {})
  const delays = []
  for (let i = 0; i < 8; i++) {
    await disconnect()
    delays.push(await timer.advance())
  }
  assert.ok(delays.every(delay => delay >= 1000 && delay <= 30 * 1000))
  assert.ok(delays[1] > delays[0])
  assert.equal(delays.at(-1), delays.at(-2))
  await disconnect()
  await click('.rd-row[data-config-id="b"]')
  assert.equal(timer.pending(), 0)
  await click('[data-run-id="run-a"]')
  await disconnect()
  assert.equal(timer.pending(), 1)
  await plugin.React.act(async () => plugin.teardown())
  assert.equal(timer.pending(), 0)
})

test('P2-01 先断线再收到旧打开回执，不能覆盖已恢复的日志和游标', async t => {
  const { plugin, click } = await panel(t, { runs: [run] })
  const pending = plugin.holdEach('/runs/run-a/log')
  await click('[data-run-id="run-a"]')
  const timer = clock(t, plugin)
  await plugin.deliverRaw(plugin.selectedSources()[0], 'error', {})
  await timer.advance()
  const second = plugin.selectedSources()[1]
  await plugin.deliverRaw(second, 'open', {})
  await pending.waitFor(2)
  pending.release(1)
  await plugin.refresh()
  await output(plugin, second, 4, 8, '续\n')
  assert.equal(logTextOf(plugin.document), '起续', '旧请求未完成不应挡住恢复后的实时输出')
  pending.release(0)
  pending.stop()
  await plugin.refresh()
  await plugin.deliverRaw(second, 'error', {})
  await timer.advance()
  assert.match(plugin.selectedSources().at(-1).url, /at=8\b/)
  assert.equal(logTextOf(plugin.document), '起续')
})

test('P2-01 重连读取落后于断线前的输出，不重复已接收部分，不回退下次续传位置', async t => {
  const { plugin, click } = await panel(t, { runs: [run] })
  await click('[data-run-id="run-a"]')
  const [first] = plugin.selectedSources()
  await output(plugin, first, 4, 8, '前\n')
  const timer = clock(t, plugin)
  await plugin.deliverRaw(first, 'error', {})
  await timer.advance()
  const second = plugin.selectedSources()[1]
  await plugin.deliverRaw(second, 'open', {})
  await output(plugin, first, 8, 12, '旧\n')
  await output(plugin, second, 8, 12, '后\n')
  assert.equal(logTextOf(plugin.document), '起前后')
  await plugin.deliverRaw(second, 'error', {})
  await timer.advance()
  assert.match(plugin.selectedSources().at(-1).url, /at=12\b/)
})

test('P2-01 全局重放接管待发的选中流重试，重放后只留一条订阅', async t => {
  const { plugin, click } = await panel(t, { runs: [run] })
  await click('[data-run-id="run-a"]')
  const timer = clock(t, plugin)
  await plugin.deliverRaw(plugin.selectedSources()[0], 'error', {})
  assert.equal(timer.pending(), 1)
  const global = plugin.sources.find(source => !source.url.includes('runId='))
  await plugin.deliverRaw(global, 'error', {})
  assert.equal(timer.pending(), 0)
  const release = plugin.hold('/runs')
  await plugin.deliverRaw(global, 'open', {})
  assert.equal(plugin.selectedSources().length, 1)
  release()
  await plugin.refresh()
  assert.equal(plugin.selectedSources().length, 2)
  await output(plugin, plugin.selectedSources()[1], 4, 8, '续\n')
  assert.equal(logTextOf(plugin.document), '起续')
  assert.equal(timer.pending(), 0)
})

test('配置删除仅归档清理失败，不能引导用户批量删除无关的当前记录', async t => {
  const { q, click } = await panel(t, { runs: [run], respond: ({ path, method }) => {
    if (path === '/configs' && method === 'DELETE') return { ok: true, configId: 'a', revision: 2,
      cleanupFailures: [{ runId: 'archive-a', code: 'internal', reason: 'log-remove-failed' }] }
  } })
  await click('[data-role="open-configs"]')
  await click('[data-editor-action="delete"]')
  await click('[data-role="editor-delete-confirm"]')
  const text = q('.rd-editor [role="alert"]')?.textContent ?? ''
  assert.match(text, /archive-a.*run\.clear/)
  assert.doesNotMatch(text, /清理已删除配置/)
})

test('P2-04 配置删除成功但运行清理失败：展示记录和原因，关闭后从原菜单重试清理', async t => {
  const runs = [{ ...run, state: 'stopped' }]
  const { q, click, writes } = await panel(t, { runs, respond: ({ path, method }, configs) => {
    if (method !== 'DELETE') return
    if (path === '/configs') {
      configs.shift()
      return { ok: true, configId: 'a', revision: 2, base: { ledger: { configs }, tasks: [] },
        cleanupFailures: [{ runId: 'run-a', code: 'internal', reason: 'log-remove-failed' }] }
    }
    if (path === '/runs/run-a') runs.pop()
    return { ok: true }
  } })
  await click('[data-role="open-configs"]')
  await click('[data-editor-action="delete"]')
  await click('[data-role="editor-delete-confirm"]')
  assert.equal(q('.rd-editor [role="alertdialog"]'), null)
  assert.equal(q('[data-field="label"]').value, '乙')
  assert.match(q('.rd-editor [role="alert"]')?.textContent ?? '', /已删除.*run-a.*日志文件删除失败.*清理已删除配置/)
  await click('.rd-editor-close')
  assert.match(q('.rd-list-pane').textContent, /已删除.*run-a.*清理已删除配置/)
  await click('.rd-more summary')
  await click('[data-menu-item="clearDeleted"]')
  await click('[data-role="confirm-ok"]')
  assert.deepEqual(writes().map(c => c.path), ['/configs', '/runs/run-a'])
  assert.equal(q('[data-run-id="run-a"]'), null)
  assert.doesNotMatch(q('.rd-list-pane').textContent, /日志文件删除失败/)
})

const noChannel = { ok: false, code: 'internal', reason: 'subprocess-unavailable', message: '宿主没有可用的执行通道(subprocess.spawn)' }

test('P2-06 打开面板时缺执行通道：显示明确错误，不诊断、不尝试恢复', async t => {
  const { plugin, q } = await panel(t, { respond: () => noChannel })
  assert.match(q('.rd-list-pane').textContent, /宿主没有可用的执行通道\(subprocess.spawn\)/)
  assert.doesNotMatch(q('.rd-list-pane').textContent, /工作区目录不可访问|配置文件损坏|打开一个工作区/)
  assert.deepEqual(plugin.calls.map(c => c.path), ['/runs', '/scan'], '仅悬浮球的运行快照及展开探测')
})

for (const openEditor of [true, false]) {
  test(`P2-06 面板展开后撤销通道，${openEditor ? '打开运行配置' : '运行配置行'}时直接展示宿主消息`, async t => {
    let revoked = false
    const { plugin, q, click } = await panel(t, { respond: () => revoked ? noChannel : undefined })
    await click('.rd-row[data-config-id="a"]')
    const before = plugin.calls.length
    revoked = true
    await click(openEditor ? '[data-role="open-configs"]' : '.rd-row[aria-selected="true"] [aria-label="运行"]')
    assert.ok(q('.rd-list-pane').textContent.includes(noChannel.message))
    assert.equal(q('.rd-editor'), null)
    assert.deepEqual(plugin.calls.slice(before).map(call => `${call.method} ${call.path}`), [openEditor ? 'GET /editor' : 'POST /runs'])
  })
}

test('P2-04 删除回执晚于环境目录刷新，仍更新列表、保留新目录并提示清理失败', async t => {
  let enabled = true
  const { plugin, q, click } = await panel(t, { respond: ({ path }, configs) => {
    if (path === '/editor') {
      const remote = { targetId: 'ssh-1', type: 'ssh', name: '远程' }
      if (enabled) remote.projectMapping = { paths: ['src/app.js'] }
      return { ok: true, configs: configs.map(c => ({ ...c, targetId: remote.targetId })), targets: [remote], base: { ledger: { configs }, tasks: [] }, revision: 1 }
    }
    if (path === '/editor/project') enabled = false
    if (path === '/configs') return { ok: true, revision: 2, base: { ledger: {}, tasks: [] },
      cleanupFailures: [{ runId: 'run-a', code: 'internal', reason: 'write-failed' }] }
  } })
  await click('[data-role="open-configs"]')
  await click('[data-role="project-mapping-toggle"]')
  const catalog = plugin.hold('/editor')
  const deletion = plugin.hold('/configs')
  try {
    await click('[data-role="project-mapping-disable"]')
    await click('[data-editor-action="delete"]')
    await click('[data-role="editor-delete-confirm"]')
    assert.deepEqual(plugin.calls.slice(-2).map(call => call.path), ['/editor', '/configs'])
    catalog()
    await plugin.refresh()
    assert.match(q('[data-role="project-mapping-toggle"]').textContent, /已有文件/)
  } finally {
    catalog()
    deletion()
    await plugin.refresh()
  }
  assert.equal(q('[data-field="label"]').value, '乙')
  assert.match(q('[data-role="project-mapping-toggle"]').textContent, /已有文件/)
  assert.match(q('.rd-editor [role="alert"]')?.textContent ?? '', /已删除.*run-a.*运行记录文件写入失败/)
})
