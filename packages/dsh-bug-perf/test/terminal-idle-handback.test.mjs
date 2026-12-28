import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DISABLED_INSTALL_WATCH_MS, INSTALL_RETRY_MS, createTerminalIdleHandBack, installTerminalIdleHandBack,
} from '../src/terminal-idle-handback.mjs'
import { DEFAULT_CONFIG } from '../src/config.mjs'

const DEFAULT_IDLE = DEFAULT_CONFIG.terminalAutoHandBack.idleMs

function fakeClock() {
  let now = 0
  let nextId = 0
  const timers = new Map()
  const clock = {
    now: () => now,
    setTimeout(fn, ms) {
      const id = ++nextId
      timers.set(id, { fn, at: now + Math.max(0, ms) })
      return id
    },
    clearTimeout(id) { timers.delete(id) },
    timerCount: () => timers.size,
    async advance(ms) {
      const target = now + ms
      while (true) {
        let earliest
        for (const [id, timer] of timers) {
          if (timer.at <= target && (earliest === undefined || timer.at < earliest.at)) earliest = { id, ...timer }
        }
        if (earliest === undefined) break
        timers.delete(earliest.id)
        now = earliest.at
        earliest.fn()
        for (let turn = 0; turn < 4; turn += 1) await Promise.resolve()
      }
      now = target
      for (let turn = 0; turn < 4; turn += 1) await Promise.resolve()
    },
  }
  return clock
}

function makeInput() {
  const pending = []
  let waiter
  let closed = false
  return {
    iterator: {
      next() {
        if (pending.length > 0) return Promise.resolve({ done: false, value: pending.shift() })
        if (closed) return Promise.resolve({ done: true })
        return new Promise((resolve) => { waiter = resolve })
      },
      return() {
        closed = true
        waiter?.({ done: true })
        waiter = undefined
        return Promise.resolve({ done: true })
      },
    },
    push(command) {
      if (waiter !== undefined) {
        const resolve = waiter
        waiter = undefined
        resolve({ done: false, value: command })
      } else {
        pending.push(command)
      }
    },
    close() {
      closed = true
      waiter?.({ done: true })
      waiter = undefined
    },
  }
}

function makeTerminal({
  origin = 'agent', control = 'agent', state = 'running', agentReleased = false, outcome = 'returned',
} = {}) {
  class FakeTerminal {
    constructor() {
      this.info = { id: 't', origin, control, state, agentReleased }
      this.received = []
      this.handBackCalls = []
      this.outcome = outcome
    }

    async consumeInput(input) {
      while (true) {
        const next = await input.next()
        if (next.done === true) return
        const command = next.value
        this.received.push(command)
        if (command.type === 'write' && command.typed === true) {
          this.info = { ...this.info, control: 'user' }
        }
      }
    }

    async handBack(confirmed) {
      this.handBackCalls.push(confirmed)
      if (this.outcome === 'returned') this.info = { ...this.info, control: 'agent' }
      return this.outcome
    }
  }
  return new FakeTerminal()
}

const controllerOf = (terminals) => ({
  owners: new Map([['main', { terminals: new Map(terminals.map((terminal, index) => [String(index), terminal])) }]]),
})

function makeCtx(controller) {
  return {
    effect(fn) { fn() },
    get(name) { return name === 'terminalController' ? controller : undefined },
  }
}

function makeManager(clock, options = {}) {
  return createTerminalIdleHandBack({
    now: clock.now,
    timers: clock,
    onError: () => {},
    ...options,
  })
}

// Given 已有被用户接管的 Agent 终端, When 安装并等待默认时长, Then 自动交还一次且请求的确认值为 false
test('空闲交还_安装时已由用户接管_默认时长后交还', async () => {
  const clock = fakeClock()
  const terminal = makeTerminal({ control: 'user' })
  const manager = makeManager(clock)
  try {
    assert.equal(manager.install(terminal), true)
    assert.equal(manager.ensure(controllerOf([terminal])), true)
    assert.equal(clock.timerCount(), 1)
    await clock.advance(DEFAULT_IDLE - 1)
    assert.equal(terminal.handBackCalls.length, 0)
    await clock.advance(1)
    assert.deepEqual(terminal.handBackCalls, [false])
    assert.equal(terminal.info.control, 'agent')
  } finally {
    manager.dispose()
  }
})

// Given 用户连续键入, When 每次间隔小于阈值, Then 计时不断重置;最后一次输入超时后才交还
test('空闲交还_用户键入重置计时', async () => {
  const clock = fakeClock()
  const terminal = makeTerminal()
  const manager = makeManager(clock)
  assert.equal(manager.install(terminal), true)
  const input = makeInput()
  const consuming = terminal.consumeInput(input.iterator)
  try {
    assert.equal(clock.timerCount(), 0)
    input.push({ type: 'write', sequence: 1, data: 'a', typed: true })
    await Promise.resolve()
    assert.equal(clock.timerCount(), 1)
    await clock.advance(DEFAULT_IDLE - 1)
    input.push({ type: 'write', sequence: 2, data: 'b', typed: true })
    await Promise.resolve()
    await clock.advance(DEFAULT_IDLE - 1)
    assert.equal(terminal.handBackCalls.length, 0)
    await clock.advance(1)
    assert.deepEqual(terminal.handBackCalls, [false])
  } finally {
    input.close()
    await consuming
    manager.dispose()
  }
})

// Given 非用户键入(协议回复、resize), When 计时中到达, Then 不重置计时
test('空闲交还_非用户输入不重置计时', async () => {
  const clock = fakeClock()
  const terminal = makeTerminal()
  const manager = makeManager(clock)
  manager.install(terminal)
  const input = makeInput()
  const consuming = terminal.consumeInput(input.iterator)
  try {
    input.push({ type: 'write', sequence: 1, data: 'a', typed: true })
    await Promise.resolve()
    await clock.advance(5000)
    input.push({ type: 'write', sequence: 2, data: '\x1b[0n' })
    input.push({ type: 'resize', sequence: 3, cols: 80, rows: 24 })
    await Promise.resolve()
    await clock.advance(DEFAULT_IDLE - 5001)
    assert.equal(terminal.handBackCalls.length, 0)
    await clock.advance(1)
    assert.deepEqual(terminal.handBackCalls, [false])
  } finally {
    input.close()
    await consuming
    manager.dispose()
  }
})

// Given 用户创建、已释放、已退出或缺少 handBack 的终端, When 用户输入与超时, Then 不自动交还
test('空闲交还_非 Agent 可交还终端_不排定也不调用', async () => {
  const clock = fakeClock()
  const userTerminal = makeTerminal({ origin: 'user', control: 'user' })
  const released = makeTerminal({ control: 'user', agentReleased: true })
  const exited = makeTerminal({ control: 'user', state: 'exited' })
  const noHandBack = makeTerminal({ control: 'user' })
  noHandBack.handBack = undefined
  const manager = makeManager(clock)
  manager.install(userTerminal)
  manager.install(released)
  manager.ensure(controllerOf([userTerminal, released, exited, noHandBack]))
  const input = makeInput()
  const consuming = userTerminal.consumeInput(input.iterator)
  try {
    input.push({ type: 'write', sequence: 1, data: 'a', typed: true })
    await Promise.resolve()
    assert.equal(clock.timerCount(), 0)
    await clock.advance(DEFAULT_IDLE)
    assert.equal(userTerminal.handBackCalls.length, 0)
    assert.equal(released.handBackCalls.length, 0)
    assert.equal(exited.handBackCalls.length, 0)
  } finally {
    input.close()
    await consuming
    manager.dispose()
  }
})

// Given 宿主要求人工确认, When 超时, Then 自动交还传 false 且不越过保护;下一次输入可再次尝试
test('空闲交还_前台非 shell_不代为确认且下个空闲窗口重试', async () => {
  const clock = fakeClock()
  const terminal = makeTerminal({ control: 'user', outcome: 'needs-confirmation' })
  const manager = makeManager(clock)
  manager.install(terminal)
  manager.ensure(controllerOf([terminal]))
  const input = makeInput()
  const consuming = terminal.consumeInput(input.iterator)
  try {
    await clock.advance(DEFAULT_IDLE)
    assert.deepEqual(terminal.handBackCalls, [false])
    assert.equal(terminal.info.control, 'user')
    assert.equal(clock.timerCount(), 0)
    input.push({ type: 'write', sequence: 1, data: 'a', typed: true })
    await Promise.resolve()
    assert.equal(clock.timerCount(), 1)
    await clock.advance(DEFAULT_IDLE)
    assert.deepEqual(terminal.handBackCalls, [false, false])
  } finally {
    input.close()
    await consuming
    manager.dispose()
  }
})

// Given 关闭期间用户已输入并保持空闲, When 开启后重新检查, Then 排入计时并在阈值到达时交还
test('空闲交还_开关热读', async () => {
  let enabled = false
  const clock = fakeClock()
  const terminal = makeTerminal()
  const manager = makeManager(clock, {
    isEnabled: () => enabled,
  })
  manager.install(terminal)
  const input = makeInput()
  const consuming = terminal.consumeInput(input.iterator)
  try {
    input.push({ type: 'write', sequence: 1, data: 'a', typed: true })
    await Promise.resolve()
    assert.equal(clock.timerCount(), 0)
    await clock.advance(DEFAULT_IDLE)
    assert.equal(terminal.handBackCalls.length, 0)
    enabled = true
    manager.ensure(controllerOf([terminal]))
    assert.equal(clock.timerCount(), 1)
    await clock.advance(0)
    assert.deepEqual(terminal.handBackCalls, [false])
  } finally {
    input.close()
    await consuming
    manager.dispose()
  }
})

// Given 计时期间阈值变长, When 原计时到点, Then 按新阈值续排而不提前交还
test('空闲交还_阈值热更_到期按当前阈值重算', async () => {
  let idleMs = 5000
  const clock = fakeClock()
  const terminal = makeTerminal({ control: 'user' })
  const manager = makeManager(clock, {
    readIdleMs: () => idleMs,
  })
  try {
    manager.install(terminal)
    manager.ensure(controllerOf([terminal]))
    await clock.advance(1000)
    idleMs = 20 * 1000
    manager.ensure(controllerOf([terminal]))
    await clock.advance(4000)
    assert.equal(terminal.handBackCalls.length, 0)
    assert.equal(clock.timerCount(), 1)
    await clock.advance(15 * 1000 - 1)
    assert.equal(terminal.handBackCalls.length, 0)
    await clock.advance(1)
    assert.deepEqual(terminal.handBackCalls, [false])
  } finally {
    manager.dispose()
  }
})

// Given 已安装, When 卸载, Then 取消计时并恢复原型;之后用户输入不再排定
test('空闲交还_卸载_取消计时并还原原型', async () => {
  const clock = fakeClock()
  const terminal = makeTerminal({ control: 'user' })
  const proto = Object.getPrototypeOf(terminal)
  const original = proto.consumeInput
  const manager = makeManager(clock)
  manager.install(terminal)
  manager.ensure(controllerOf([terminal]))
  assert.notEqual(proto.consumeInput, original)
  assert.equal(clock.timerCount(), 1)
  manager.dispose()
  assert.equal(proto.consumeInput, original)
  assert.equal(clock.timerCount(), 0)
  const input = makeInput()
  const consuming = terminal.consumeInput(input.iterator)
  input.push({ type: 'write', sequence: 1, data: 'a', typed: true })
  await Promise.resolve()
  await clock.advance(DEFAULT_IDLE * 2)
  assert.equal(clock.timerCount(), 0)
  assert.equal(terminal.handBackCalls.length, 0)
  input.close()
  await consuming
})

// Given 安装时无终端, When 终端随后出现, Then 重试安装并排定已有用户终端
test('空闲交还_等待终端出现_重试后安装', async () => {
  const clock = fakeClock()
  const ctx = makeCtx(undefined)
  const dispose = installTerminalIdleHandBack(ctx, { timers: clock, onError: () => {} })
  try {
    assert.equal(clock.timerCount(), 1)
    await clock.advance(INSTALL_RETRY_MS)
    assert.equal(clock.timerCount(), 1)
    const terminal = makeTerminal({ control: 'user' })
    const proto = Object.getPrototypeOf(terminal)
    const original = proto.consumeInput
    ctx.get = (name) => name === 'terminalController' ? controllerOf([terminal]) : undefined
    await clock.advance(INSTALL_RETRY_MS)
    assert.notEqual(proto.consumeInput, original)
    await clock.advance(DEFAULT_IDLE)
    assert.deepEqual(terminal.handBackCalls, [false])
  } finally {
    dispose()
  }
})

// Given 功能启动时关闭且无终端, When 重试, Then 使用关闭态低频探测并可在开启后热换
test('空闲交还_关闭态等待_低频探测', async () => {
  const clock = fakeClock()
  let enabled = false
  const dispose = installTerminalIdleHandBack(makeCtx(undefined), {
    isEnabled: () => enabled,
    timers: clock,
    onError: () => {},
  })
  try {
    assert.equal(clock.timerCount(), 1)
    await clock.advance(DISABLED_INSTALL_WATCH_MS - 1)
    assert.equal(clock.timerCount(), 1)
    enabled = true
    await clock.advance(1)
    assert.equal(clock.timerCount(), 1)
  } finally {
    dispose()
  }
})

// Given 启动时关闭且已有用户接管终端, When 之后开启, Then 周期检查排定计时并在阈值到达时交还
test('空闲交还_安装后开启_周期检查排定已有空闲终端', async () => {
  const clock = fakeClock()
  let enabled = false
  const terminal = makeTerminal({ control: 'user' })
  const dispose = installTerminalIdleHandBack(makeCtx(controllerOf([terminal])), {
    isEnabled: () => enabled,
    timers: clock,
    onError: () => {},
  })
  try {
    enabled = true
    await clock.advance(DEFAULT_IDLE - 1)
    assert.equal(terminal.handBackCalls.length, 0)
    await clock.advance(1)
    assert.deepEqual(terminal.handBackCalls, [false])
  } finally {
    dispose()
  }
})

// Given 已按长阈值排定, When 阈值缩短且未再次输入, Then 周期检查按新阈值提前交还
test('空闲交还_安装后阈值缩短_周期检查重排计时', async () => {
  const clock = fakeClock()
  let idleMs = 60 * 1000
  const terminal = makeTerminal({ control: 'user' })
  const dispose = installTerminalIdleHandBack(makeCtx(controllerOf([terminal])), {
    readIdleMs: () => idleMs,
    timers: clock,
    onError: () => {},
  })
  try {
    idleMs = DEFAULT_IDLE
    await clock.advance(DEFAULT_IDLE - 1)
    assert.equal(terminal.handBackCalls.length, 0)
    await clock.advance(1)
    assert.deepEqual(terminal.handBackCalls, [false])
  } finally {
    dispose()
  }
})

// Given 异步交还抛错, When 超时, Then 错误交给回调且计时清理完成
test('空闲交还_交还异常_记录且不留下计时', async () => {
  const clock = fakeClock()
  const terminal = makeTerminal({ control: 'user' })
  terminal.handBack = async () => { throw new Error('boom') }
  const errors = []
  const manager = createTerminalIdleHandBack({
    now: clock.now,
    timers: clock,
    onError: (error) => errors.push(error.message),
  })
  try {
    assert.equal(manager.install(terminal), true)
    manager.observe(terminal, { type: 'write', typed: true })
    await clock.advance(DEFAULT_IDLE)
    assert.deepEqual(errors, ['boom'])
    assert.equal(manager.armed, 0)
    assert.equal(clock.timerCount(), 0)
  } finally {
    manager.dispose()
  }
})
