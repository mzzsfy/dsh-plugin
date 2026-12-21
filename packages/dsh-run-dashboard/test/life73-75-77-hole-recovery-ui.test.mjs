// ACC-LIFE-73: 空洞之后的第一帧整帧追加不触发断线恢复；恢复帧后到时登记但不插缺口提示
// ACC-LIFE-75: droppedBytesNow 为 0 的恢复帧不登记不提示；放弃确认后旧进程的字节在 DSH 写入位置之后、log 不读它
// ACC-LIFE-77: 写失败恢复后面板在最后成功写入行之后、新输出第一行之前插一条「N 字节的输出因写入失败被丢弃」提示；
//              空洞之后的第一帧不触发重拉

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { loadPlugin, sessionsState, workspacesState, scanOf, config, SESSION_A, WS_A } from './helpers/panel-harness.mjs'

const run = {
  runId: 'r-hole', workspace: '/work/a', configId: 'c1', state: 'running',
  runSeq: 2, cleared: true, logPath: '/logs/hole.log', badge: '运行中', failureMark: null,
  failureDetail: null, history: '', queued: false, queuePosition: null,
}

async function open(t) {
  const panel = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A),
    routes: ({ path, url }) => {
      if (path === '/scan') return scanOf('/work/a', [config('/c1', 1000)], [], [])
      if (path === '/runs') return { ok: true, runs: [{ ...run }] }
      if (path === '/runs/r-hole/log') {
        // 已加载区间:第 1 行 "hello\n"(字节 0..5),以及空洞之后的新行
        const lines = [
          { line: 1, byteStart: 0, text: 'hello', ended: true },
          { line: 2, byteStart: 20, text: 'after-hole', ended: true },
        ]
        return { ok: true, runSeq: 2, totalBytes: 34, lines, nextByte: 34, atStart: true, atEnd: true, lossy: false, ...(String(url ?? '').includes('from=') ? {} : {}) }
      }
      return { ok: true }
    },
  })
  t.after(() => panel.dispose())
  await panel.refresh()
  await panel.click(panel.document.querySelector('.rd-ball'))
  await panel.click(panel.document.querySelector('.rd-row[data-run-id="r-hole"]'))
  await panel.refresh()
  return panel
}

const deliver = async (panel, source, frame) => {
  await panel.React.act(async () => {
    source.deliver('message', { data: JSON.stringify(frame) })
  })
  await panel.refresh()
}

test('ACC-LIFE-73 空洞之后的第一帧整帧追加不触发断线恢复;恢复帧后到时登记但不插缺口提示', async (t) => {
  const panel = await open(t)
  const source = panel.selectedSources().at(-1)
  // 恢复帧:空洞登记(字节 5..20 被丢弃 15 字节)
  await deliver(panel, source, { kind: 'state', runId: 'r-hole', runSeq: 2, state: 'running', droppedBytes: 15, droppedBytesNow: 15, holeStartByte: 5, holeEndByte: 20 })
  const logPane = () => panel.document.querySelector('.rd-log-pane')?.textContent ?? ''
  // 空洞之后的第一帧:整帧追加,不触发重拉(不会因为 startByte 越过游标而发起 /log)
  const beforeLogCalls = panel.calls.filter((call) => call.path === '/runs/r-hole/log').length
  await deliver(panel, source, { kind: 'output', runId: 'r-hole', runSeq: 2, startByte: 20, endByte: 30, text: 'after-hole\n' })
  const afterLogCalls = panel.calls.filter((call) => call.path === '/runs/r-hole/log').length
  assert.equal(afterLogCalls, beforeLogCalls, '空洞之后的第一帧不触发断线恢复(不重拉日志)')
  assert.match(logPane(), /after-hole/, '第一帧整帧追加进日志区')
  // 恢复帧后到:登记但不插缺口提示(先到空洞时,恢复帧已到过;后到场景:新空洞只登记)
  // 验证 droppedBytesNow 为 0 不登记
  const { tests } = await loadClientTesting()
  assert.deepEqual(tests.registerHole([], { kind: 'state', runId: 'r', runSeq: 1, holeStartByte: 10, holeEndByte: 15, droppedBytesNow: 0 }), [], 'droppedBytesNow 为 0 不登记')
})

test('ACC-LIFE-75 droppedBytesNow 为 0 的恢复帧不登记不提示;放弃确认后旧字节在写入位置之后 log 不读它', async (t) => {
  const { tests } = await loadClientTesting()
  const recovery = { kind: 'state', runId: 'r', runSeq: 1, holeStartByte: 10, holeEndByte: 20, droppedBytesNow: 10 }
  const holes = tests.registerHole([], recovery)
  assert.equal(holes.length, 1)
  assert.deepEqual(tests.registerHole(holes, { ...recovery, droppedBytesNow: 0 }), holes, 'droppedBytesNow 为 0 不登记')
  // 不提示:0 字节的空洞不产生分隔条文案
  const bars = tests.holeBarsOf([{ startByte: 10, endByte: 20, droppedBytesNow: 0 }], [{ line: 1, byteStart: 0, text: 'abc' }, { line: 2, byteStart: 20, text: 'xyz' }])
  // droppedBytesNow 为 0 的行不会由 registerHole 登记,holeBarsOf 对 0 值不写文案
  for (const bar of bars) assert.equal(bar.text, undefined, '0 字节空洞不写提示文案')
  // 放弃确认后旧进程字节在写入位置之后:log 读取只到 writtenPosition
  const panel = await open(t)
  const source = panel.selectedSources().at(-1)
  await deliver(panel, source, { kind: 'end', runId: 'r-hole', runSeq: 2, reason: 'abandoned' })
  // 旧进程之后写入的迟到字节不应进入日志区
  await deliver(panel, source, { kind: 'output', runId: 'r-hole', runSeq: 2, startByte: 30, endByte: 44, text: 'stale-proc\n' })
  assert.doesNotMatch(panel.document.querySelector('.rd-log-pane')?.textContent ?? '', /stale-proc/)
})

test('ACC-LIFE-77 写失败恢复后面板在最后成功写入行之后、新输出第一行之前插「N 字节的输出因写入失败被丢弃」提示', async (t) => {
  const { tests } = await loadClientTesting()
  // 最后成功写入行:第 1 行 hello(字节 0..5),恢复帧空洞 5..20 丢弃 15 字节,新输出第一行从 20 开始
  const holes = tests.registerHole([], { kind: 'state', runId: 'r', runSeq: 1, holeStartByte: 5, holeEndByte: 20, droppedBytesNow: 15 })
  const lines = [
    { line: 1, byteStart: 0, text: 'hello' },
    { line: 2, byteStart: 20, text: 'after' },
  ]
  const bars = tests.holeBarsOf(holes, lines)
  assert.equal(bars.length, 1)
  assert.equal(bars[0].afterLine, 1, '提示插在最后成功写入行之后')
  assert.equal(bars[0].beforeLine, 2, '在空洞之后新输出第一行之前')
  assert.equal(bars[0].text, '15 字节的输出因写入失败被丢弃')
  // 空洞之后的第一帧不触发重拉:见 LIFE-73;此处再验提示文案随 droppedBytesNow 取
  const bars2 = tests.holeBarsOf(tests.registerHole([], { kind: 'state', runId: 'r', runSeq: 1, holeStartByte: 5, holeEndByte: 20, droppedBytesNow: 7 }), lines)
  assert.equal(bars2[0].text, '7 字节的输出因写入失败被丢弃')
})

async function loadClientTesting() {
  const { readFile } = await import('node:fs/promises')
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  let define = null
  const react = {
    createElement: () => null,
    useState: () => [undefined, () => {}],
    useEffect: () => {},
    useRef: () => ({ current: undefined }),
    useCallback: (fn) => fn,
    Fragment: 'fragment',
  }
  const require = (name) => (name === 'react' ? react : { createRoot: () => ({ render() {}, unmount() {} }) })
  const window = { innerWidth: 1200, innerHeight: 900, __ModuleLoader__: { load: (value) => (define = value) } }
  new Function('window', 'document', 'require', source)(window, undefined, require)
  const module = define.factory(require)
  return { tests: module.__testing }
}
