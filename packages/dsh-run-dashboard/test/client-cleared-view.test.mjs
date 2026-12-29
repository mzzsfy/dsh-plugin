// 已清空显示:标记与「上次读取失败」在日志区与详情区各一处(需求第 7 节 L584、详情区第 8 项)。

import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'

import {
  WS_A,
  WS_B,
  SESSION_A,
  config,
  loadPlugin,
  scanOf,
  sessionsState,
  workspacesState,
} from './helpers/panel-harness.mjs'

const globalSource = (plugin) => plugin.sources.find((source) => source.url.includes('runId=') === false)

test('恢复帧登记的缺口后直接接收输出，不触发额外补读', async t => {
  const run = { runId: 'run-in', configId: 'c1', state: 'running', runSeq: 3, workspace: '/work/a', cleared: true }
  const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A, WS_B), routes: ({ path }) => {
    if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
    if (path === '/runs') return { ok: true, runs: [run] }
    if (path.endsWith('/log')) return { ok: true, ...run, lines: [{ line: 1, byteStart: 0, text: 'abc', ended: true }], nextByte: 4, atEnd: true, lossy: false }
    return { ok: true }
  } })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  const source = plugin.sources.findLast(s => s.url.includes('runId='))
  const send = frame => plugin.deliverRaw(source, 'message', { data: JSON.stringify({ ...run, ...frame }) })
  const reads = () => plugin.calls.filter(c => c.path.endsWith('/log')).length
  const count = reads()
  await send({ kind: 'state', holeStartByte: 4, holeEndByte: 11, droppedBytesNow: 7, droppedBytes: 85 })
  await send({ kind: 'output', startByte: 11, endByte: 15, text: 'xyz\n' })
  assert.equal(reads(), count)
  assert.equal(plugin.document.querySelector('.rd-log').textContent.split('因写入失败被丢弃').length, 2)
  assert.match(plugin.document.querySelector('.rd-log').textContent, /abc.*7 字节的输出因写入失败被丢弃.*xyz/s)
})
const findCount = (document) => document.querySelector('[data-find="count"]')?.textContent ?? ''
const emptyTextOf = (document) => document.querySelector('.rd-empty')?.textContent ?? ''
const detailTextOf = (document) => document.querySelector('.rd-row-feedback')?.textContent ?? ''

test('已清空显示:仅日志区显示提示，恢复后清除且不展开行下详情', async (t) => {
  let logFails = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') {
        return { ok: true, runs: [{ runId: 'run-in', configId: 'c1', state: 'running', runSeq: 3, workspace: '/work/a', cleared: true, logPath: '/logs/run-in.log' }] }
      }
      if (path.endsWith('/log')) {
        if (logFails === true) return { ok: false, code: 'log/unreadable', reason: '读不出来' }
        return { ok: true, runId: 'run-in', runSeq: 3, lines: [{ line: 1, at: 1000, stream: 'stdout', text: 'hello world' }], first: 1, last: 1, eof: false, cleared: true }
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))

  await plugin.logMenuAction('clearDisplay')
  const detailText = () => plugin.document.querySelector('.rd-row-feedback')?.textContent ?? ''
  assert.match(emptyTextOf(plugin.document), /已清空显示/, '日志区正文带已清空显示标记')
  assert.equal(plugin.document.querySelector('.rd-log .rd-log-line'), null, '清空显示不渲染日志缓冲内容')
  assert.equal(detailText().includes('上次读取失败'), false, '还没读取失败时那一句不出现')

  // 断线恢复的重拉落在已清空态上失败
  logFails = true
  const global = globalSource(plugin)
  await plugin.deliverRaw(global, 'error', {})
  await plugin.deliverRaw(global, 'open', {})
  await plugin.refresh()
  assert.match(emptyTextOf(plugin.document), /已清空显示/, '日志区仍展示已清空标记')
  assert.match(emptyTextOf(plugin.document), /上次读取失败/, '日志区多一句上次读取失败')
  assert.doesNotMatch(detailText(), /已清空显示|上次读取失败/, '行下方不再展开清空与读取失败提示')

  // 恢复显示:形态与标记一起消失,读取错误按正常判定画出来
  logFails = false
  await plugin.logMenuAction('clearDisplay')
  await plugin.refresh()
  assert.equal(emptyTextOf(plugin.document).includes('已清空显示'), false, '恢复显示后标记消失')
  assert.equal(detailText().includes('上次读取失败'), false, '恢复显示后详情区那一句也消失')
})

test('已清空显示:重拉读不出时错误区不画出来,只在正文里提示「上次读取失败」(ACC-LOGV-63)', async (t) => {
  let logFails = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') {
        return { ok: true, runs: [{ runId: 'run-in', configId: 'c1', state: 'running', runSeq: 3, workspace: '/work/a', cleared: true, logPath: '/logs/run-in.log' }] }
      }
      if (path.endsWith('/log')) {
        if (logFails === true) return { ok: false, code: 'log/unreadable', reason: '读不出来' }
        return { ok: true, runId: 'run-in', runSeq: 3, lines: [{ line: 1, byteStart: 0, text: 'hello world\n' }], nextByte: 12, atEnd: true, lossy: false, cleared: true }
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))
  await plugin.logMenuAction('clearDisplay')

  logFails = true
  const global = globalSource(plugin)
  await plugin.deliverRaw(global, 'error', {})
  await plugin.deliverRaw(global, 'open', {})
  await plugin.refresh()

  const detailText = () => detailTextOf(plugin.document)
  assert.match(emptyTextOf(plugin.document), /已清空显示/, '日志区正文展示已清空标记')
  assert.match(emptyTextOf(plugin.document), /上次读取失败/, '日志区正文多一句上次读取失败')
  assert.equal(plugin.document.querySelector('.rd-log-error'), null, '错误区不画出来:已清空态下没有 .rd-log-error')
  assert.equal(plugin.document.body.textContent.includes('读取失败:'), false, '不出现完整读取错误文案')
  assert.equal(plugin.document.body.textContent.includes('log/unreadable'), false, '错误码也不出现在正文里')
  assert.match(plugin.document.querySelector('.rd-empty')?.textContent ?? '', /已清空显示[\s\S]*上次读取失败/, '日志区正文仍展示读取失败提示')
  assert.equal(plugin.document.querySelector('.rd-log .rd-log-line'), null, '已清空态下日志区正文不画已加载区间')

  // 清空期间重拉恢复成功:结论是「恢复显示后按正常判定看到内容」
  logFails = false
  await plugin.deliverRaw(global, 'error', {})
  await plugin.deliverRaw(global, 'open', {})
  await plugin.logMenuAction('clearDisplay')
  assert.equal(emptyTextOf(plugin.document).includes('已清空显示'), false, '恢复显示后标记与那一句一起消失')
  assert.equal(plugin.document.body.textContent.includes('上次读取失败'), false, '恢复显示后不再提示上次读取失败')
  assert.match(plugin.document.querySelector('.rd-log')?.textContent ?? '', /hello world/, '恢复显示后内容回来了')
})

test('恢复显示:重算浅搜索命中且不滚动视口(ACC-LOGV-63)', async (t) => {
  let logFails = false
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A, WS_B),
    routes: ({ path }) => {
      if (path === '/scan') return scanOf('/work/a', [config('c1', 1000)], [], [])
      if (path === '/runs') {
        return { ok: true, runs: [{ runId: 'run-in', configId: 'c1', state: 'running', runSeq: 3, workspace: '/work/a', cleared: true, logPath: '/logs/run-in.log' }] }
      }
      if (path.endsWith('/log')) {
        if (logFails === true) return { ok: false, code: 'log/unreadable', reason: '读不出来' }
        return {
          ok: true, runId: 'run-in', runSeq: 3, cleared: true, atEnd: true, lossy: false,
          lines: [{ line: 1, byteStart: 0, text: 'alpha error\n' }, { line: 2, byteStart: 12, text: 'beta\n' }],
          nextByte: 17,
        }
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  await plugin.refresh()
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.click(plugin.document.querySelector('.rd-list .rd-row'))

  // 浅搜索:开条、输入关键词、定位第一处
  await plugin.logMenuAction('searchLog')
  const input = plugin.document.querySelector('.rd-find__input')
  assert.ok(input !== null, '搜索条有输入框')
  await plugin.typeInto(input, 'error')
  await plugin.click(plugin.document.querySelector('[data-find="next"]'))
  assert.equal(findCount(plugin.document), '第 1 / 1 处（已加载区间内）', '浅搜索命中 1 处')
  const bar = plugin.dom.window.getComputedStyle(input.closest('.rd-find'))
  const close = plugin.dom.window.getComputedStyle(plugin.document.querySelector('[data-find="close"]'))
  assert.equal(bar.position, 'relative', '关闭按钮相对查找条定位')
  assert.equal(close.position, 'absolute', '匹配提示换行不带走关闭按钮')
  assert.ok(parseFloat(close.right) >= 0 && parseFloat(close.right) + parseFloat(close.width) <= parseFloat(bar.paddingRight), '右侧为关闭按钮留出空间')

  // 视口读数拦下来:scrollHeight 固定一个足够大的值,恢复显示贴底时能看出写的是它
  const box = plugin.document.querySelector('.rd-log')
  let scrollTopValue = 40
  const writes = []
  Object.defineProperty(box, 'scrollHeight', { configurable: true, get: () => 400 })
  Object.defineProperty(box, 'clientHeight', { configurable: true, get: () => 100 })
  Object.defineProperty(box, 'scrollTop', {
    configurable: true,
    get: () => scrollTopValue,
    set: (value) => { writes.push(value); scrollTopValue = value },
  })

  // 进已清空态:命中清零,搜索条仍在,滚动容器仍在
  await plugin.logMenuAction('clearDisplay')
  assert.equal(findCount(plugin.document), '已加载区间内无匹配', '已清空态下浅搜索结果不参与匹配')
  assert.ok(plugin.document.querySelector('.rd-log') !== null, '已清空态下滚动容器仍在')

  // 清空期间重拉读不出:标记旁出现提示,命中仍为 0
  logFails = true
  const global = globalSource(plugin)
  await plugin.deliverRaw(global, 'error', {})
  await plugin.deliverRaw(global, 'open', {})
  assert.match(emptyTextOf(plugin.document), /已清空显示/, '清空态重拉失败仍展示已清空标记')
  assert.match(emptyTextOf(plugin.document), /上次读取失败/, '清空态重拉失败只提示上次读取失败')
  assert.equal(findCount(plugin.document), '已加载区间内无匹配', '重拉失败不改命中')

  // 恢复显示:命中重算回 1 处,视口只写一次「贴底」,重算本身不写
  logFails = false
  await plugin.logMenuAction('clearDisplay')
  assert.equal(findCount(plugin.document), '已加载区间内匹配 1 处', '恢复显示后重算浅搜索命中，不自动定位')
  assert.equal(plugin.document.querySelector('.rd-log .rd-find-hit')?.textContent ?? null, 'error', '已恢复的内容里命中被高亮出来')
  assert.equal(plugin.document.querySelector('.rd-find-hit--current'), null, '步进前没有当前命中')
  assert.deepEqual(writes, [400], '恢复显示只贴一次新底部,重算本身不写 scrollTop')
  const before = writes.length
  await plugin.click(plugin.document.querySelector('[data-find="next"]'))
  assert.equal(findCount(plugin.document), '第 1 / 1 处（已加载区间内）', '下一处定位到唯一命中')
  assert.equal(writes.length, before, '搜索步进不写 scrollTop')
})
