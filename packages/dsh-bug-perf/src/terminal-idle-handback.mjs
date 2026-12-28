// 终端空闲自动交还:Agent 打开的终端被用户接管后,只按用户键入重置空闲计时,
// 超时后走宿主 handBack 交还;前台不是 shell 时仍由宿主要求人工确认,不代为确认。
import { DEFAULT_CONFIG } from './config.mjs'

const CONSUME_MARKER = Symbol.for('@mzzsfy/dsh-bug-perf/terminal-idle-handback/consume-input')
export const DEFAULT_IDLE_MS = DEFAULT_CONFIG.terminalAutoHandBack.idleMs
export const INSTALL_RETRY_MS = 1000
export const DISABLED_INSTALL_WATCH_MS = 5 * 1000
export const AUDIT_INTERVAL_MS = 1000

const isAgentTerminal = (terminal) => terminal?.info?.origin === 'agent'
  && terminal.info.agentReleased !== true
  && terminal.info.state === 'running'
  && typeof terminal.handBack === 'function'

const isUserControlled = (terminal) => isAgentTerminal(terminal) && terminal.info.control === 'user'

/**
 * 建立空闲交还管理器。计时以用户键入为起点,每次读取当前开关与阈值。
 * @param options - isEnabled 读取开关;readIdleMs 读取空闲阈值;now 与 timers 用于计时;
 *   onError 接收异步交还失败。
 * @returns install/ensure/observe/dispose 与测试入口。
 */
export function createTerminalIdleHandBack({
  isEnabled = () => true,
  readIdleMs = () => DEFAULT_IDLE_MS,
  now = () => Date.now(),
  timers,
  onError = () => {},
} = {}) {
  const clock = timers ?? { setTimeout, clearTimeout }
  const token = { disposed: false }
  const states = new WeakMap()
  const armed = new Set()
  let disposed = false
  let prototype
  let originalConsumeInput
  let patchedConsumeInput

  const enabled = () => {
    try {
      return isEnabled() !== false
    } catch {
      return false
    }
  }
  const idleMs = () => {
    try {
      const value = readIdleMs()
      return Number.isFinite(value) && value >= 0 ? value : DEFAULT_IDLE_MS
    } catch {
      return DEFAULT_IDLE_MS
    }
  }

  const disarm = (state) => {
    if (state.timer !== undefined) {
      clock.clearTimeout(state.timer)
      state.timer = undefined
    }
    armed.delete(state)
  }

  const createState = (terminal) => {
    const state = { lastInputAt: now(), inputEpoch: 0, attemptedEpoch: undefined, timer: undefined, dueAt: undefined }
    states.set(terminal, state)
    return state
  }

  const arm = (terminal, state, delay) => {
    if (disposed || !enabled() || !isAgentTerminal(terminal)) return
    const timeout = idleMs()
    const dueAt = state.lastInputAt + timeout
    if (state.timer !== undefined && state.dueAt === dueAt) return
    disarm(state)
    const wait = delay ?? timeout - (now() - state.lastInputAt)
    const ref = new WeakRef(terminal)
    const timer = clock.setTimeout(() => {
      state.timer = undefined
      armed.delete(state)
      void fire(ref, state)
    }, Math.max(0, wait))
    timer?.unref?.()
    state.timer = timer
    state.dueAt = dueAt
    armed.add(state)
  }

  const fire = async (ref, state) => {
    const terminal = ref.deref()
    if (disposed || terminal === undefined || !enabled()) return
    const timeout = idleMs()
    const elapsed = now() - state.lastInputAt
    if (elapsed < timeout) {
      arm(terminal, state, timeout - elapsed)
      return
    }
    if (!isUserControlled(terminal)) return
    state.attemptedEpoch = state.inputEpoch
    try {
      await terminal.handBack(false)
    } catch (error) {
      onError(error)
    }
  }

  const observe = (terminal, command) => {
    if (disposed || command?.type !== 'write' || command.typed !== true) return
    if (!isAgentTerminal(terminal)) return
    const state = states.get(terminal) ?? createState(terminal)
    state.lastInputAt = now()
    state.inputEpoch += 1
    if (!enabled()) {
      disarm(state)
      return
    }
    arm(terminal, state)
  }

  const wrapInput = (terminal, input) => {
    if (typeof input?.next !== 'function') return input
    const wrapped = {
      async next() {
        const result = await input.next()
        if (!disposed && result?.done !== true) {
          try {
            observe(terminal, result?.value)
          } catch {
            // 观察异常不影响宿主读取输入
          }
        }
        return result
      },
    }
    if (typeof input.return === 'function') wrapped.return = (...args) => input.return(...args)
    if (typeof input.throw === 'function') wrapped.throw = (...args) => input.throw(...args)
    return wrapped
  }

  const isInstalled = () => !disposed
    && prototype !== undefined
    && prototype[CONSUME_MARKER]?.owner === token
    && prototype.consumeInput === patchedConsumeInput

  const install = (terminal) => {
    if (isInstalled()) return true
    if (disposed) return false
    const proto = Object.getPrototypeOf(terminal)
    if (typeof proto?.consumeInput !== 'function') return false
    const owner = proto[CONSUME_MARKER]
    let nextOriginal = proto.consumeInput
    if (owner !== undefined && owner.owner !== token) {
      if (owner.disposed !== true || proto.consumeInput !== owner.patched) return false
      nextOriginal = owner.original
    } else if (owner?.owner === token) {
      return false
    }
    const wrapper = function consumeInput(input, ...rest) {
      return nextOriginal.call(this, disposed ? input : wrapInput(this, input), ...rest)
    }
    proto[CONSUME_MARKER] = { owner: token, original: nextOriginal, patched: wrapper, disposed: false }
    proto.consumeInput = wrapper
    prototype = proto
    originalConsumeInput = nextOriginal
    patchedConsumeInput = wrapper
    return true
  }

  const refresh = (terminal) => {
    if (!isUserControlled(terminal)) {
      const state = states.get(terminal)
      if (state !== undefined) disarm(state)
      return
    }
    const state = states.get(terminal) ?? createState(terminal)
    if (state.attemptedEpoch === state.inputEpoch) return
    arm(terminal, state)
  }

  const ensure = (controller) => {
    let installed = isInstalled()
    for (const owner of controller?.owners?.values?.() ?? []) {
      for (const terminal of owner?.terminals?.values?.() ?? []) {
        if (!installed && install(terminal)) installed = true
        if (!installed) continue
        refresh(terminal)
      }
    }
    return installed
  }

  return {
    install,
    ensure,
    observe,
    get installed() { return isInstalled() },
    /** 当前已排定的空闲计时数,仅用于测试与排查。 */
    get armed() { return armed.size },
    dispose() {
      if (disposed) return
      disposed = true
      token.disposed = true
      for (const state of [...armed]) disarm(state)
      if (prototype === undefined) return
      const marker = prototype[CONSUME_MARKER]
      if (marker?.owner === token) marker.disposed = true
      if (prototype.consumeInput === patchedConsumeInput) {
        prototype.consumeInput = originalConsumeInput
        if (prototype[CONSUME_MARKER]?.owner === token) delete prototype[CONSUME_MARKER]
      }
    },
  }
}

/**
 * 在宿主半区安装:等待 terminalController 的首个终端以取得原型并包装 consumeInput,
 * 同时为安装时已被用户接管的 Agent 终端排定计时。
 * @param ctx - 插件上下文。
 * @param options - isEnabled/readIdleMs/timers 与失败回调。
 * @returns 卸载函数。
 */
export function installTerminalIdleHandBack(ctx, {
  isEnabled = () => true,
  readIdleMs = () => DEFAULT_IDLE_MS,
  timers,
  onError = (error) => {
    console.warn('[dsh-bug-perf] terminal idle handback failed:', error instanceof Error ? error.message : String(error))
  },
} = {}) {
  const clock = timers ?? { now: () => Date.now(), setTimeout, clearTimeout }
  const manager = createTerminalIdleHandBack({
    isEnabled,
    readIdleMs,
    now: clock.now ?? (() => Date.now()),
    timers: clock,
    onError,
  })
  let retry
  const stop = () => {
    if (retry === undefined) return
    clock.clearTimeout(retry)
    retry = undefined
  }
  const schedule = (delay) => {
    if (retry !== undefined) return
    retry = clock.setTimeout(tick, delay)
    retry?.unref?.()
  }
  const tick = () => {
    retry = undefined
    const controller = ctx.get('terminalController')
    const installed = controller !== undefined && manager.ensure(controller)
    let on = true
    try {
      on = isEnabled() !== false
    } catch {
      on = false
    }
    if (!installed) {
      schedule(on ? INSTALL_RETRY_MS : DISABLED_INSTALL_WATCH_MS)
      return
    }
    schedule(on ? AUDIT_INTERVAL_MS : DISABLED_INSTALL_WATCH_MS)
  }
  const dispose = () => {
    stop()
    manager.dispose()
  }
  ctx.effect(() => {
    tick()
    return dispose
  }, 'bug-perf terminal idle handback')
  return dispose
}
