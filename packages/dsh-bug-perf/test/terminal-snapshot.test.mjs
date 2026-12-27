import test from 'node:test'
import assert from 'node:assert/strict'
import headless from '@xterm/headless'
import { SerializeAddon } from '@xterm/addon-serialize'
import {
  INSTALL_RETRY_MS, captureTerminalSnapshot, installTerminalSnapshot,
} from '../src/terminal-snapshot.mjs'

const { Terminal } = headless
const AUTO_WRAP_OFF = '\x1b[?7l'
const AUTO_WRAP_ON = '\x1b[?7h'
const CLEAR_VIEWPORT = '\x1b[2J\x1b[H'

function makeScreen(lines, rows) {
  return {
    rows,
    buffer: {
      normal: {
        length: lines.length,
        getLine: (index) => ({ translateToString: () => lines[index] }),
      },
    },
  }
}

function makeSerializer(full, visible) {
  const calls = []
  const serializer = {
    calls,
    serialize(options) {
      calls.push(options)
      return options?.scrollback === 0 ? visible : full
    },
  }
  return serializer
}

function makeTerminalClass({ lines = ['h1', 'h2', 'h3', 'h4'], rows = 2, full = 'F'.repeat(500), visible = 'VISIBLE' } = {}) {
  class FakeTerminal {
    constructor() {
      this.screen = makeScreen(lines, rows)
      this.serializer = makeSerializer(full, visible)
    }

    async *attach() {
      yield { type: 'snapshot', screen: this.serializer.serialize() }
    }
  }
  return FakeTerminal
}

function fakeTimeoutClock() {
  let nextId = 0
  const timers = new Map()
  return {
    setTimeout: (fn, ms) => {
      const id = ++nextId
      timers.set(id, { fn, ms })
      return id
    },
    clearTimeout: (id) => { timers.delete(id) },
    timerCount: () => timers.size,
    delay: () => [...timers.values()][0]?.ms,
    fire() {
      const pending = [...timers.values()]
      timers.clear()
      for (const timer of pending) timer.fn()
    },
  }
}

const snapshotOf = async (terminal) => (await terminal.attach().next()).value.screen

// Given 快照未超过预算, When 捕获, Then 原样返回且不请求无滚动历史版本
test('快照_预算内_原样返回', () => {
  const serializer = makeSerializer('F'.repeat(500), 'VISIBLE')
  const screen = makeScreen(['h1', 'h2', 'h3', 'h4'], 2)
  const result = captureTerminalSnapshot(screen, (options) => serializer.serialize(options), { budgetBytes: 10_000 })
  assert.equal(result, 'F'.repeat(500))
  assert.deepEqual(serializer.calls, [undefined])
})

// Given 快照超预算且有滚动历史, When 捕获, Then 历史降为纯文本、可视区保持原序列化结果
test('快照_超预算_历史降为纯文本且可视区保留', () => {
  const full = 'X'.repeat(2000)
  const serializer = makeSerializer(full, 'VISIBLE')
  const screen = makeScreen(['line-1', 'line-2', 'line-3', 'line-4'], 2)
  const result = captureTerminalSnapshot(screen, (options) => serializer.serialize(options), { budgetBytes: 100 })
  assert.ok(result.length < full.length)
  assert.equal(result, `${AUTO_WRAP_OFF}line-1\r\nline-2\r\nline-3\r\nline-4${AUTO_WRAP_ON}${CLEAR_VIEWPORT}VISIBLE`)
  assert.deepEqual(serializer.calls, [undefined, { scrollback: 0 }])
})

// Given 超预算但缓冲没有滚动历史, When 捕获, Then 不重建历史
test('快照_超预算但无滚动历史_原样返回', () => {
  const full = 'X'.repeat(2000)
  const serializer = makeSerializer(full, 'VISIBLE')
  const result = captureTerminalSnapshot(makeScreen(['a', 'b'], 2), (options) => serializer.serialize(options), { budgetBytes: 100 })
  assert.equal(result, full)
  assert.deepEqual(serializer.calls, [undefined])
})

// Given 优化后的快照反而更大, When 捕获, Then 回退完整快照
test('快照_优化不更小_回退完整快照', () => {
  const full = 'X'.repeat(200)
  const serializer = makeSerializer(full, 'V'.repeat(2000))
  const result = captureTerminalSnapshot(makeScreen(['a', 'b', 'c'], 1), (options) => serializer.serialize(options), { budgetBytes: 100 })
  assert.equal(result, full)
  assert.deepEqual(serializer.calls, [undefined, { scrollback: 0 }])
})

// Given 已安装补丁且存在终端, When attach, Then 序列化器在基线阶段被包装并即时读取开关
test('快照_安装后_首次attach包装序列化器且开关即时生效', async () => {
  let enabled = true
  const FakeTerminal = makeTerminalClass()
  const proto = FakeTerminal.prototype
  const originalAttach = proto.attach
  const terminal = new FakeTerminal()
  const ctx = {
    effect: (fn) => { fn() },
    get: (name) => name === 'terminalController'
      ? { owners: new Map([['s', { terminals: new Map([['t', terminal]]) }]]) }
      : undefined,
  }
  const dispose = installTerminalSnapshot(ctx, { isEnabled: () => enabled, readBudgetBytes: () => 100 })
  try {
    assert.notEqual(proto.attach, originalAttach)
    assert.equal(terminal.serializer.serialize(), 'F'.repeat(500))
    const optimized = await snapshotOf(terminal)
    assert.ok(optimized.startsWith(AUTO_WRAP_OFF))
    assert.ok(optimized.endsWith('VISIBLE'))
    assert.deepEqual(terminal.serializer.calls, [undefined, undefined, { scrollback: 0 }])

    enabled = false
    const other = new FakeTerminal()
    assert.equal(await snapshotOf(other), 'F'.repeat(500))
    assert.deepEqual(other.serializer.calls, [undefined])

    enabled = true
    assert.ok((await snapshotOf(other)).startsWith(AUTO_WRAP_OFF))
  } finally {
    dispose()
  }
  assert.equal(proto.attach, originalAttach)
  assert.equal(terminal.serializer.serialize(), 'F'.repeat(500))
})

// Given 补丁已安装, When 卸载, Then 原型与已包装实例都恢复
test('快照_卸载_还原原型与序列化器', async () => {
  const FakeTerminal = makeTerminalClass()
  const proto = FakeTerminal.prototype
  const originalAttach = proto.attach
  const terminal = new FakeTerminal()
  const originalSerialize = terminal.serializer.serialize
  let clock = fakeTimeoutClock()
  const ctx = {
    effect: (fn) => { fn() },
    get: (name) => name === 'terminalController'
      ? { owners: new Map([['s', { terminals: new Map([['t', terminal]]) }]]) }
      : undefined,
  }
  const dispose = installTerminalSnapshot(ctx, { isEnabled: () => true, readBudgetBytes: () => 100, timers: clock })
  await snapshotOf(terminal)
  assert.notEqual(terminal.serializer.serialize, originalSerialize)
  dispose()
  assert.equal(proto.attach, originalAttach)
  assert.equal(terminal.serializer.serialize, originalSerialize)
  assert.equal(clock.timerCount(), 0)
})

// Given 安装时没有终端, When 稍后出现终端并触发重试, Then 原型被安装且停止轮询
test('快照_等待终端出现_重试后安装', () => {
  const clock = fakeTimeoutClock()
  const FakeTerminal = makeTerminalClass()
  const proto = FakeTerminal.prototype
  const originalAttach = proto.attach
  const terminal = new FakeTerminal()
  let controller
  const ctx = {
    effect: (fn) => { fn() },
    get: (name) => name === 'terminalController' ? controller : undefined,
  }
  const dispose = installTerminalSnapshot(ctx, { isEnabled: () => true, readBudgetBytes: () => 100, timers: clock })
  try {
    assert.equal(proto.attach, originalAttach)
    assert.equal(clock.delay(), INSTALL_RETRY_MS)
    controller = { owners: new Map([['s', { terminals: new Map([['t', terminal]]) }]]) }
    clock.fire()
    assert.notEqual(proto.attach, originalAttach)
    assert.equal(clock.timerCount(), 0)
  } finally {
    dispose()
  }
})

// Given 优化过程抛错, When attach, Then 仍使用原快照且不阻断连接
test('快照_优化异常_回退完整快照', async () => {
  const FakeTerminal = makeTerminalClass()
  const terminal = new FakeTerminal()
  terminal.screen = { rows: 2, buffer: { normal: { length: 4, getLine: () => { throw new Error('boom') } } } }
  const ctx = {
    effect: (fn) => { fn() },
    get: (name) => name === 'terminalController'
      ? { owners: new Map([['s', { terminals: new Map([['t', terminal]]) }]]) }
      : undefined,
  }
  const dispose = installTerminalSnapshot(ctx, { isEnabled: () => true, readBudgetBytes: () => 100 })
  try {
    assert.equal(await snapshotOf(terminal), 'F'.repeat(500))
  } finally {
    dispose()
  }
})

// Given 开关读取抛错, When attach, Then 不阻断连接并回退完整快照
test('快照_开关读取抛错_回退完整快照', async () => {
  const FakeTerminal = makeTerminalClass()
  const terminal = new FakeTerminal()
  const ctx = {
    effect: (fn) => { fn() },
    get: (name) => name === 'terminalController'
      ? { owners: new Map([['s', { terminals: new Map([['t', terminal]]) }]]) }
      : undefined,
  }
  const dispose = installTerminalSnapshot(ctx, {
    isEnabled: () => { throw new Error('config unavailable') },
    readBudgetBytes: () => 100,
  })
  try {
    assert.equal(await snapshotOf(terminal), 'F'.repeat(500))
    assert.deepEqual(terminal.serializer.calls, [undefined])
  } finally {
    dispose()
  }
})

const COLS = 32
const ROWS = 10
const SCROLLBACK = 40
const PALETTE = [46, 196, 33, 202, 39, 214, 45, 160, 226, 129]

function denseLines(count) {
  let out = ''
  for (let line = 0; line < count; line++) {
    for (let col = 0; col < COLS; col++) out += `\x1b[38;5;${PALETTE[(col + line) % PALETTE.length]}m${String.fromCharCode(97 + ((col + line) % 26))}`
    out += '\x1b[0m\r\n'
  }
  return out
}

const writeTo = (terminal, data) => new Promise((resolve) => terminal.write(data, resolve))

function cellSignature(cell) {
  return [
    cell.getChars(), cell.getWidth(),
    cell.getFgColorMode(), cell.getFgColor(), cell.isFgRGB(), cell.isFgPalette(), cell.isFgDefault(),
    cell.getBgColorMode(), cell.getBgColor(), cell.isBgRGB(), cell.isBgPalette(), cell.isBgDefault(),
    cell.isInverse(), cell.isBold(), cell.isUnderline(), cell.isOverline(), cell.isBlink(),
    cell.isInvisible(), cell.isItalic(), cell.isDim(), cell.isStrikethrough(),
  ].join(',')
}

function rowSignature(buffer, y) {
  const line = buffer.getLine(y)
  if (line === undefined) return ''
  const nullCell = buffer.getNullCell()
  let out = ''
  for (let col = 0; col < COLS; col++) out += `${cellSignature(line.getCell(col, nullCell))}|`
  return out
}

async function restore(snapshot) {
  const terminal = new Terminal({ cols: COLS, rows: ROWS, scrollback: SCROLLBACK, allowProposedApi: true })
  await writeTo(terminal, snapshot)
  return terminal
}

// Given 密集彩色历史, When 捕获并还原, Then 历史文本一致且可视区样式完全一致
test('快照_真实xterm_密集着色历史_文本与可视区样式还原', async () => {
  const source = new Terminal({ cols: COLS, rows: ROWS, scrollback: SCROLLBACK, allowProposedApi: true })
  const serializer = new SerializeAddon()
  source.loadAddon(serializer)
  await writeTo(source, denseLines(SCROLLBACK + ROWS + 5))
  const full = serializer.serialize()
  const slim = captureTerminalSnapshot(source, (options) => serializer.serialize(options), { budgetBytes: 1024 })
  assert.ok(full.length > 1024)
  assert.ok(slim.length < full.length)

  const reference = await restore(full)
  const candidate = await restore(slim)
  try {
    const ref = reference.buffer.normal
    const got = candidate.buffer.normal
    assert.equal(got.length, ref.length)
    assert.equal(got.baseY, ref.baseY)
    for (let y = 0; y < ref.length; y++) {
      assert.equal(got.getLine(y)?.translateToString(true), ref.getLine(y)?.translateToString(true))
    }
    const top = ref.length - ROWS
    for (let y = top; y < ref.length; y++) {
      assert.equal(rowSignature(got, y), rowSignature(ref, y))
      assert.notEqual(got.getLine(y).getCell(0).getFgColor(), 0)
    }
    assert.equal(candidate.buffer.active.type, 'normal')
    assert.equal(candidate.buffer.active.cursorX, ref.cursorX)
    assert.equal(candidate.buffer.active.cursorY, ref.cursorY)
  } finally {
    reference.dispose()
    candidate.dispose()
    source.dispose()
  }
})

// Given 正常缓冲有密集历史且当前在备用屏, When 捕获并还原, Then 备用屏与正常历史文本都保留
test('快照_真实xterm_备用屏_历史文本与备用屏样式还原', async () => {
  const source = new Terminal({ cols: COLS, rows: ROWS, scrollback: SCROLLBACK, allowProposedApi: true })
  const serializer = new SerializeAddon()
  source.loadAddon(serializer)
  await writeTo(source, denseLines(SCROLLBACK + ROWS + 2))
  await writeTo(source, '\x1b[?1049h\x1b[2J\x1b[H' + denseLines(ROWS))
  const full = serializer.serialize()
  const slim = captureTerminalSnapshot(source, (options) => serializer.serialize(options), { budgetBytes: 1024 })
  assert.ok(slim.length < full.length)

  const reference = await restore(full)
  const candidate = await restore(slim)
  try {
    assert.equal(candidate.buffer.active.type, 'alternate')
    assert.equal(reference.buffer.active.type, 'alternate')
    for (let y = 0; y < ROWS; y++) {
      assert.equal(rowSignature(candidate.buffer.active, y), rowSignature(reference.buffer.active, y))
    }
    assert.equal(candidate.buffer.normal.length, reference.buffer.normal.length)
    assert.equal(candidate.buffer.normal.baseY, reference.buffer.normal.baseY)
    for (let y = 0; y < reference.buffer.normal.length; y++) {
      assert.equal(candidate.buffer.normal.getLine(y)?.translateToString(true), reference.buffer.normal.getLine(y)?.translateToString(true))
    }
    for (let y = reference.buffer.normal.baseY; y < reference.buffer.normal.baseY + ROWS; y++) {
      assert.equal(rowSignature(candidate.buffer.normal, y), rowSignature(reference.buffer.normal, y))
    }
  } finally {
    reference.dispose()
    candidate.dispose()
    source.dispose()
  }
})

// Given 历史里含组合字符与整宽行, When 捕获并还原, Then 这些文本逐行保持
test('快照_真实xterm_组合字符与整宽行_历史文本保持', async () => {
  const source = new Terminal({ cols: COLS, rows: ROWS, scrollback: SCROLLBACK, allowProposedApi: true })
  const serializer = new SerializeAddon()
  source.loadAddon(serializer)
  let raw = ''
  for (let i = 0; i < SCROLLBACK + ROWS + 3; i++) {
    const cells = i % 2 === 0 ? COLS / 2 : COLS
    for (let col = 0; col < cells; col++) {
      raw += `\x1b[38;5;${PALETTE[(col + i) % PALETTE.length]}m${i % 2 === 0 ? 'e\u0301' : 'x'}`
    }
    raw += '\x1b[0m\r\n'
  }
  await writeTo(source, raw)
  const full = serializer.serialize()
  const slim = captureTerminalSnapshot(source, (options) => serializer.serialize(options), { budgetBytes: 1024 })
  assert.ok(slim.length < full.length)
  const reference = await restore(full)
  const candidate = await restore(slim)
  try {
    const ref = reference.buffer.normal
    const got = candidate.buffer.normal
    assert.equal(got.length, ref.length)
    for (let y = 0; y < ref.length; y++) {
      assert.equal(got.getLine(y)?.translateToString(true), ref.getLine(y)?.translateToString(true))
    }
  } finally {
    reference.dispose()
    candidate.dispose()
    source.dispose()
  }
})

// Given 历史与可视区均为双宽字符并逐格着色, When 捕获并还原, Then 文本、可视区样式与光标位置保持
test('快照_真实xterm_宽字符历史_文本与可视区样式保持', async () => {
  const source = new Terminal({ cols: COLS, rows: ROWS, scrollback: SCROLLBACK, allowProposedApi: true })
  const serializer = new SerializeAddon()
  source.loadAddon(serializer)
  let raw = ''
  for (let i = 0; i < SCROLLBACK + ROWS + 3; i++) {
    for (let col = 0; col < COLS / 2; col++) {
      raw += `\x1b[38;5;${PALETTE[(col + i) % PALETTE.length]}m界`
    }
    raw += '\x1b[0m\r\n'
  }
  await writeTo(source, raw)
  const full = serializer.serialize()
  const slim = captureTerminalSnapshot(source, (options) => serializer.serialize(options), { budgetBytes: 1024 })
  assert.ok(slim.length < full.length)
  const reference = await restore(full)
  const candidate = await restore(slim)
  try {
    const ref = reference.buffer.normal
    const got = candidate.buffer.normal
    assert.equal(got.length, ref.length)
    assert.equal(got.baseY, ref.baseY)
    for (let y = 0; y < ref.length; y++) {
      assert.equal(got.getLine(y)?.translateToString(true), ref.getLine(y)?.translateToString(true))
    }
    for (let y = ref.length - ROWS; y < ref.length; y++) {
      assert.equal(rowSignature(got, y), rowSignature(ref, y))
    }
    assert.equal(candidate.buffer.active.cursorX, ref.cursorX)
    assert.equal(candidate.buffer.active.cursorY, ref.cursorY)
  } finally {
    reference.dispose()
    candidate.dispose()
    source.dispose()
  }
})
