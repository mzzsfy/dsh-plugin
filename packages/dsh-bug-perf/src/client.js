// dsh-bug-perf 浏览器半区:宿主缺陷的运行期兜底。
// 每个补丁独立安装、独立开关、独立失败:任何一项结构不匹配只记录原因,不影响页面与其它补丁。
window.__ModuleLoader__.load({
  id: '@mzzsfy/dsh-bug-perf',
  factory(require) {
    const GATEWAY_CLIENT_ID = '@deepseek-ai/dsh-api-gateway/client'
    const CONFIG_PATH = '/api/dsh-bug-perf/config'
    const CONFIG_TIMEOUT_MS = 2000
    const LOG_PREFIX = '[dsh-bug-perf]'
    const PKG_ID = '@mzzsfy/dsh-bug-perf'
    const DIAG_SAMPLE_MS = 5000
    const DIAG_MAX_SAMPLES = 720
    // 连接统计只保留最近这么多条: 长生命周期页面反复重连时不能无限增长
    const DIAG_MAX_SOCKETS = 64
    const DIAG_DEFAULT_REPORT_EVERY = 12

    // 设置卡片依赖 React;缺失时只跳过 UI,不影响其余补丁
    let React
    try {
      React = require('react')
    } catch {
      React = undefined
    }

    // 与 src/config.mjs 同源;客户端不能 import 共享模块,内联副本由测试对表
    const DEFAULT_CONFIG = {
      configVersion: 3,
      restartCoalesce: { enabled: true, windowMs: 100 },
      terminalWatchdog: { enabled: true, checkMs: 2000, stallMs: 8000, cooldownMs: 60000 },
      terminalCoalesce: { enabled: true, windowMs: 8 },
      terminalSnapshot: { enabled: true, budgetKiB: 512 },
      terminalWidthMeasure: { enabled: true },
      terminalAutoHandBack: { enabled: true, idleMs: 10 * 1000 },
      socketKeepAlive: { enabled: true, intervalMs: 1500 },
      stuckSession: { enabled: true, checkMs: 3000, stallMs: 60000, reconnect: true, maxReconnectAttempts: 2, reconnectIntervalMs: 120000 },
      jobStreamLimit: { enabled: true, base: 32, max: 48 },
      sessionWindow: { enabled: true, maxMessages: 30, minMessages: 30, minTurns: 2 },
      listSlim: { enabled: true },
      listProjectionQuiet: { enabled: true, windowMs: 1000 },
      lowMotion: { enabled: true, keepSpinner: true, spinnerSteps: 8 },
      diag: { enabled: false, reportEvery: DIAG_DEFAULT_REPORT_EVERY },
    }
    const LIMITS = {
      restartCoalesce: { windowMs: { min: 0, max: 2000 } },
      terminalWatchdog: {
        checkMs: { min: 250, max: 60000 },
        stallMs: { min: 1000, max: 600000 },
        cooldownMs: { min: 1000, max: 3600000 },
      },
      terminalCoalesce: { windowMs: { min: 4, max: 500 } },
      terminalSnapshot: { budgetKiB: { min: 64, max: 8 * 1024 } },
      terminalAutoHandBack: { idleMs: { min: 1000, max: 10 * 60 * 1000 } },
      socketKeepAlive: { intervalMs: { min: 500, max: 60000 } },
      stuckSession: {
        checkMs: { min: 250, max: 60000 },
        stallMs: { min: 1000, max: 600000 },
        maxReconnectAttempts: { min: 1, max: 20 },
        reconnectIntervalMs: { min: 500, max: 600000 },
      },
      jobStreamLimit: { base: { min: 4, max: 256 }, max: { min: 4, max: 512 } },
      sessionWindow: { maxMessages: { min: 20, max: 500 }, minMessages: { min: 5, max: 200 }, minTurns: { min: 1, max: 50 } },
      listProjectionQuiet: { windowMs: { min: 1, max: 5000 } },
      lowMotion: { spinnerSteps: { min: 2, max: 60 } },
      diag: { reportEvery: { min: 1, max: DIAG_MAX_SAMPLES } },
    }

    const isSection = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
    const sectionOf = (value) => (isSection(value) ? value : {})
    const booleanOr = (value, fallback) => (typeof value === 'boolean' ? value : fallback)
    const numberWithin = (value, bounds, fallback) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
      if (value < bounds.min) return fallback
      return value > bounds.max ? bounds.max : value
    }
    const numberClamped = (value, bounds, fallback) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
      return Math.min(bounds.max, Math.max(bounds.min, value))
    }
    // 交给宿主的计数参数必须是正安全整数:小数截断后按 numberWithin 规则收敛
    const integerWithin = (value, bounds, fallback) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
      return numberWithin(Math.trunc(value), bounds, fallback)
    }
    const normalizeConfig = (raw) => {
      const input = sectionOf(raw)
      const restart = sectionOf(input.restartCoalesce)
      const watchdog = sectionOf(input.terminalWatchdog)
      const coalesce = sectionOf(input.terminalCoalesce)
      const snapshot = sectionOf(input.terminalSnapshot)
      const widthMeasure = sectionOf(input.terminalWidthMeasure)
      const autoHandBack = sectionOf(input.terminalAutoHandBack)
      const keepAlive = sectionOf(input.socketKeepAlive)
      const stuck = sectionOf(input.stuckSession)
      const jobLimit = sectionOf(input.jobStreamLimit)
      const sessionWindow = sectionOf(input.sessionWindow)
      const listSlim = sectionOf(input.listSlim)
      const listProjectionQuiet = sectionOf(input.listProjectionQuiet)
      const lowMotion = sectionOf(input.lowMotion)
      const diag = sectionOf(input.diag)
      return {
        configVersion: Number.isInteger(input.configVersion) && input.configVersion > 0 ? input.configVersion : DEFAULT_CONFIG.configVersion,
        restartCoalesce: {
          enabled: booleanOr(restart.enabled, DEFAULT_CONFIG.restartCoalesce.enabled),
          windowMs: numberWithin(restart.windowMs, LIMITS.restartCoalesce.windowMs, DEFAULT_CONFIG.restartCoalesce.windowMs),
        },
        terminalWatchdog: {
          enabled: booleanOr(watchdog.enabled, DEFAULT_CONFIG.terminalWatchdog.enabled),
          checkMs: numberWithin(watchdog.checkMs, LIMITS.terminalWatchdog.checkMs, DEFAULT_CONFIG.terminalWatchdog.checkMs),
          stallMs: numberWithin(watchdog.stallMs, LIMITS.terminalWatchdog.stallMs, DEFAULT_CONFIG.terminalWatchdog.stallMs),
          cooldownMs: numberWithin(watchdog.cooldownMs, LIMITS.terminalWatchdog.cooldownMs, DEFAULT_CONFIG.terminalWatchdog.cooldownMs),
        },
        terminalCoalesce: {
          enabled: booleanOr(coalesce.enabled, DEFAULT_CONFIG.terminalCoalesce.enabled),
          windowMs: numberWithin(coalesce.windowMs, LIMITS.terminalCoalesce.windowMs, DEFAULT_CONFIG.terminalCoalesce.windowMs),
        },
        terminalSnapshot: {
          enabled: booleanOr(snapshot.enabled, DEFAULT_CONFIG.terminalSnapshot.enabled),
          budgetKiB: integerWithin(snapshot.budgetKiB, LIMITS.terminalSnapshot.budgetKiB, DEFAULT_CONFIG.terminalSnapshot.budgetKiB),
        },
        terminalWidthMeasure: {
          enabled: booleanOr(widthMeasure.enabled, DEFAULT_CONFIG.terminalWidthMeasure.enabled),
        },
        terminalAutoHandBack: {
          enabled: booleanOr(autoHandBack.enabled, DEFAULT_CONFIG.terminalAutoHandBack.enabled),
          idleMs: numberWithin(autoHandBack.idleMs, LIMITS.terminalAutoHandBack.idleMs, DEFAULT_CONFIG.terminalAutoHandBack.idleMs),
        },
        socketKeepAlive: {
          enabled: booleanOr(keepAlive.enabled, DEFAULT_CONFIG.socketKeepAlive.enabled),
          intervalMs: numberWithin(keepAlive.intervalMs, LIMITS.socketKeepAlive.intervalMs, DEFAULT_CONFIG.socketKeepAlive.intervalMs),
        },
        jobStreamLimit: {
          enabled: booleanOr(jobLimit.enabled, DEFAULT_CONFIG.jobStreamLimit.enabled),
          base: Math.min(
            integerWithin(jobLimit.base, LIMITS.jobStreamLimit.base, DEFAULT_CONFIG.jobStreamLimit.base),
            integerWithin(jobLimit.max, LIMITS.jobStreamLimit.max, DEFAULT_CONFIG.jobStreamLimit.max),
          ),
          max: integerWithin(jobLimit.max, LIMITS.jobStreamLimit.max, DEFAULT_CONFIG.jobStreamLimit.max),
        },
        stuckSession: {
          enabled: booleanOr(stuck.enabled, DEFAULT_CONFIG.stuckSession.enabled),
          checkMs: numberWithin(stuck.checkMs, LIMITS.stuckSession.checkMs, DEFAULT_CONFIG.stuckSession.checkMs),
          stallMs: numberWithin(stuck.stallMs, LIMITS.stuckSession.stallMs, DEFAULT_CONFIG.stuckSession.stallMs),
          reconnect: booleanOr(stuck.reconnect, DEFAULT_CONFIG.stuckSession.reconnect),
          maxReconnectAttempts: numberWithin(stuck.maxReconnectAttempts, LIMITS.stuckSession.maxReconnectAttempts, DEFAULT_CONFIG.stuckSession.maxReconnectAttempts),
          reconnectIntervalMs: numberWithin(stuck.reconnectIntervalMs, LIMITS.stuckSession.reconnectIntervalMs, DEFAULT_CONFIG.stuckSession.reconnectIntervalMs),
        },
        sessionWindow: {
          enabled: booleanOr(sessionWindow.enabled, DEFAULT_CONFIG.sessionWindow.enabled),
          maxMessages: integerWithin(sessionWindow.maxMessages, LIMITS.sessionWindow.maxMessages, DEFAULT_CONFIG.sessionWindow.maxMessages),
          minMessages: integerWithin(sessionWindow.minMessages, LIMITS.sessionWindow.minMessages, DEFAULT_CONFIG.sessionWindow.minMessages),
          minTurns: integerWithin(sessionWindow.minTurns, LIMITS.sessionWindow.minTurns, DEFAULT_CONFIG.sessionWindow.minTurns),
        },
        listSlim: {
          enabled: booleanOr(listSlim.enabled, DEFAULT_CONFIG.listSlim.enabled),
        },
        listProjectionQuiet: {
          enabled: booleanOr(listProjectionQuiet.enabled, DEFAULT_CONFIG.listProjectionQuiet.enabled),
          windowMs: numberWithin(listProjectionQuiet.windowMs, LIMITS.listProjectionQuiet.windowMs, DEFAULT_CONFIG.listProjectionQuiet.windowMs),
        },
        lowMotion: {
          enabled: booleanOr(lowMotion.enabled, DEFAULT_CONFIG.lowMotion.enabled),
          keepSpinner: booleanOr(lowMotion.keepSpinner, DEFAULT_CONFIG.lowMotion.keepSpinner),
          spinnerSteps: integerWithin(lowMotion.spinnerSteps, LIMITS.lowMotion.spinnerSteps, DEFAULT_CONFIG.lowMotion.spinnerSteps),
        },
        diag: {
          enabled: booleanOr(diag.enabled, DEFAULT_CONFIG.diag.enabled),
          reportEvery: numberClamped(diag.reportEvery, LIMITS.diag.reportEvery, DEFAULT_CONFIG.diag.reportEvery),
        },
      }
    }

    const timers = {
      now: () => performance.now(),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (id) => clearInterval(id),
    }

    const RESTART_MARKER = Symbol.for('@mzzsfy/dsh-bug-perf/restart-coalesce')
    const WATCHDOG_MARKER = Symbol.for('@mzzsfy/dsh-bug-perf/terminal-watchdog')

    // 同一 Remote stream 在窗口内的重复 restart 合并为一次尾随执行:
    // restart 无参数, 最新一次即可代表期间的构建请求。
    const installRestartCoalesce = ({ RemoteStream, windowMs, timers: clock }) => {
      const proto = RemoteStream?.prototype
      if (proto === undefined || typeof proto.restart !== 'function') {
        return { installed: false, reason: 'RemoteStream.restart missing' }
      }
      if (proto[RESTART_MARKER] !== undefined) return { installed: false, reason: 'already installed' }
      const original = proto.restart
      const token = {}
      const states = new WeakMap()
      // 在途尾随定时器: 卸载时一并取消, 否则 HMR 会留下旧闭包继续调用重启
      const pendingTimers = new Set()
      const patched = function coalescedRestart() {
        const now = clock.now()
        let state = states.get(this)
        if (state === undefined) {
          state = { last: -Infinity, pending: undefined }
          states.set(this, state)
        }
        if (now - state.last >= windowMs) {
          if (state.pending !== undefined) {
            clock.clearTimeout(state.pending)
            pendingTimers.delete(state.pending)
            state.pending = undefined
          }
          state.last = now
          return original.call(this)
        }
        if (state.pending === undefined) {
          const timer = clock.setTimeout(() => {
            pendingTimers.delete(timer)
            state.pending = undefined
            state.last = clock.now()
            try {
              original.call(this)
            } catch {
              // 实例已释放:尾随调用没有可重建的 generation
            }
          }, windowMs - (now - state.last))
          state.pending = timer
          pendingTimers.add(timer)
        }
      }
      proto[RESTART_MARKER] = token
      proto.restart = patched
      // 只还原本代包装: 后装实例的包装由它自己的卸载路径负责
      const dispose = () => {
        for (const timer of pendingTimers) clock.clearTimeout(timer)
        pendingTimers.clear()
        if (proto.restart !== patched) return
        proto.restart = original
        if (proto[RESTART_MARKER] === token) delete proto[RESTART_MARKER]
      }
      return { installed: true, dispose }
    }

    const installRestartCoalesceFromRequire = ({ requireImpl, windowMs, timers: clock }) => {
      try {
        const gateway = requireImpl(GATEWAY_CLIENT_ID)
        return installRestartCoalesce({ RemoteStream: gateway?.RemoteStream, windowMs, timers: clock })
      } catch (error) {
        return { installed: false, reason: `gateway client unavailable: ${error instanceof Error ? error.message : String(error)}` }
      }
    }

    // 终端视图健康判定:纯函数,便于单测与现场排障。
    // armed 表示该视图在本端曾持有写权;只读旁观视图不自动抢控制权。
    const watchdogTick = ({ view, state, options, now, visible }) => {
      const snapshot = view.state.getSnapshot()
      if (!visible) {
        state.changedAt = now
        return 'hidden'
      }
      if (view.revision !== state.revision) {
        state.revision = view.revision
        state.changedAt = now
        if (snapshot.writable === true) state.armed = true
        return 'progress'
      }
      if (snapshot.writable === true) {
        state.armed = true
        state.changedAt = now
        return 'progress'
      }
      // 进程结束/失败后视图仍可能保持 connected 且不再有新 revision, 不应按输出停滞重连
      if (snapshot.info !== undefined && snapshot.info.state !== 'running') {
        state.changedAt = now
        return 'inactive'
      }
      if (!state.armed) {
        state.changedAt = now
        return 'idle'
      }
      if (snapshot.phase !== 'connected') {
        state.changedAt = now
        return 'not-connected'
      }
      if (view.pendingRender !== undefined) {
        state.changedAt = now
        return 'pending-render'
      }
      if (view.stream === undefined) {
        state.changedAt = now
        return 'no-stream'
      }
      if (now - state.changedAt < options.stallMs) return 'idle'
      if (now - state.healedAt < options.cooldownMs) return 'cooldown'
      state.healedAt = now
      state.armed = false
      return 'heal'
    }

    const installTerminalWatchdog = ({ holder, options, timers: clock, isVisible }) => {
      if (holder === undefined || typeof holder.view !== 'function') {
        return { installed: false, reason: 'webTerminals.view missing' }
      }
      if (holder[WATCHDOG_MARKER] !== undefined) return { installed: false, reason: 'already installed' }
      const token = {}
      const monitors = new WeakMap()
      // 每个被监控视图一条检查节拍; 卸载时统一清掉, 否则 HMR 后旧闭包继续重连
      const intervals = new Set()
      const monitor = (view) => {
        if (view === undefined || monitors.has(view)) return
        const state = { revision: view.revision, changedAt: clock.now(), armed: false, healedAt: -Infinity }
        monitors.set(view, state)
        const interval = clock.setInterval(() => {
          try {
            const decision = watchdogTick({ view, state, options, now: clock.now(), visible: isVisible() })
            if (decision === 'heal') {
              console.warn(`${LOG_PREFIX} terminal stalled, reconnecting`, { sessionId: view.sessionId, id: view.id })
              view.connect()
            }
          } catch (error) {
            console.warn(`${LOG_PREFIX} watchdog tick failed:`, error instanceof Error ? error.message : String(error))
          }
        }, options.checkMs)
        intervals.add(interval)
        view.lifetime?.signal?.addEventListener?.('abort', () => {
          intervals.delete(interval)
          clock.clearInterval(interval)
        }, { once: true })
      }
      try {
        for (const views of holder.views?.values?.() ?? []) for (const view of views.values()) monitor(view)
      } catch {
        // 视图表结构随宿主版本变化:已有视图漏检,新建视图仍由包装覆盖
      }
      const hadOwnView = Object.prototype.hasOwnProperty.call(holder, 'view')
      const previous = holder.view
      const patched = (...args) => {
        const view = previous.apply(holder, args)
        monitor(view)
        return view
      }
      holder[WATCHDOG_MARKER] = token
      holder.view = patched
      // 服务属性读取可能被依赖追踪代理包成新引用, 按实例上的属性描述符判归属
      const dispose = () => {
        for (const interval of intervals) clock.clearInterval(interval)
        intervals.clear()
        if (Object.getOwnPropertyDescriptor(holder, 'view')?.value === patched) {
          if (hadOwnView) holder.view = previous
          else delete holder.view
        }
        if (holder[WATCHDOG_MARKER] === token) delete holder[WATCHDOG_MARKER]
      }
      return { installed: true, dispose }
    }

    const PLUGIN_ID = '@mzzsfy/dsh-bug-perf'
    const REMOTE_MUX_PATH = '/api/remote.mux'
    const KEEPALIVE_MARKER = Symbol.for('@mzzsfy/dsh-bug-perf/socket-keepalive')
    const STUCK_MARKER = Symbol.for('@mzzsfy/dsh-bug-perf/stuck-session')
    const KEEPALIVE_STREAM_PREFIX = 'dsh-bug-perf-keepalive'
    const FRAME_TYPE_PREFIX = '{"type":"'
    const STREAM_ID_KEY = '"streamId":"'
    const ENDPOINT_KEY = '"endpoint":"'
    // 事件循环探测: 延迟超过该值视为主线程被占满; 单次渲染长任务不算假死
    const DIAG_BLOCK_MS = 5000
    const DIAG_PROBE_MS = 2000
    const DIAG_REPORT_PATH = '/api/dsh-bug-perf/diag'
    // 定时器检查节拍: 实际发送间隔由可变的 intervalMs 决定
    const KEEPALIVE_TICK_MS = 500
    // 只有协议级关闭码才可能是宿主拒绝保活帧; 链路断开与主动关闭不计入
    const PROTOCOL_CLOSE_CODES = Object.freeze([1002, 1003, 1007, 1008, 1009, 1011])
    const BREAKER_STRIKES = 2
    // 连接健康存活这么多倍间隔后清零累计, 避免历史事件把补丁永久禁用
    const BREAKER_RECOVER_INTERVALS = 10
    const STUCK_NOTICE_ID = 'dsh-bug-perf-stuck'
    // 每类样式独占标记: 设置卡片样式与本插件其它样式同用 data-plugin 归属标记,
    // 只按 data-plugin 判重会让先注入的那类把后一类短路掉
    const STUCK_STYLE_ID = 'dsh-bug-perf-stuck-style'
    const STUCK_STYLE_MARKER = 'stuck'
    const SETTINGS_STYLE_MARKER = 'settings'
    const STUCK_HINT_TEXTS = ['载入历史…', 'Loading history…']
    const STUCK_MESSAGE_SELECTOR = '[data-chat-flow-key]'
    const STUCK_CSS = [
      '.bp-stuck{--bp-bg:var(--dsw-alias-bg-layer-1);--bp-border-strong:var(--dsw-alias-border-l3);--bp-text:var(--dsw-alias-label-primary);--bp-text-sub:var(--dsw-alias-label-secondary);--bp-accent:var(--dsw-alias-brand-primary);--bp-hover:var(--dsw-alias-interactive-bg-hover);--bp-radius-sm:var(--dsw-radius-sm);--bp-shadow:var(--dsw-shadow-lv3);position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:2147483000;display:flex;align-items:center;gap:8px;padding:8px 12px;border-radius:var(--bp-radius-sm);background:var(--bp-bg);border:.5px solid var(--bp-border-strong);box-shadow:var(--bp-shadow);color:var(--bp-text);font-size:12px;line-height:18px}',
      '.bp-stuck__text{color:var(--bp-text-sub)}',
      '.bp-stuck__action{min-height:24px;padding:0 10px;border-radius:var(--bp-radius-sm);border:1px solid var(--bp-border-strong);background:transparent;color:var(--bp-accent);font:inherit;font-size:12px;line-height:18px;cursor:pointer}',
      '.bp-stuck__action:hover{background:var(--bp-hover)}',
      '.bp-stuck__action:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:2px}',
    ].join('')

    // 只读诊断: 记录帧计数、消息速率、活跃流与页面规模, 用于定位“越用越卡”。
    // 不解析完整帧、不改动任何流, 采样保留最近 DIAG_MAX_SAMPLES 个点。
    const createDiag = (clock) => ({
      startedAt: clock.now(),
      enabled: false,
      sockets: [],
      samples: [],
      longTasks: [],
      errors: [],
      totals: { opened: 0, closed: 0, messages: 0, sent: 0 },
    })

    const activeStreams = (sockets) => {
      let total = 0
      for (const socket of sockets) {
        for (const count of Object.values(socket.streams)) total += count
      }
      return total
    }

    // 环形缓冲: 诊断只服务现场排查, 超出窗口的旧连接统计直接淘汰
    const recordSocket = (diag, stats) => {
      diag.sockets.push(stats)
      while (diag.sockets.length > DIAG_MAX_SOCKETS) diag.sockets.shift()
    }

    const reportDiag = (win, diag) => {
      const fetchImpl = win.fetch
      if (typeof fetchImpl !== 'function') return
      const payload = {
        at: Date.now(),
        path: win.location?.pathname ?? '',
        totals: diag.totals,
        last: diag.samples.slice(-6),
        blockedMs: diag.blockedMs ?? 0,
        longTasks: diag.longTasks.slice(-8),
        errors: diag.errors.slice(-4),
      }
      try {
        // 副作用路由按写路由约束: POST + JSON, 由宿主闸门做同源与 content-type 校验
        void fetchImpl(DIAG_REPORT_PATH, {
          method: 'POST',
          cache: 'no-store',
          keepalive: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }).catch(() => { })
      } catch {
        // 上报失败不影响页面
      }
    }

    const startDiagSampling = ({ win, clock, diag, doc }) => {
      const heapq = () => {
        const memory = win.performance?.memory
        return memory === undefined ? undefined : Math.round(memory.usedJSHeapSize / 1048576)
      }
      const sample = () => {
        const live = diag.sockets.filter((socket) => !socket.closed)
        diag.samples.push({
          t: Math.round(clock.now()),
          heapMB: heapq(),
          nodes: doc?.querySelectorAll?.('*').length,
          sockets: diag.sockets.length,
          liveSockets: live.length,
          activeStreams: activeStreams(live),
          messages: diag.totals.messages,
          sent: diag.totals.sent,
        })
        if (diag.samples.length > DIAG_MAX_SAMPLES) diag.samples.shift()
      }
      sample()
      const timer = clock.setInterval(sample, DIAG_SAMPLE_MS)
      const schedule = win.setTimeout
      let probe
      if (typeof schedule === 'function') {
        probe = clock.setInterval(() => {
          const started = clock.now()
          schedule(() => {
            const delay = clock.now() - started
            if (delay < DIAG_BLOCK_MS) return
            diag.blockedAt = clock.now()
            diag.blockedMs = Math.round(delay)
          }, 0)
        }, DIAG_PROBE_MS)
      }
      const observer = win.PerformanceObserver === undefined ? undefined : new win.PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          diag.longTasks.push({ t: Math.round(clock.now()), ms: Math.round(entry.duration) })
          if (diag.longTasks.length > DIAG_MAX_SAMPLES) diag.longTasks.shift()
        }
      })
      try { observer?.observe({ entryTypes: ['longtask'] }) } catch { }
      const onError = (event) => {
        diag.errors.push(String(event?.message ?? '').slice(0, 200))
        if (diag.errors.length > DIAG_MAX_SAMPLES) diag.errors.shift()
      }
      win.addEventListener?.('error', onError)
      // 采样面全部可撤: 定时器、观察器与错误监听缺一都会在 HMR 后按代数叠加
      const dispose = () => {
        clock.clearInterval(timer)
        if (probe !== undefined) clock.clearInterval(probe)
        try { observer?.disconnect() } catch { }
        win.removeEventListener?.('error', onError)
      }
      return { timer, observer, dispose }
    }

    // 采样与上报分离:关闭上报只停请求,内存采样继续供现场排查(window.__dshBugPerf)
    const startDiagReporting = ({ win, clock, diag, options }) => {
      if (options?.enabled !== true) {
        diag.enabled = false
        return { enabled: false, reason: 'disabled' }
      }
      const everyMs = options.reportEvery * DIAG_SAMPLE_MS
      const timer = clock.setInterval(() => reportDiag(win, diag), everyMs)
      diag.enabled = true
      return {
        enabled: true,
        timer,
        dispose: () => {
          clock.clearInterval(timer)
          diag.enabled = false
        },
      }
    }

    // 宿主心跳为固定短周期且丢两次即 terminate, 经反代时 pong 常被链路吞掉。
    // 客户端在会话流连接上按间隔发一条未知 streamId 的 item 帧: 宿主收到任意帧都会刷新存活标记,
    // 未知 streamId 的 item 在宿主侧被忽略, 不改动任何流的状态。
    // 只在连接空闲(客户端自己没有上行帧)时补帧; 覆盖范围仅限安装之后新建的连接。
    const installSocketKeepAlive = ({ win, options, clock, onDisabled, diag }) => {
      const Native = win?.WebSocket
      if (typeof Native !== 'function') return { installed: false, reason: 'WebSocket unavailable' }
      if (options?.enabled === false) return { installed: false, reason: 'disabled' }
      if (Native[KEEPALIVE_MARKER] !== undefined) return { installed: false, reason: 'already installed' }
      const state = { intervalMs: options.intervalMs, timers: new Set(), strikes: 0, disabled: false, disabledReason: undefined }
      let Wrapped
      const disable = (reason) => {
        if (state.disabled) return
        state.disabled = true
        state.disabledReason = reason
        for (const id of state.timers) clock.clearInterval(id)
        state.timers.clear()
        if (win.WebSocket === Wrapped) win.WebSocket = Native
        if (Native[KEEPALIVE_MARKER] === Wrapped) delete Native[KEEPALIVE_MARKER]
        console.warn(`${LOG_PREFIX} socket keepalive disabled: ${reason}`)
        onDisabled?.(reason)
      }
      const nextStreamId = () => `${KEEPALIVE_STREAM_PREFIX}-${clock.now()}-${Math.random().toString(36).slice(2)}`
      // 只读帧统计: 用字符串扫描代替整帧解析, 用于观察活跃流与帧速率, 不改动任何流
      const readFrame = (raw) => {
        if (typeof raw !== 'string' || !raw.startsWith(FRAME_TYPE_PREFIX)) return undefined
        const typeEnd = raw.indexOf('"', FRAME_TYPE_PREFIX.length)
        if (typeEnd < 0) return undefined
        const type = raw.slice(FRAME_TYPE_PREFIX.length, typeEnd)
        const idAt = raw.indexOf(STREAM_ID_KEY)
        const streamId = idAt < 0 ? '' : raw.slice(idAt + STREAM_ID_KEY.length, raw.indexOf('"', idAt + STREAM_ID_KEY.length))
        const endpointAt = raw.indexOf(ENDPOINT_KEY)
        const endpoint = endpointAt < 0 ? '' : raw.slice(endpointAt + ENDPOINT_KEY.length, raw.indexOf('"', endpointAt + ENDPOINT_KEY.length))
        return { type, streamId, endpoint }
      }
      const trackFrame = (socket, raw) => {
        const frame = readFrame(raw)
        if (frame === undefined) return
        if (frame.type === 'open') {
          const endpoint = frame.endpoint === '' ? 'unknown' : frame.endpoint
          socket.byStream.set(frame.streamId, endpoint)
          socket.streams[endpoint] = (socket.streams[endpoint] ?? 0) + 1
          return
        }
        if (frame.type !== 'end' && frame.type !== 'cancel') return
        const endpoint = socket.byStream.get(frame.streamId)
        if (endpoint === undefined) return
        socket.byStream.delete(frame.streamId)
        socket.streams[endpoint] = (socket.streams[endpoint] ?? 0) - 1
      }
      Wrapped = class KeepAliveSocket extends Native {
        constructor(...args) {
          super(...args)
          if (state.disabled) return
          let path
          try { path = new URL(String(args[0]), win.location?.href ?? 'https://localhost/').pathname } catch { return }
          if (path !== REMOTE_MUX_PATH) return
          const openedAt = clock.now()
          const site = { lastUpstreamAt: openedAt, lastKeepAliveAt: openedAt, keepAliveSent: false }
          const socketStats = diag === undefined ? undefined : { streams: {}, byStream: new Map(), openedAt: clock.now(), closed: false }
          if (socketStats !== undefined) {
            recordSocket(diag, socketStats)
            diag.totals.opened += 1
          }
          this.addEventListener('message', (event) => {
            if (socketStats === undefined) return
            trackFrame(socketStats, event?.data)
            diag.totals.messages += 1
          })
          this.addEventListener('close', () => {
            if (socketStats === undefined || socketStats.closed) return
            socketStats.closed = true
            diag.totals.closed += 1
          })
          const rawSend = this.send.bind(this)
          this.send = (data) => {
            site.lastUpstreamAt = clock.now()
            if (socketStats !== undefined) {
              trackFrame(socketStats, data)
              diag.totals.sent += 1
            }
            return rawSend(data)
          }
          const timer = clock.setInterval(() => {
            if (state.disabled || this.readyState !== Native.OPEN) return
            const now = clock.now()
            if (state.strikes > 0 && now - openedAt >= state.intervalMs * BREAKER_RECOVER_INTERVALS) state.strikes = 0
            if (now - Math.max(site.lastUpstreamAt, site.lastKeepAliveAt) < state.intervalMs) return
            try {
              rawSend(JSON.stringify({ type: 'item', streamId: nextStreamId(), value: 0 }))
              site.lastKeepAliveAt = now
              site.keepAliveSent = true
            } catch {
              // 已进入关闭流程: 交给 close 事件清理
            }
          }, KEEPALIVE_TICK_MS)
          state.timers.add(timer)
          this.addEventListener('close', (event) => {
            clock.clearInterval(timer)
            state.timers.delete(timer)
            if (state.disabled || !site.keepAliveSent || !PROTOCOL_CLOSE_CODES.includes(event?.code)) return
            state.strikes += 1
            if (state.strikes >= BREAKER_STRIKES) disable('protocol closed the connection after a keepalive frame')
          })
        }
      }
      Native[KEEPALIVE_MARKER] = Wrapped
      win.WebSocket = Wrapped
      const uninstall = () => disable('disabled')
      return {
        installed: true,
        state,
        setIntervalMs: (ms) => { state.intervalMs = ms },
        uninstall,
        // 统一还原句柄名: 生命周期收集端只认 dispose; 卸载与配置关闭要能分开辨认
        dispose: () => disable('unloaded'),
      }
    }

    const TERMINAL_WIDTH_MARKER = Symbol.for('@mzzsfy/dsh-bug-perf/terminal-width-measure')
    const TERMINAL_WIDTH_CLASS = 'xterm-char-measure-element'
    const TERMINAL_WIDTH_IFRAME_ID = 'dsh-bug-perf-terminal-width-measure'
    const TERMINAL_WIDTH_CACHE_LIMIT = 8192
    const TERMINAL_WIDTH_IFRAME_WIDTH_PX = 1200
    const TERMINAL_WIDTH_IFRAME_HEIGHT_PX = 200
    const TERMINAL_WIDTH_IFRAME_OFFSET_PX = 10000
    const TERMINAL_WIDTH_IFRAME_STYLE = [
      'display:block!important',
      'position:fixed!important',
      `left:-${TERMINAL_WIDTH_IFRAME_OFFSET_PX}px!important`,
      'top:0!important',
      `width:${TERMINAL_WIDTH_IFRAME_WIDTH_PX}px!important`,
      `height:${TERMINAL_WIDTH_IFRAME_HEIGHT_PX}px!important`,
      'border:0!important',
      'visibility:hidden!important',
      'pointer-events:none!important',
    ].join(';')
    // 只复制文本宽度依赖的样式; 不复制 width/min-width 等已计算尺寸属性, 避免把源元素宽度带入镜像
    const WIDTH_STYLE_PROPERTIES = Object.freeze([
      'font-family', 'font-size', 'font-weight', 'font-style', 'font-stretch',
      'font-kerning', 'font-optical-sizing', 'font-size-adjust',
      'font-feature-settings', 'font-variation-settings',
      'font-variant-caps', 'font-variant-ligatures', 'font-variant-numeric',
      'font-variant-east-asian', 'font-variant-position', 'font-variant-alternates',
      'letter-spacing', 'word-spacing', 'text-transform', 'text-rendering', 'text-indent',
      'direction', 'white-space', 'display', 'box-sizing',
      'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
      'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
      'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style',
    ])
    // 镜像脱离文档流且宽度自动, 复刻 xterm 测量元素(absolute + 自适应宽度)的内容宽度语义
    const TERMINAL_WIDTH_MIRROR_LAYOUT = Object.freeze([
      ['position', 'absolute'],
      ['left', '0px'],
      ['top', '0px'],
      ['right', 'auto'],
      ['bottom', 'auto'],
      ['width', 'auto'],
      ['min-width', '0px'],
      ['max-width', 'none'],
    ])
    const FONT_LOADING_EVENTS = Object.freeze(['loading', 'loadingdone', 'loadingerror'])
    const TERMINAL_WIDTH_STORAGE_KEY = 'dsh-bug-perf.terminal-width-measure'
    const TERMINAL_WIDTH_STORAGE_VERSION = 1
    const TERMINAL_WIDTH_PERSIST_DELAY_MS = 1000
    const TERMINAL_WIDTH_MEASURE_REPEAT = 32
    const TERMINAL_WIDTH_PREWARM_SLICE = 128
    const TERMINAL_WIDTH_MAX_OFFSET_WIDTH = 2 ** 31 - 1
    const TERMINAL_WIDTH_HASH_PRIMARY_SEED = 0x811c9dc5
    const TERMINAL_WIDTH_HASH_SECONDARY_SEED = 0xc2b2ae35
    const TERMINAL_WIDTH_HASH_PRIMARY_PRIME = 0x01000193
    const TERMINAL_WIDTH_HASH_SECONDARY_PRIME = 0x85ebca6b
    // 首次轻载只预热常见终端字符; 终端实际出现的新字符仍按需测宽并持久化
    const TERMINAL_WIDTH_PREWARM_RANGES = Object.freeze([
      [0x20, 0x7e],
      [0xa0, 0xff],
      [0x2000, 0x206f],
      [0x2190, 0x21ff],
      [0x2500, 0x257f],
      [0x2580, 0x25ff],
      [0x2600, 0x27bf],
    ])
    const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

    // 只接纳 xterm 的单字重复测量。两组字形可能使用不同的回退字体，必须分别校验。
    const terminalWidthProbes = (text) => {
      if (text.length !== TERMINAL_WIDTH_MEASURE_REPEAT || text !== text[0].repeat(TERMINAL_WIDTH_MEASURE_REPEAT)) return undefined
      if (/[!-~]/.test(text[0])) return 'Wi0@'
      if (/[\u4e00-\u9fa5]/.test(text[0])) return '一中漢'
      return undefined
    }
    const createWidthCanvas = (win, meta) => {
      if (typeof win.OffscreenCanvas !== 'function' || !Number.isFinite(meta.dpr) || meta.dpr <= 0) return null
      const css = Object.fromEntries(meta.properties)
      const size = Number.parseFloat(css['font-size'])
      if (!(size > 0) || !css['font-size'].endsWith('px') || !/(?:^|,)\s*monospace$/i.test(css['font-family'])
        || !['normal', 'italic'].includes(css['font-style']) || !['400', '700'].includes(css['font-weight'])
        || css.display !== 'block' || css.direction !== 'ltr' || css['white-space'] !== 'pre'
        || css['font-kerning'] !== 'none' || css['font-stretch'] !== '100%' || css['font-size-adjust'] !== 'none'
        || css['font-optical-sizing'] !== 'auto' || css['text-transform'] !== 'none' || css['text-rendering'] !== 'auto'
        || !['normal', '0px'].includes(css['letter-spacing']) || !['normal', '0px'].includes(css['word-spacing'])
        || ['text-indent', 'padding-left', 'padding-right', 'border-left-width', 'border-right-width'].some(name => css[name] !== '0px')
        || meta.properties.some(([name, value]) => /^font-(variant-|feature-|variation-)/.test(name) && value !== 'normal')) return null

      const ctx = new win.OffscreenCanvas(1, 1).getContext('2d')
      if (!ctx || !('fontKerning' in ctx) || (meta.lang && !('lang' in ctx))) return null
      if (meta.lang) ctx.lang = meta.lang
      ctx.direction = css.direction
      ctx.fontKerning = css['font-kerning']
      // 按设备像素设字号，最后再还原 CSS 像素。不同环境取整策略不同，仍须和镜像比对。
      ctx.font = `${css['font-style']} ${css['font-weight']} ${size * meta.dpr}px ${css['font-family']}`
      return { ctx, verified: new Map() }
    }

    // xterm WidthCache 对每个新字符/样式设置测量文本并读测量元素 offsetWidth,
    // 在生产大会话页上每次都会强制主文档布局。这里拦截该测量元素:
    // 虚拟化测量文本避免写主文档，冷字符由校验过的 Canvas 或同源镜像计算，按样式/文本跨实例复用。
    const installTerminalWidthMeasure = ({ win, options, doc: providedDoc }) => {
      if (options?.enabled === false) return { installed: false, reason: 'disabled' }
      const proto = win?.HTMLElement?.prototype
      if (proto === undefined || proto === null) return { installed: false, reason: 'HTMLElement unavailable' }
      if (proto[TERMINAL_WIDTH_MARKER] !== undefined) return { installed: false, reason: 'already installed' }
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'offsetWidth')
      if (descriptor === undefined || typeof descriptor.get !== 'function') {
        return { installed: false, reason: 'HTMLElement.offsetWidth getter missing' }
      }
      const doc = providedDoc ?? win?.document
      if (doc === undefined || doc === null || typeof doc.createElement !== 'function' || doc.body === undefined || doc.body === null) {
        return { installed: false, reason: 'document unavailable' }
      }
      if (typeof win.getComputedStyle !== 'function') {
        return { installed: false, reason: 'getComputedStyle unavailable' }
      }
      const nodeProto = win.Node?.prototype
      const textDescriptor = nodeProto === undefined || nodeProto === null
        ? undefined
        : Object.getOwnPropertyDescriptor(nodeProto, 'textContent')
      if (textDescriptor === undefined || typeof textDescriptor.get !== 'function' || typeof textDescriptor.set !== 'function') {
        return { installed: false, reason: 'Node.textContent accessor missing' }
      }
      const nativeGet = descriptor.get
      const nativeTextGet = textDescriptor.get
      const nativeTextSet = textDescriptor.set
      const getComputedStyleImpl = win.getComputedStyle
      const token = {}
      let active = true
      let failed = false
      let bridge
      let currentMeta
      let styleVersion = 0
      const metas = new WeakMap()
      const virtualTexts = new Map()
      const widthCache = new Map()
      const widthCacheKey = (meta, text) => `${meta.styleKey}\u0000${text}`
      const readCachedWidth = (meta, text) => {
        const key = widthCacheKey(meta, text)
        const cached = widthCache.get(key)
        if (cached === undefined) return undefined
        widthCache.delete(key)
        widthCache.set(key, cached)
        return cached
      }
      const writeCachedWidth = (meta, text, width) => {
        const key = widthCacheKey(meta, text)
        if (widthCache.has(key)) widthCache.delete(key)
        widthCache.set(key, width)
        while (widthCache.size > TERMINAL_WIDTH_CACHE_LIMIT) {
          widthCache.delete(widthCache.keys().next().value)
        }
      }
      // 跨刷新持久化只保存样式签名/DPR 与文本哈希对应的宽度,存储不可用时退回本页内存缓存。
      let stopPrewarm = () => { }
      let prewarmFinished = false
      let pageHideBound = false
      const textHash = (text) => {
        let first = TERMINAL_WIDTH_HASH_PRIMARY_SEED
        let second = TERMINAL_WIDTH_HASH_SECONDARY_SEED
        for (let index = 0; index < text.length; index += 1) {
          const code = text.charCodeAt(index)
          first = Math.imul(first ^ code, TERMINAL_WIDTH_HASH_PRIMARY_PRIME)
          second = Math.imul(second ^ code, TERMINAL_WIDTH_HASH_SECONDARY_PRIME)
        }
        return `${(first >>> 0).toString(36)}:${(second >>> 0).toString(36)}:${text.length.toString(36)}`
      }
      const persisted = {
        loaded: false,
        storageResolved: false,
        storage: undefined,
        styles: new Map(),
        entries: 0,
        dirty: false,
        timer: undefined,
      }
      const resolveStorage = () => {
        if (persisted.storageResolved) return persisted.storage
        persisted.storageResolved = true
        try {
          const storage = win.localStorage
          if (storage !== null && storage !== undefined
            && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
            persisted.storage = storage
          }
        } catch { }
        return persisted.storage
      }
      // offsetWidth 为 32 位有符号整型; 拒绝非整数/越界值, 避免损坏条目长期遮蔽重测。
      const isValidPersistedWidth = (width) => Number.isSafeInteger(width) && width >= 0 && width <= TERMINAL_WIDTH_MAX_OFFSET_WIDTH
      const persistedStyleEntries = (styleSignature) => {
        let entries = persisted.styles.get(styleSignature)
        if (entries === undefined) {
          entries = new Map()
          persisted.styles.set(styleSignature, entries)
        }
        return entries
      }
      const trimPersisted = () => {
        while (persisted.entries > TERMINAL_WIDTH_CACHE_LIMIT) {
          const styleSignature = persisted.styles.keys().next().value
          const entries = persisted.styles.get(styleSignature)
          entries.delete(entries.keys().next().value)
          persisted.entries -= 1
          if (entries.size === 0) persisted.styles.delete(styleSignature)
        }
      }
      const loadPersisted = () => {
        if (persisted.loaded) return
        persisted.loaded = true
        const storage = resolveStorage()
        if (storage === undefined) return
        let raw
        try {
          raw = storage.getItem(TERMINAL_WIDTH_STORAGE_KEY)
        } catch {
          persisted.storage = undefined
          return
        }
        if (typeof raw !== 'string' || raw === '') return
        let parsed
        try {
          parsed = JSON.parse(raw)
        } catch {
          return
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
        if (parsed.version !== TERMINAL_WIDTH_STORAGE_VERSION) return
        const styles = parsed.styles
        if (styles === null || typeof styles !== 'object' || Array.isArray(styles)) return
        for (const [styleSignature, entries] of Object.entries(styles)) {
          if (persisted.entries >= TERMINAL_WIDTH_CACHE_LIMIT) return
          if (typeof styleSignature !== 'string' || styleSignature === ''
            || entries === null || typeof entries !== 'object' || Array.isArray(entries)) continue
          for (const [hash, width] of Object.entries(entries)) {
            if (persisted.entries >= TERMINAL_WIDTH_CACHE_LIMIT) return
            if (typeof hash !== 'string' || hash === '' || !isValidPersistedWidth(width)) continue
            const styleEntries = persistedStyleEntries(styleSignature)
            if (styleEntries.has(hash)) continue
            styleEntries.set(hash, width)
            persisted.entries += 1
          }
        }
      }
      const flushPersisted = () => {
        if (persisted.timer !== undefined) {
          try { win.clearTimeout?.(persisted.timer) } catch { }
          persisted.timer = undefined
        }
        if (!persisted.dirty || persisted.storage === undefined) return
        const styles = {}
        for (const [styleSignature, entries] of persisted.styles) {
          if (entries.size > 0) styles[styleSignature] = Object.fromEntries(entries)
        }
        try {
          persisted.storage.setItem(TERMINAL_WIDTH_STORAGE_KEY, JSON.stringify({
            version: TERMINAL_WIDTH_STORAGE_VERSION,
            styles,
          }))
          persisted.dirty = false
        } catch {
          persisted.storage = undefined
          persisted.dirty = false
        }
      }
      const schedulePersistedFlush = () => {
        if (persisted.timer !== undefined || persisted.storage === undefined) return
        if (typeof win.setTimeout !== 'function') {
          flushPersisted()
          return
        }
        persisted.timer = win.setTimeout(() => {
          persisted.timer = undefined
          flushPersisted()
        }, TERMINAL_WIDTH_PERSIST_DELAY_MS)
      }
      const readPersistedWidth = (meta, text) => {
        loadPersisted()
        const entries = persisted.styles.get(meta.styleSignature)
        return entries === undefined ? undefined : entries.get(textHash(text))
      }
      const rememberPersistedWidth = (meta, text, width) => {
        loadPersisted()
        if (persisted.storage === undefined) return
        const entries = persistedStyleEntries(meta.styleSignature)
        const hash = textHash(text)
        if (entries.has(hash)) return
        entries.set(hash, width)
        persisted.entries += 1
        trimPersisted()
        persisted.dirty = true
        schedulePersistedFlush()
      }
      const handlePageHide = () => { flushPersisted() }

      // 只拦截测量元素自身的 textContent: xterm 写入的临时测量文本留在虚拟状态,
      // 不再触碰主文档节点, 否则随后读取 iframe 仍会连带刷新主文档布局。
      const releaseVirtualText = (element) => {
        const state = virtualTexts.get(element)
        if (state === undefined) return
        virtualTexts.delete(element)
        try { nativeTextSet.call(element, state.text) } catch { }
        try { delete element.textContent } catch { }
      }
      const releaseAllVirtualTexts = () => {
        for (const element of [...virtualTexts.keys()]) releaseVirtualText(element)
      }
      const installVirtualText = (element) => {
        if (virtualTexts.has(element)) return
        for (const tracked of [...virtualTexts.keys()]) {
          if (tracked.isConnected === false) releaseVirtualText(tracked)
        }
        if (Object.prototype.hasOwnProperty.call(element, 'textContent')) return
        let initial
        try { initial = nativeTextGet.call(element) } catch { return }
        const state = { text: initial }
        try {
          Object.defineProperty(element, 'textContent', {
            configurable: true,
            enumerable: true,
            get: () => state.text,
            set: (value) => { state.text = value === null ? '' : String(value) },
          })
        } catch {
          return
        }
        virtualTexts.set(element, state)
      }
      const fail = (error) => {
        if (failed) return
        failed = true
        stopPrewarm()
        currentMeta = undefined
        widthCache.clear()
        releaseAllVirtualTexts()
        const reason = error instanceof Error ? error.message : String(error)
        console.warn(`${LOG_PREFIX} terminal width proxy disabled: ${reason}`)
        try { bridge?.iframe?.remove?.() } catch { }
        bridge = undefined
      }
      const invalidateStyles = () => {
        styleVersion += 1
        currentMeta = undefined
        widthCache.clear()
        prewarmFinished = false
        // 字体加载前后的计算样式可能完全相同，不能从持久层重新取回本页刚失效的宽度。
        if (persisted.entries > 0) {
          persisted.styles.clear()
          persisted.entries = 0
          persisted.dirty = true
          schedulePersistedFlush()
        }
      }
      const fonts = doc.fonts
      let fontsBound = false
      if (fonts !== undefined && fonts !== null && typeof fonts.addEventListener === 'function') {
        try {
          for (const event of FONT_LOADING_EVENTS) fonts.addEventListener(event, invalidateStyles)
          fontsBound = true
        } catch { }
      }

      const usesDocumentFontFace = (fontFamily) => {
        if (fonts === undefined || fonts === null) return false
        let faces
        try { faces = [...fonts] } catch { return true }
        for (const face of faces) {
          const family = String(face?.family ?? '').trim().replace(/^["']|["']$/g, '').toLowerCase()
          if (family === '') continue
          const pattern = new RegExp(`(?:^|,)\\s*["']?${escapeRegExp(family)}["']?\\s*(?:,|$)`, 'i')
          if (pattern.test(fontFamily)) return true
        }
        return false
      }
      const readMeta = (element, key) => {
        const computed = getComputedStyleImpl.call(win, element)
        if (computed === undefined || computed === null) throw new Error('computed style unavailable')
        const whiteSpace = computed.getPropertyValue('white-space').trim()
        if (whiteSpace !== 'pre' && whiteSpace !== 'nowrap') return { key, unsupported: 'white-space' }
        const writingMode = computed.getPropertyValue('writing-mode').trim()
        if (writingMode !== '' && writingMode !== 'horizontal-tb') return { key, unsupported: 'writing-mode' }
        const zoom = computed.getPropertyValue('zoom').trim()
        if (zoom !== '' && zoom !== '1' && zoom !== 'normal') return { key, unsupported: 'zoom' }
        const position = computed.getPropertyValue('position').trim()
        if (position !== 'absolute') return { key, unsupported: 'position' }
        const minWidth = computed.getPropertyValue('min-width').trim()
        if (minWidth !== '' && minWidth !== '0px' && minWidth !== 'auto') return { key, unsupported: 'min-width' }
        const maxWidth = computed.getPropertyValue('max-width').trim()
        if (maxWidth !== '' && maxWidth !== 'none' && maxWidth !== 'auto') return { key, unsupported: 'max-width' }
        const fontFamily = computed.getPropertyValue('font-family')
        if (usesDocumentFontFace(fontFamily)) return { key, unsupported: 'document-font' }
        const properties = WIDTH_STYLE_PROPERTIES.map((name) => [name, computed.getPropertyValue(name)])
        const dpr = win.devicePixelRatio
        const lang = doc.documentElement?.lang ?? ''
        const styleSignature = `${properties.map(([name, value]) => `${name}:${value}`).join('\u001f')}\u001e${dpr ?? ''}\u001e${lang}`
        const styleKey = `${styleSignature}\u001e${styleVersion}`
        return { key, properties, styleKey, styleSignature, dpr, lang }
      }
      const metaKeyOf = (element) => `${styleVersion}\u0000${win.devicePixelRatio ?? ''}\u0000${doc.documentElement?.lang ?? ''}\u0000${element.getAttribute?.('style') ?? ''}\u0000${element.parentElement?.getAttribute?.('style') ?? ''}`
      const resolveMeta = (element) => {
        const key = metaKeyOf(element)
        let meta = metas.get(element)
        if (meta === undefined || meta.key !== key) {
          meta = readMeta(element, key)
          metas.set(element, meta)
        }
        return meta
      }
      const createBridge = () => {
        if (bridge !== undefined) {
          if (bridge.iframe.isConnected !== false) return bridge
          try { bridge.iframe.remove?.() } catch { }
          bridge = undefined
          currentMeta = undefined
        }
        const iframe = doc.createElement('iframe')
        try {
          iframe.setAttribute('id', TERMINAL_WIDTH_IFRAME_ID)
          iframe.setAttribute('aria-hidden', 'true')
          iframe.setAttribute('tabindex', '-1')
          iframe.setAttribute('data-plugin', PKG_ID)
          iframe.setAttribute('style', TERMINAL_WIDTH_IFRAME_STYLE)
          doc.body.appendChild(iframe)
          const frameDoc = iframe.contentDocument ?? iframe.contentWindow?.document
          if (frameDoc === undefined || frameDoc === null || frameDoc === doc || frameDoc.body === undefined || frameDoc.body === null) {
            throw new Error('iframe document unavailable')
          }
          const mirror = frameDoc.createElement('span')
          mirror.setAttribute('aria-hidden', 'true')
          for (const [name, value] of TERMINAL_WIDTH_MIRROR_LAYOUT) mirror.style.setProperty(name, value)
          frameDoc.body.appendChild(mirror)
          bridge = { iframe, frameDoc, mirror }
          return bridge
        } catch (error) {
          try { iframe.remove?.() } catch { }
          throw error
        }
      }
      const measureWithMirror = (meta, text) => {
        const currentBridge = createBridge()
        if (currentMeta !== meta) {
          if (currentMeta?.lang !== meta.lang) currentBridge.frameDoc.documentElement.lang = meta.lang
          for (const [name, value] of meta.properties) currentBridge.mirror.style.setProperty(name, value)
          currentMeta = meta
        }
        currentBridge.mirror.textContent = text
        return currentBridge.mirror.offsetWidth
      }
      const canvasWidth = (meta, text) => {
        try {
          if (meta.canvas === undefined) meta.canvas = createWidthCanvas(win, meta)
          if (meta.canvas === null) return undefined
          const width = Math.round(meta.canvas.ctx.measureText(text).width / meta.dpr)
          if (width > 0 && isValidPersistedWidth(width)) return width
        } catch { }
        // 仅停用这一份样式的 Canvas，镜像自身的异常仍交原有熔断逻辑处理。
        meta.canvas = null
        return undefined
      }
      const measureColdWidth = (meta, text) => {
        const probes = terminalWidthProbes(text)
        if (probes === undefined || meta.canvas === null) return measureWithMirror(meta, text)
        const expected = meta.canvas?.verified.get(probes)
        if (expected === null) return measureWithMirror(meta, text)
        const candidate = canvasWidth(meta, text)
        if (candidate === undefined) return measureWithMirror(meta, text)
        if (expected !== undefined) return candidate === expected ? candidate : measureWithMirror(meta, text)

        // 首次总是返回真实宽度。代表字不等宽或任一项与镜像不符，本类不走快速路径。
        const { verified } = meta.canvas
        const width = measureWithMirror(meta, text)
        verified.set(probes, null)
        if (candidate !== width) return width
        for (const char of probes) {
          if (char === text[0]) continue
          const sample = char.repeat(TERMINAL_WIDTH_MEASURE_REPEAT)
          if (canvasWidth(meta, sample) !== width || measureWithMirror(meta, sample) !== width) return width
        }
        verified.set(probes, width)
        return width
      }
      const measureAndCache = (meta, text) => {
        const width = measureColdWidth(meta, text)
        writeCachedWidth(meta, text, width)
        rememberPersistedWidth(meta, text, width)
        return width
      }
      // 首次成功测宽后在空闲回调中分片预热常见字符;预热不写终端测量元素,也不默认覆盖全量 CJK。
      let prewarmHandle
      let prewarmRun
      let prewarmCharacters
      const idleRequest = typeof win.requestIdleCallback === 'function'
        ? {
          request: (callback) => win.requestIdleCallback(callback),
          cancel: (id) => { try { win.cancelIdleCallback?.(id) } catch { } },
        }
        : typeof win.setTimeout === 'function'
          ? {
            request: (callback) => win.setTimeout(() => callback({ timeRemaining: () => Number.POSITIVE_INFINITY }), 0),
            cancel: (id) => { try { win.clearTimeout?.(id) } catch { } },
          }
          : undefined
      const buildPrewarmCharacters = () => {
        if (prewarmCharacters !== undefined) return prewarmCharacters
        prewarmCharacters = []
        for (const [start, end] of TERMINAL_WIDTH_PREWARM_RANGES) {
          for (let codePoint = start; codePoint <= end; codePoint += 1) {
            prewarmCharacters.push(String.fromCodePoint(codePoint))
          }
        }
        return prewarmCharacters
      }
      const collectPrewarmStyles = () => {
        if (typeof doc.querySelectorAll !== 'function') return []
        let elements
        try {
          elements = [...doc.querySelectorAll(`.${TERMINAL_WIDTH_CLASS}`)]
        } catch {
          return []
        }
        const styles = []
        const seen = new Set()
        for (const element of elements) {
          if (element?.isConnected === false) continue
          const meta = resolveMeta(element)
          if (meta.unsupported !== undefined || seen.has(meta.styleKey)) continue
          seen.add(meta.styleKey)
          styles.push(meta)
        }
        return styles
      }
      const cancelPrewarm = () => {
        if (prewarmHandle !== undefined) {
          idleRequest?.cancel(prewarmHandle)
          prewarmHandle = undefined
        }
        prewarmRun = undefined
      }
      const schedulePrewarm = () => {
        if (!active || failed || prewarmFinished || prewarmHandle !== undefined || idleRequest === undefined) return
        try {
          prewarmHandle = idleRequest.request((deadline) => {
            prewarmHandle = undefined
            runPrewarm(deadline)
          })
        } catch {
          prewarmHandle = undefined
        }
      }
      const runPrewarm = (deadline) => {
        if (!active || failed) return
        try {
          if (prewarmRun === undefined) {
            prewarmRun = {
              version: styleVersion,
              styles: collectPrewarmStyles(),
              styleIndex: 0,
              charIndex: 0,
              chars: buildPrewarmCharacters(),
            }
          }
          const run = prewarmRun
          if (run.version !== styleVersion || run.styles.some(meta => meta.dpr !== win.devicePixelRatio || meta.lang !== (doc.documentElement?.lang ?? ''))) {
            prewarmRun = undefined
            schedulePrewarm()
            return
          }
          if (run.styles.length === 0) {
            // 此时可能只是测量元素暂未挂载, 保留后续成功测宽后的重试机会。
            prewarmRun = undefined
            return
          }
          let measured = 0
          while (run.styleIndex < run.styles.length) {
            const meta = run.styles[run.styleIndex]
            while (run.charIndex < run.chars.length) {
              const timeRemaining = typeof deadline?.timeRemaining === 'function' ? deadline.timeRemaining() : Number.POSITIVE_INFINITY
              if (measured >= TERMINAL_WIDTH_PREWARM_SLICE || timeRemaining <= 0) {
                schedulePrewarm()
                return
              }
              const text = run.chars[run.charIndex].repeat(TERMINAL_WIDTH_MEASURE_REPEAT)
              run.charIndex += 1
              if (widthCache.has(widthCacheKey(meta, text))) continue
              if (readPersistedWidth(meta, text) !== undefined) continue
              measureAndCache(meta, text)
              measured += 1
            }
            run.styleIndex += 1
            run.charIndex = 0
          }
          prewarmRun = undefined
          prewarmFinished = true
        } catch (error) {
          fail(error)
        }
      }
      stopPrewarm = cancelPrewarm
      const wrapped = function terminalWidthMeasureOffsetWidth() {
        if (!active) return nativeGet.call(this)
        const element = this
        if (typeof element?.classList?.contains !== 'function' || !element.classList.contains(TERMINAL_WIDTH_CLASS)) {
          return nativeGet.call(this)
        }
        if (failed) return nativeGet.call(this)
        try {
          const meta = resolveMeta(element)
          if (meta.unsupported !== undefined) {
            releaseVirtualText(element)
            return nativeGet.call(this)
          }
          const text = element.textContent ?? ''
          const cached = readCachedWidth(meta, text)
          if (cached !== undefined) {
            installVirtualText(element)
            schedulePrewarm()
            return cached
          }
          const persistedWidth = readPersistedWidth(meta, text)
          if (persistedWidth !== undefined) {
            writeCachedWidth(meta, text, persistedWidth)
            installVirtualText(element)
            schedulePrewarm()
            return persistedWidth
          }
          const width = measureAndCache(meta, text)
          installVirtualText(element)
          schedulePrewarm()
          return width
        } catch (error) {
          fail(error)
          return nativeGet.call(this)
        }
      }
      try {
        Object.defineProperty(proto, 'offsetWidth', { ...descriptor, get: wrapped })
      } catch (error) {
        return { installed: false, reason: `define failed: ${error instanceof Error ? error.message : String(error)}` }
      }
      proto[TERMINAL_WIDTH_MARKER] = token
      if (typeof win.addEventListener === 'function') {
        try {
          win.addEventListener('pagehide', handlePageHide)
          pageHideBound = true
        } catch { }
      }
      const dispose = () => {
        if (!active) return
        active = false
        stopPrewarm()
        if (pageHideBound) {
          try { win.removeEventListener?.('pagehide', handlePageHide) } catch { }
          pageHideBound = false
        }
        flushPersisted()
        currentMeta = undefined
        widthCache.clear()
        releaseAllVirtualTexts()
        if (fontsBound) {
          for (const event of FONT_LOADING_EVENTS) {
            try { fonts.removeEventListener?.(event, invalidateStyles) } catch { }
          }
          fontsBound = false
        }
        try { bridge?.iframe?.remove?.() } catch { }
        bridge = undefined
        if (Object.getOwnPropertyDescriptor(proto, 'offsetWidth')?.get === wrapped) {
          Object.defineProperty(proto, 'offsetWidth', descriptor)
          if (proto[TERMINAL_WIDTH_MARKER] === token) delete proto[TERMINAL_WIDTH_MARKER]
        }
      }
      return { installed: true, dispose }
    }

    // 与宿主自己的列表项口径一致: 排除分组行、过程行、空行与隐藏子树
    const isMeaningfulRow = (node) => {
      if (node.hasAttribute?.('data-chat-group-key')) return false
      if (node.getAttribute?.('data-chat-flow-kind') === 'turn-process') return false
      const hiddenAncestor = node.closest?.('[hidden]')
      if (hiddenAncestor !== null && hiddenAncestor !== undefined) return false
      if ((node.childElementCount ?? 0) === 0 && (node.textContent ?? '').trim() === '') return false
      return true
    }

    // 加载态判定只认会话流容器里没有任何有效消息行、且直接子节点文本与加载提示完全一致的节点;
    // 对话正文或历史里出现同样文字不会命中, 终端等其它区域的存在也不影响判断。
    const sessionStalled = (doc) => {
      const flow = doc.querySelector?.('[data-chat-flow]')
      if (flow === null || flow === undefined) return false
      const rows = flow.querySelectorAll?.(STUCK_MESSAGE_SELECTOR) ?? []
      for (const row of rows) {
        if (isMeaningfulRow(row)) return false
      }
      for (const child of flow.children ?? []) {
        const text = typeof child.textContent === 'string' ? child.textContent.trim() : ''
        if (STUCK_HINT_TEXTS.includes(text)) return true
      }
      return false
    }

    // 加载进展指纹: 会话流节点数、有效行数与最后一行文本长度任一变化都说明宿主仍在推进
    const stallFingerprint = (doc) => {
      const flow = doc.querySelector?.('[data-chat-flow]')
      if (flow === null || flow === undefined) return ''
      const rows = flow.querySelectorAll?.(STUCK_MESSAGE_SELECTOR) ?? []
      const last = flow.lastElementChild?.textContent
      return `${flow.childElementCount ?? 0}:${rows.length}:${typeof last === 'string' ? last.length : 0}`
    }

    // 停滞提示样式按独占 id 判重: 设置卡片样式同样带 data-plugin, 不能作为本类的在位判据
    const ensureStuckStyle = (doc) => {
      const existing = doc.getElementById?.(STUCK_STYLE_ID)
      if (existing !== null && existing !== undefined) return existing
      const style = doc.createElement('style')
      style.setAttribute('id', STUCK_STYLE_ID)
      style.setAttribute('data-plugin', PLUGIN_ID)
      style.setAttribute('data-style', STUCK_STYLE_MARKER)
      style.textContent = STUCK_CSS
      doc.head.appendChild(style)
      return style
    }

    // 会话停滞时优先让宿主自己重建连接: 官方 connection 服务的 reconnect() 会中止当前
    // generation 并立即重试, 页面随之恢复, 不打断会话与未发送的草稿。
    // 连续多次重建仍无效才显示提示, 刷新入口只是最后手段。
    const installStuckSession = ({ win, options, clock, connection }) => {
      const doc = win?.document
      if (doc === undefined || typeof doc.createElement !== 'function') return { installed: false, reason: 'document unavailable' }
      if (options?.enabled === false) return { installed: false, reason: 'disabled' }
      // 先判重再注入: 重复安装不能创建无人释放的样式, 样式只属于真正接管的那一代
      if (win[STUCK_MARKER] !== undefined) return { installed: false, reason: 'already installed' }
      const style = ensureStuckStyle(doc)
      const token = {}
      const state = { since: undefined, fingerprint: undefined, lastTickAt: undefined, quietSince: undefined, notice: undefined, attempts: 0, lastAttemptAt: undefined }
      const reload = () => { try { win.location?.reload?.() } catch { } }
      const showNotice = () => {
        if (state.notice !== undefined || doc.getElementById(STUCK_NOTICE_ID) !== null) return
        const notice = doc.createElement('div')
        notice.setAttribute('id', STUCK_NOTICE_ID)
        notice.setAttribute('data-plugin', PLUGIN_ID)
        notice.setAttribute('role', 'status')
        notice.className = 'bp-stuck'
        const text = doc.createElement('span')
        text.className = 'bp-stuck__text'
        text.textContent = '连接重建未成功,可手动刷新页面'
        const action = doc.createElement('button')
        action.setAttribute('type', 'button')
        action.className = 'bp-stuck__action'
        action.textContent = '刷新页面'
        action.addEventListener('click', reload)
        notice.appendChild(text)
        notice.appendChild(action)
        doc.body.appendChild(notice)
        state.notice = notice
      }
      const hideNotice = () => {
        if (state.notice === undefined) return
        state.notice.remove()
        state.notice = undefined
      }
      const revive = () => {
        if (options.reconnect !== true || connection === undefined || typeof connection.reconnect !== 'function') return false
        if (state.attempts >= options.maxReconnectAttempts) return false
        const now = clock.now()
        if (state.lastAttemptAt !== undefined && now - state.lastAttemptAt < options.reconnectIntervalMs) return true
        state.attempts += 1
        state.lastAttemptAt = now
        try {
          connection.reconnect()
        } catch {
          return false
        }
        console.info(`${LOG_PREFIX} session stalled, requesting reconnect #${state.attempts}`)
        return true
      }
      // 主线程被占满(解析大历史、长渲染)不是假死证据, 只按加载态是否停滞判定:
      // 阻塞恢复后若加载仍无进展, 停滞计时自然继续, 不需要单独的阻塞分支。
      const tick = () => {
        const now = clock.now()
        // 定时器被挂起(标签页冻结、系统睡眠)或页面不可见: 计时不可信, 作废本轮
        const gap = state.lastTickAt === undefined ? 0 : now - state.lastTickAt
        state.lastTickAt = now
        if (doc.visibilityState === 'hidden' || gap > options.checkMs * 3) {
          state.since = now
          state.fingerprint = undefined
          state.quietSince = undefined
          return
        }
        if (!sessionStalled(doc)) {
          // 恢复要连续稳定几个周期才清零重连计数, 避免重建清流的一帧非加载态把上限抹掉
          if (state.quietSince === undefined) state.quietSince = now
          state.since = undefined
          state.fingerprint = undefined
          hideNotice()
          if (now - state.quietSince < options.checkMs * 3) return
          if (state.attempts > 0) console.info(`${LOG_PREFIX} session recovered after ${state.attempts} reconnect attempt(s)`)
          state.attempts = 0
          state.lastAttemptAt = undefined
          return
        }
        state.quietSince = undefined
        // 加载仍在推进(节点数/行数/最后一行文本变化)就不算停滞, 大历史会话允许慢慢渲染
        const fingerprint = stallFingerprint(doc)
        if (fingerprint !== state.fingerprint) {
          state.fingerprint = fingerprint
          state.since = now
          return
        }
        if (state.since === undefined) state.since = now
        if (now - state.since < options.stallMs) return
        if (revive()) {
          // 重建后重新计时, 避免刚发出的重建被下一 tick 当成已用尽
          state.since = now
          return
        }
        showNotice()
      }
      const timer = clock.setInterval(tick, options.checkMs)
      win[STUCK_MARKER] = token
      // 卸载: 停表, 摘掉本代注入的提示条与样式, 让下一代重新安装而不是沿用旧闭包
      const dispose = () => {
        clock.clearInterval(timer)
        hideNotice()
        if (doc.getElementById?.(STUCK_STYLE_ID) === style) style.remove()
        if (win[STUCK_MARKER] === token) delete win[STUCK_MARKER]
      }
      return { installed: true, state, timer, dispose }
    }

    const loadConfig = async () => {
      try {
        const response = await fetch(CONFIG_PATH, {
          signal: AbortSignal.timeout(CONFIG_TIMEOUT_MS),
          headers: { accept: 'application/json' },
        })
        if (!response.ok) return undefined
        const body = await response.json()
        return body?.config
      } catch {
        // 旧宿主没有该路由:退回内联默认值,补丁照常按默认开关安装
        return undefined
      }
    }

    const installTerminalWatchdogWhenReady = (ctx, options, report, lifecycle) => {
      const start = (holder) => {
        if (lifecycle?.disposed === true) return
        try {
          report.features.terminalWatchdog = lifecycle === undefined
            ? installTerminalWatchdog({ holder, options, timers, isVisible: () => document.visibilityState !== 'hidden' })
            : lifecycle.track(installTerminalWatchdog({ holder, options, timers, isVisible: () => document.visibilityState !== 'hidden' }))
        } catch (error) {
          report.features.terminalWatchdog = { installed: false, reason: error instanceof Error ? error.message : String(error) }
        }
      }
      if (typeof ctx.inject === 'function') {
        report.features.terminalWatchdog = { installed: false, reason: 'waiting for webTerminals' }
        ctx.inject(['webTerminals'], (sub) => {
          start(sub.webTerminals)
          console.info(`${LOG_PREFIX} terminal watchdog installed`, JSON.stringify(report.features.terminalWatchdog))
        })
        return
      }
      const holder = ctx.get?.('webTerminals')
      if (holder === undefined) {
        report.features.terminalWatchdog = { installed: false, reason: 'webTerminals unavailable' }
        return
      }
      start(holder)
    }


    // 会话行与其它消费方(会话头、文件夹运行标记、子会话树等)会为每个会话订阅一条常驻 job/list 流,
    // 会话越多流越多, job 变化时宿主逐条推全量帧, 主线程随之出现数百毫秒长任务。
    // 准入: 当前视图的会话始终放行; 其余未归档会话按默认窗口放行前 base 条;
    // 归档会话与超出窗口的会话只由点击放行。点击与当前视图的会话不占窗口额度。
    // 总数到 max 后按加入顺序淘汰最老的一条, 被淘汰或未放行的行只是不显示任务状态。
    const JOB_LIMIT_MARKER = Symbol.for('@mzzsfy/dsh-bug-perf/job-stream-limit')
    const SESSION_ROW_PREFIX = 'session:'
    const installJobStreamLimit = ({ jobs, options, workspacesOf, uiSessionOf, doc }) => {
      if (jobs === undefined || typeof jobs.watchRows !== 'function') return { installed: false, reason: 'jobs unavailable' }
      if (jobs[JOB_LIMIT_MARKER] !== undefined) return { installed: false, reason: 'already installed' }
      const hadOwnWatchRows = Object.prototype.hasOwnProperty.call(jobs, 'watchRows')
      const previousWatchRows = jobs.watchRows
      const original = previousWatchRows.bind(jobs)
      const entries = new Map()
      const order = []
      // active: 常驻流总数; windowUsed: 占默认窗口且不是当前视图的条数(派生值); current/clicked: 定向放行新建条数
      const state = { active: 0, current: 0, clicked: 0, rejected: 0, rejectedArchived: 0, evicted: 0, reclaimed: 0, archived: null, keys: [] }
      // 判定读取一律 fail-open: 服务缺失或读取抛错时按未归档/非当前视图处理, 不打断宿主调用方
      const read = (probe) => {
        try {
          return probe()
        } catch {
          return undefined
        }
      }
      // 宿主在空帧、断流时均可删除键。只读指定会话的现有快照，不按父子关系代查。
      state.roster = (sessionId) => {
        const key = String(sessionId)
        if (!entries.has(key)) return { status: 'unwatched' }
        const rows = read(() => jobs.state.getSnapshot().rows[key])
        return Array.isArray(rows) ? { status: 'observed', count: rows.length } : { status: 'unknown' }
      }
      const forget = (key) => {
        const entry = entries.get(key)
        if (entry === undefined) return
        entries.delete(key)
        state.active -= 1
        const index = order.indexOf(key)
        if (index >= 0) order.splice(index, 1)
        state.keys = order.slice()
      }
      // 淘汰优先窗口条目, 其次点击放行; 当前视图的会话不受淘汰
      const evictable = (key) => {
        const entry = entries.get(key)
        return entry !== undefined && !isCurrent(key) ? entry : undefined
      }
      const evictOldest = () => {
        const key = order.find((item) => evictable(item)?.windowed === true) ?? order.find((item) => evictable(item) !== undefined)
        if (key === undefined) return false
        const entry = entries.get(key)
        forget(key)
        entry.release()
        state.evicted += 1
        return true
      }
      // 会话头的任务入口只为当前视图的会话订阅一条流: 窗口被名册占满后它也必须拿到
      const isCurrent = (key) => read(() => {
        const uiSession = typeof uiSessionOf === 'function' ? uiSessionOf() : uiSessionOf
        if (typeof uiSession?.isMain === 'function') return uiSession.isMain(key) === true
        // 宿主公开的当前主视图绑定: uiSession.adapter.current 为可订阅绑定源
        const binding = uiSession?.adapter?.current
        const value = typeof binding?.getSnapshot === 'function' ? binding.getSnapshot() : binding?.value
        return value?.key !== undefined && String(value.key) === String(key)
      }) === true
      // 占窗口的条数按当前视图实时排除: 某行先按窗口放行、之后成为当前视图时自动让出额度
      const windowPressure = () => {
        let used = 0
        for (const [key, entry] of entries) {
          if (entry.windowed && !isCurrent(key)) used += 1
        }
        return used
      }
      Object.defineProperty(state, 'windowUsed', { get: windowPressure, enumerable: true })
      // 归档集合就绪后才生效; 集合变化时回收已归档条目的流(点击与当前视图保留)
      const cache = { snapshot: undefined, archived: undefined }
      let subscription
      let disposed = false
      const sweep = (archived) => {
        for (const [key, entry] of [...entries]) {
          if (!entry.windowed || !archived.has(key) || isCurrent(key)) continue
          forget(key)
          entry.release()
          state.reclaimed += 1
        }
      }
      const archivedSnapshot = () => read(() => {
        const workspaces = typeof workspacesOf === 'function' ? workspacesOf() : workspacesOf
        const list = workspaces?.list
        // 订阅与就绪判定解耦: pending 期间没有其它触发器, 只能靠订阅在转 ready 时收敛
        if (subscription === undefined && typeof list?.subscribe === 'function') {
          // 归档变化即时回收: 模型推送合并到一次微任务
          let scheduled = false
          subscription = list.subscribe(() => {
            if (scheduled) return
            scheduled = true
            const reconcile = () => {
              scheduled = false
              if (!disposed) readArchived()
            }
            if (typeof queueMicrotask === 'function') queueMicrotask(reconcile)
            else Promise.resolve().then(reconcile)
          })
        }
        const snapshot = list?.getSnapshot?.()
        if (snapshot === undefined) return undefined
        // phase 非 ready 或集合非数组一律按未知处理, 不能当权威空集, 也不写缓存
        if (snapshot.phase !== 'ready') return undefined
        if (!Array.isArray(snapshot.archivedSessionIds)) return undefined
        if (cache.snapshot === snapshot) return cache.archived
        const archived = new Set(snapshot.archivedSessionIds.map((id) => String(id)))
        cache.snapshot = snapshot
        cache.archived = archived
        sweep(archived)
        return archived
      })
      const readArchived = () => {
        const archived = archivedSnapshot()
        state.archived = archived?.size ?? null
        return archived
      }
      const isArchived = (key) => readArchived()?.has(key) === true
      const add = (key, windowed) => {
        if (entries.size >= options.max && !evictOldest()) return undefined
        const entry = { release: original(key), windowed, refs: 1 }
        entries.set(key, entry)
        order.push(key)
        state.keys = order.slice()
        state.active += 1
        return entry
      }
      const releaser = (key, entry) => {
        let released = false
        return () => {
          if (released) return
          released = true
          entry.refs -= 1
          if (entry.refs > 0) return
          if (entries.get(key) !== entry) return
          forget(key)
          entry.release()
        }
      }
      const admit = (key, windowed, reason) => {
        const entry = add(key, windowed)
        if (entry === undefined) return () => { }
        if (reason === 'current') state.current += 1
        else if (reason === 'click') state.clicked += 1
        return releaser(key, entry)
      }
      const patchedWatchRows = (sessionId) => {
        if (disposed) return original(sessionId)
        const key = String(sessionId)
        const existing = entries.get(key)
        if (existing !== undefined) {
          existing.refs += 1
          return releaser(key, existing)
        }
        if (isCurrent(key)) return admit(key, false, 'current')
        // 归档会话不在默认视图里, 不占窗口, 只由点击放行
        if (isArchived(key)) {
          state.rejected += 1
          state.rejectedArchived += 1
          return () => { }
        }
        if (windowPressure() >= options.base) {
          state.rejected += 1
          return () => { }
        }
        return admit(key, true)
      }
      jobs.watchRows = patchedWatchRows
      const promote = (sessionId) => {
        const key = String(sessionId)
        const existing = entries.get(key)
        if (existing !== undefined) {
          // 已占默认窗口的行被点击后转为点击放行(当前视图的额度豁免是派生的, 无需另行让出)
          existing.windowed = false
          return
        }
        admit(key, false, 'click')
      }
      const onDocumentClick = (event) => {
        const row = event?.target?.closest?.('[data-row-key]')
        const rowKey = row?.getAttribute?.('data-row-key')
        if (typeof rowKey !== 'string' || !rowKey.startsWith(SESSION_ROW_PREFIX)) return
        promote(rowKey.slice(SESSION_ROW_PREFIX.length))
      }
      doc?.addEventListener?.('click', onDocumentClick, true)
      const marker = { state, dispose: undefined }
      // 卸载: 摘监听、退订、释放全部流并还原 watchRows, 下一代才能重新接管
      const dispose = () => {
        if (disposed) return
        disposed = true
        doc?.removeEventListener?.('click', onDocumentClick, true)
        if (typeof subscription === 'function') subscription()
        subscription = undefined
        for (const [key, entry] of [...entries]) {
          forget(key)
          entry.release()
        }
        if (Object.getOwnPropertyDescriptor(jobs, 'watchRows')?.value === patchedWatchRows) {
          if (hadOwnWatchRows) jobs.watchRows = previousWatchRows
          else delete jobs.watchRows
        }
        if (jobs[JOB_LIMIT_MARKER] === marker) delete jobs[JOB_LIMIT_MARKER]
      }
      marker.dispose = dispose
      Object.defineProperty(jobs, JOB_LIMIT_MARKER, { value: marker, configurable: true })
      return { installed: true, state, dispose }
    }

    // 列表结构/用户可见元数据投影:这些键变化时列表应立即重建;
    // 其余键(含未知键)按高频信息处理,只合并列表通知,不影响投影 store 与详情订阅。
    const LIST_PROJECTION_QUIET_MARKER = Symbol.for('@mzzsfy/dsh-bug-perf/list-projection-quiet')
    const LIST_PROJECTION_STRUCTURAL_KEYS = Object.freeze([
      'title',
      'sessionListMetadata',
      'subagentCatalog',
      'forkLineage',
      'inbox',
      'agentPreset',
      'agentPresetSelectable',
      'agentTeam',
      'modelSelection',
      'workingDirectory',
      'subagent',
    ])
    const LIST_PROJECTION_STRUCTURAL_SET = new Set(LIST_PROJECTION_STRUCTURAL_KEYS)
    const isImmediateControlFrame = (frame) => {
      if (frame === null || typeof frame !== 'object') return true
      if (frame.type === 'baseline') return true
      const changes = frame.changes
      if (!Array.isArray(changes) || changes.length === 0) return true
      for (const change of changes) {
        if (LIST_PROJECTION_STRUCTURAL_SET.has(change?.key)) return true
      }
      return false
    }
    // 宿主 handleControlFrame 对每帧调用 store.apply, 投影 store 的 subscribeAny 会在微任务里再次
    // 调 manager.notifier.markDirty。baseline 播种所有会话时, 每个 store 都会各调一次;
    // 结构帧也会同步和微任务各调一次。这里在整帧及其微任务传播期抑制通知:
    // 高频帧改为 trailing 窗口合并, 结构帧/baseline 结束后只补一次立即刷新。
    const installListProjectionQuiet = ({ sessions, options, timers: clock }) => {
      if (options?.enabled === false) return { installed: false, reason: 'disabled' }
      const manager = sessions?.manager
      if (manager === undefined || manager === null || typeof manager !== 'object') {
        return { installed: false, reason: 'sessions.manager unavailable' }
      }
      if (typeof manager.handleControlFrame !== 'function') {
        return { installed: false, reason: 'manager.handleControlFrame missing' }
      }
      const notifier = manager.notifier
      if (notifier === undefined || notifier === null || typeof notifier.markDirty !== 'function') {
        return { installed: false, reason: 'manager.notifier.markDirty missing' }
      }
      if (manager[LIST_PROJECTION_QUIET_MARKER] !== undefined) return { installed: false, reason: 'already installed' }
      const windowMs = Number.isFinite(options?.windowMs) ? options.windowMs : DEFAULT_CONFIG.listProjectionQuiet.windowMs
      const originalHandle = manager.handleControlFrame
      const originalMarkDirty = notifier.markDirty
      const hadOwnHandle = Object.prototype.hasOwnProperty.call(manager, 'handleControlFrame')
      const hadOwnMarkDirty = Object.prototype.hasOwnProperty.call(notifier, 'markDirty')
      const originalApplyListBlock = manager.applyListBlock
      const hadOwnApplyListBlock = Object.prototype.hasOwnProperty.call(manager, 'applyListBlock')
      const canWrapApplyListBlock = typeof originalApplyListBlock === 'function'
      const originalHandleConnected = manager.handleConnected
      const hadOwnHandleConnected = Object.prototype.hasOwnProperty.call(manager, 'handleConnected')
      const canWrapHandleConnected = typeof originalHandleConnected === 'function'
      const state = { quietFrames: 0, immediateFrames: 0, suppressed: 0, delayedFlushes: 0, immediateFlushes: 0 }
      let disposed = false
      let timer
      let pending = false
      let suppressDepth = 0
      let suppressGeneration = 0
      let suppressImmediate = false
      let batchDepth = 0
      let batchGeneration = 0
      let batchDirty = false
      const scheduleMicrotask = typeof queueMicrotask === 'function'
        ? (fn) => queueMicrotask(fn)
        : (fn) => Promise.resolve().then(fn)
      const cancelTimer = () => {
        if (timer === undefined) return
        clock.clearTimeout(timer)
        timer = undefined
      }
      const flush = () => {
        timer = undefined
        if (disposed || !pending) return
        pending = false
        state.delayedFlushes += 1
        originalMarkDirty.call(notifier)
      }
      const scheduleFlush = () => {
        if (timer !== undefined) return
        timer = clock.setTimeout(flush, windowMs)
      }
      const cancelPending = () => {
        cancelTimer()
        pending = false
      }
      const wrappedMarkDirty = function markDirty(...args) {
        if (disposed) return originalMarkDirty.apply(notifier, args)
        if (suppressDepth > 0) {
          state.suppressed += 1
          if (!suppressImmediate) {
            pending = true
            scheduleFlush()
          }
          return
        }
        if (batchDepth > 0) {
          state.suppressed += 1
          batchDirty = true
          return
        }
        state.immediateFlushes += 1
        return originalMarkDirty.apply(notifier, args)
      }
      const suppressMicrotaskTail = (immediate, action) => {
        suppressGeneration += 1
        suppressDepth = 1
        suppressImmediate = immediate
        const generation = suppressGeneration
        try {
          return action()
        } finally {
          // 微任务顺序: store 的 subscribeAny 先于本次释放执行, 其 markDirty 一并被抑制
          scheduleMicrotask(() => {
            if (generation !== suppressGeneration) return
            suppressDepth = 0
            suppressImmediate = false
          })
        }
      }
      const wrappedHandle = function handleControlFrame(frame) {
        if (disposed) return originalHandle.call(manager, frame)
        if (isImmediateControlFrame(frame)) {
          state.immediateFrames += 1
          cancelPending()
          // 宿主在帧尾的一次调用与各 store 的微任务回调合并为一次立即通知
          const result = suppressMicrotaskTail(true, () => originalHandle.call(manager, frame))
          state.immediateFlushes += 1
          originalMarkDirty.call(notifier)
          return result
        }
        state.quietFrames += 1
        if (!(windowMs > 0)) return originalHandle.call(manager, frame)
        return suppressMicrotaskTail(false, () => originalHandle.call(manager, frame))
      }
      const wrappedApplyListBlock = function applyListBlock(...args) {
        if (disposed) return originalApplyListBlock.apply(manager, args)
        batchDepth += 1
        const generation = batchGeneration
        try {
          return originalApplyListBlock.apply(manager, args)
        } finally {
          scheduleMicrotask(() => {
            if (generation !== batchGeneration) return
            batchDepth -= 1
            if (batchDepth > 0 || !batchDirty) return
            batchDirty = false
            state.immediateFlushes += 1
            originalMarkDirty.call(notifier)
          })
        }
      }
      const wrappedHandleConnected = function handleConnected(...args) {
        if (disposed) return originalHandleConnected.apply(manager, args)
        cancelPending()
        const result = suppressMicrotaskTail(true, () => originalHandleConnected.apply(manager, args))
        state.immediateFlushes += 1
        originalMarkDirty.call(notifier)
        return result
      }
      const marker = { state, dispose: undefined }
      const restore = () => {
        cancelPending()
        suppressGeneration += 1
        suppressDepth = 0
        suppressImmediate = false
        batchGeneration += 1
        batchDepth = 0
        batchDirty = false
        if (Object.getOwnPropertyDescriptor(manager, 'handleControlFrame')?.value === wrappedHandle) {
          if (hadOwnHandle) manager.handleControlFrame = originalHandle
          else delete manager.handleControlFrame
        }
        if (Object.getOwnPropertyDescriptor(notifier, 'markDirty')?.value === wrappedMarkDirty) {
          if (hadOwnMarkDirty) notifier.markDirty = originalMarkDirty
          else delete notifier.markDirty
        }
        if (canWrapApplyListBlock && Object.getOwnPropertyDescriptor(manager, 'applyListBlock')?.value === wrappedApplyListBlock) {
          if (hadOwnApplyListBlock) manager.applyListBlock = originalApplyListBlock
          else delete manager.applyListBlock
        }
        if (canWrapHandleConnected && Object.getOwnPropertyDescriptor(manager, 'handleConnected')?.value === wrappedHandleConnected) {
          if (hadOwnHandleConnected) manager.handleConnected = originalHandleConnected
          else delete manager.handleConnected
        }
        if (manager[LIST_PROJECTION_QUIET_MARKER] === marker) delete manager[LIST_PROJECTION_QUIET_MARKER]
      }
      const dispose = () => {
        if (disposed) return
        disposed = true
        restore()
      }
      marker.dispose = dispose
      try {
        Object.defineProperty(manager, LIST_PROJECTION_QUIET_MARKER, { value: marker, configurable: true })
        manager.handleControlFrame = wrappedHandle
        notifier.markDirty = wrappedMarkDirty
        if (canWrapApplyListBlock) manager.applyListBlock = wrappedApplyListBlock
        if (canWrapHandleConnected) manager.handleConnected = wrappedHandleConnected
        if (manager.handleControlFrame !== wrappedHandle
          || notifier.markDirty !== wrappedMarkDirty
          || (canWrapApplyListBlock && manager.applyListBlock !== wrappedApplyListBlock)
          || (canWrapHandleConnected && manager.handleConnected !== wrappedHandleConnected)) {
          restore()
          return { installed: false, reason: 'manager methods not writable' }
        }
      } catch (error) {
        restore()
        throw error
      }
      return { installed: true, state, dispose }
    }

    const summarize = (result) => (result.installed === true ? { installed: true } : { installed: false, reason: result.reason })

    // 安装失败只进入报告, 不影响页面与其它补丁
    const safely = (install) => {
      try {
        return install()
      } catch (error) {
        return { installed: false, reason: error instanceof Error ? error.message : String(error) }
      }
    }

    // 常驻动画降频: 无限循环的 CSS 动画每帧驱动样式重算、绘制与合成, 低性能设备上持续占用
    // 渲染线程与 GPU。统一把迭代次数压成一轮, 无限动画停在终态; 有限次提示、一次性过渡
    // 与滚动驱动动画保持原样。运行状态点是唯一承载信息量的常驻动画, 保留旋转但按步进降频。
    const LOW_MOTION_STYLE_ID = 'dsh-bug-perf-low-motion-style'
    const LOW_MOTION_STYLE_MARKER = 'low-motion'
    const LOW_MOTION_FREEZE_CSS = '*,*::before,*::after{animation-iteration-count:1 !important}'
    const lowMotionSpinnerCss = (steps) => `[class*="_spinnerRotor"]{animation-iteration-count:infinite !important;animation-timing-function:steps(${steps},end) !important}`
    const installLowMotion = ({ doc, options }) => {
      if (options?.enabled === false) return { installed: false, reason: 'disabled' }
      if (doc === undefined || doc === null || typeof doc.createElement !== 'function' || doc.head === undefined || doc.head === null) {
        return { installed: false, reason: 'document unavailable' }
      }
      const steps = integerWithin(options?.spinnerSteps, LIMITS.lowMotion.spinnerSteps, DEFAULT_CONFIG.lowMotion.spinnerSteps)
      let style = doc.getElementById?.(LOW_MOTION_STYLE_ID)
      if (style === null || style === undefined) {
        style = doc.createElement('style')
        style.setAttribute('id', LOW_MOTION_STYLE_ID)
        doc.head.appendChild(style)
      }
      style.setAttribute('data-plugin', PLUGIN_ID)
      style.setAttribute('data-style', LOW_MOTION_STYLE_MARKER)
      style.textContent = options?.keepSpinner === false ? LOW_MOTION_FREEZE_CSS : LOW_MOTION_FREEZE_CSS + lowMotionSpinnerCss(steps)
      return {
        installed: true,
        dispose: () => {
          if (typeof style.remove === 'function') style.remove()
          else if (typeof style.parentNode?.removeChild === 'function') style.parentNode.removeChild(style)
        },
      }
    }

    // 设置卡片:注册进官方「插件」设置页与插件管理页配置槽,不占独立导航项
    const UI_SECTIONS = [
      {
        key: 'restartCoalesce',
        title: '会话流重建合并',
        description: '同一会话流在窗口内的重复 restart 合并为一次尾随执行,降低列表重建风暴。',
        fields: [{ name: 'windowMs', label: '合并窗口', unit: '毫秒' }],
      },
      {
        key: 'terminalWatchdog',
        title: '终端输出看门狗',
        description: '终端视图停滞且仍持有 attach 流时自动重连,避免输出永久卡住。',
        fields: [
          { name: 'checkMs', label: '检查周期', unit: '毫秒' },
          { name: 'stallMs', label: '停滞判定', unit: '毫秒' },
          { name: 'cooldownMs', label: '自愈冷却', unit: '毫秒' },
        ],
      },
      {
        key: 'terminalCoalesce',
        title: '终端输出合并',
        description: '宿主逐帧广播、客户端逐帧渲染,大输出吞吐被帧率锁死;把连续小块按窗口合并后,构建日志与刷屏不再拖慢终端。',
        fields: [{ name: 'windowMs', label: '合并窗口', unit: '毫秒' }],
      },
      {
        key: 'terminalSnapshot',
        title: '终端快照瘦身',
        description: '切回终端时宿主恢复整屏与滚动历史;完整快照超过预算后,滚动历史只保留文本,可视区继续保留颜色与光标位置。',
        fields: [{ name: 'budgetKiB', label: '样式预算', unit: 'KiB' }],
      },
      {
        key: 'terminalWidthMeasure',
        title: '终端字宽测量代理',
        description: '切回终端时复用字宽缓存。未缓存的常用字符经校验后用 Canvas 测宽，其余由隐藏的 iframe 测量；特殊排版或自定义字体保留原生测量。',
        fields: [],
      },
      {
        key: 'terminalAutoHandBack',
        title: '终端空闲自动交还',
        description: 'Agent 打开的终端被用户接管后，用户连续一段时间没有输入就自动交还；仅当前台是 shell 时交还，有其它程序运行仍由宿主要求手动确认。',
        fields: [{ name: 'idleMs', label: '无输入时长', unit: '毫秒' }],
      },
      {
        key: 'socketKeepAlive',
        title: '会话流保活',
        description: '空闲时向会话流连接发送无害帧,避免短心跳把公网连接误判为失联。',
        fields: [{ name: 'intervalMs', label: '保活间隔', unit: '毫秒' }],
      },
      {
        key: 'stuckSession',
        title: '会话加载停滞兜底',
        description: '加载卡住时主动请求宿主重建连接,多次无效才给出提示。',
        fields: [
          { name: 'checkMs', label: '检查周期', unit: '毫秒' },
          { name: 'stallMs', label: '停滞判定', unit: '毫秒' },
          { name: 'maxReconnectAttempts', label: '最大重连次数', unit: '次' },
          { name: 'reconnectIntervalMs', label: '重连间隔', unit: '毫秒' },
        ],
        toggles: [{ name: 'reconnect', label: '停滞时主动重建连接' }],
      },
      {
        key: 'jobStreamLimit',
        title: '任务状态流上限',
        description: '主会话与子代理分别订阅。窗口外、已归档或被淘汰的会话可能未订阅，没有状态标记不代表没有任务。点击或打开会话查看；当前视图与点击的会话不占默认窗口，仍受总上限约束。',
        fields: [
          { name: 'base', label: '默认窗口', unit: '条' },
          { name: 'max', label: '硬上限', unit: '条' },
        ],
      },
      {
        key: 'sessionWindow',
        title: '历史窗口收敛',
        description: `打开/重连会话时按消息预算下发历史页,工具密集的会话不再一次下发数千事件。历史请求带消息预算时,消息上限是硬上限,超长单轮也在此截断;默认消息上限 ${DEFAULT_CONFIG.sessionWindow.maxMessages} 条、轮下限 ${DEFAULT_CONFIG.sessionWindow.minMessages} 条。`,
        fields: [
          { name: 'maxMessages', label: '消息上限', unit: '条' },
          { name: 'minMessages', label: '轮下限消息', unit: '条' },
          { name: 'minTurns', label: '轮数下限', unit: '轮' },
        ],
      },
      {
        key: 'listSlim',
        title: '会话列表瘦身',
        description: '按白名单裁剪 session/list 投影并缓存;响应形状不符时透传,新增列表字段需同步白名单。',
        fields: [],
      },
      {
        key: 'listProjectionQuiet',
        title: '会话列表投影通知节流',
        description: '高频投影帧仍即时写入当前会话的 useProjection,但列表重建通知按窗口合并;标题、会话增删、运行状态等结构变化立即通知,同一次 baseline、重连清空或批量列表投影只刷新一次。',
        fields: [{ name: 'windowMs', label: '合并窗口', unit: '毫秒' }],
      },
      {
        key: 'lowMotion',
        title: '常驻动画降频',
        description: '无限循环的 CSS 动画(运行状态点旋转、文本流光、时间线流动)每帧都要重算样式并重绘,低性能设备上持续占用渲染线程与 GPU。开启后装饰性无限动画只播一轮即停在终态;运行状态点保留旋转但按步进低帧刷新,有限次提示、一次性过渡与滚动驱动动画保持原样;配置保存后刷新页面生效。',
        fields: [{ name: 'spinnerSteps', label: '状态点每圈步数', unit: '步' }],
        toggles: [
          { name: 'keepSpinner', label: '保留运行状态点旋转' },
        ],
      },
      {
        key: 'diag',
        title: '性能采样上报',
        description: '内存采样始终运行;开启后按采样次数把摘要写入宿主数据目录(DSH_HOME),默认不产生请求与落盘。',
        fields: [{ name: 'reportEvery', label: '上报间隔', unit: '次采样' }],
      },
    ]

    // 包局部视觉 token(plugin-ui-design L1):值只引用宿主语义别名,不写字面 fallback
    const UI_CSS = [
      '.bp-card {',
      '  --bp-accent:var(--dsw-alias-brand-primary); --bp-accent-deep:var(--dsw-alias-button-primary-hover);',
      '  --bp-accent-wash:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);',
      '  --bp-ok:var(--dsw-alias-state-success-primary); --bp-warn:var(--dsw-alias-state-warn-primary);',
      '  --bp-danger:var(--dsw-alias-state-error-primary);',
      '  --bp-danger-wash:color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);',
      '  --bp-bg:var(--dsw-alias-bg-layer-1); --bp-bg-sub:var(--dsw-alias-bg-layer-2);',
      '  --bp-bg-muted:var(--dsw-alias-bg-module-platform);',
      '  --bp-card:var(--dsw-alias-bg-layer-1); --bp-card-border:var(--dsw-alias-border-l2);',
      '  --bp-border:var(--dsw-alias-border-l2); --bp-border-strong:var(--dsw-alias-border-l3);',
      '  --bp-text:var(--dsw-alias-label-primary); --bp-text-sub:var(--dsw-alias-label-secondary);',
      '  --bp-text-dim:var(--dsw-alias-label-tertiary);',
      '  --bp-hover:var(--dsw-alias-interactive-bg-hover); --bp-hover-danger:var(--dsw-alias-interactive-bg-hover-danger);',
      '  --bp-skeleton:var(--dsw-alias-bg-skeleton); --bp-switch-thumb:var(--dsw-alias-switch-thumb);',
      '  --bp-radius-sm:var(--dsw-radius-sm); --bp-radius-md:var(--dsw-radius-md); --bp-radius-lg:var(--dsw-radius-lg);',
      '  box-sizing:border-box; width:100%; border:.5px solid var(--bp-card-border); border-radius:var(--bp-radius-md);',
      '  background:var(--bp-card); color:var(--bp-text); font-size:14px; line-height:22px; }',
      '.bp-card__header { display:flex; align-items:flex-start; gap:12px; width:100%; padding:16px 20px;',
      '  border:0; border-radius:var(--bp-radius-md); background:transparent; font:inherit; color:inherit;',
      '  text-align:left; cursor:pointer; }',
      '.bp-card__header:focus-visible { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:-2px; }',
      '.bp-card__head-text { display:flex; flex-direction:column; gap:2px; flex:1 1 auto; min-width:0; }',
      '.bp-card__name { font-size:16px; font-weight:500; line-height:24px; }',
      '.bp-card__description { color:var(--bp-text-sub); font-size:13px; line-height:20px; }',
      '.bp-card__chevron { flex:none; margin-top:4px; color:var(--bp-text-dim); display:inline-flex; transition:transform .15s; }',
      '.bp-card--open .bp-card__chevron { transform:rotate(180deg); }',
      '.bp-card__body { display:flex; flex-direction:column; padding:0 20px 20px; border-top:.5px solid var(--bp-border); }',
      '.bp-hint { margin:12px 0 0; color:var(--bp-text-sub); font-size:13px; line-height:20px; }',
      '.bp-error { margin:8px 0 0; padding-left:8px; border-left:2px solid var(--bp-danger); color:var(--bp-text); font-size:13px; line-height:20px; }',
      '.bp-sections { display:flex; flex-direction:column; gap:12px; margin-top:16px; }',
      '.bp-section { display:flex; flex-direction:column; padding:12px 16px 4px; border-radius:var(--bp-radius-md); background:var(--bp-bg-sub); }',
      '.bp-section__head { display:flex; align-items:center; justify-content:space-between; gap:12px; min-height:36px; }',
      '.bp-section__title { font-size:14px; font-weight:500; line-height:22px; }',
      '.bp-section__description { margin:2px 0 0; color:var(--bp-text-sub); font-size:13px; line-height:20px; }',
      '.bp-rows { display:flex; flex-direction:column; margin-top:8px; }',
      '.bp-row { display:flex; align-items:center; justify-content:space-between; gap:12px; min-height:44px; padding:12px 0; }',
      '.bp-row + .bp-row { border-top:.5px solid var(--bp-border); }',
      '.bp-field__label { color:var(--bp-text-sub); font-size:13px; line-height:20px; }',
      '.bp-field__control { display:flex; align-items:center; gap:8px; flex:none; }',
      '.bp-input { box-sizing:border-box; width:104px; min-height:32px; padding:0 10px; border:1px solid var(--bp-border-strong);',
      '  border-radius:var(--bp-radius-sm); background:var(--bp-bg); color:var(--bp-text); font:inherit; font-size:14px; line-height:22px; }',
      '.bp-input:focus { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:0; }',
      '.bp-field__unit { flex:none; min-width:44px; text-align:right; color:var(--bp-text-dim); font-size:11px; line-height:18px; }',
      '.bp-switch { display:inline-flex; align-items:center; gap:8px; flex:none; min-height:32px; cursor:pointer; user-select:none; }',
      '.bp-switch input[type="checkbox"] { position:absolute; width:0; height:0; opacity:0; }',
      '.bp-switch__track { position:relative; flex-shrink:0; box-sizing:border-box; width:34px; height:19px; border-radius:999px;',
      '  background:var(--bp-bg-muted); border:1px solid var(--bp-border); transition:background .15s,border-color .15s; }',
      '.bp-switch__thumb { position:absolute; top:50%; left:2px; width:13px; height:13px; border-radius:50%;',
      '  background:var(--bp-switch-thumb); transform:translateY(-50%); transition:left .15s; }',
      '.bp-switch__label { color:var(--bp-text-sub); font-size:13px; line-height:20px; }',
      '.bp-switch:hover .bp-switch__track { background:color-mix(in srgb,var(--bp-bg-muted) 88%,var(--bp-text)); }',
      '.bp-switch input[type="checkbox"]:checked + .bp-switch__track { background:var(--bp-accent); border-color:var(--bp-accent); }',
      '.bp-switch input[type="checkbox"]:checked + .bp-switch__track .bp-switch__thumb { left:17px; }',
      '.bp-switch input[type="checkbox"]:focus-visible + .bp-switch__track { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:2px; }',
      '.bp-switch:has(input[type="checkbox"]:disabled) { opacity:.5; cursor:not-allowed; }',
      '.bp-footer { display:flex; align-items:center; gap:12px; margin-top:16px; padding-top:12px; border-top:.5px solid var(--bp-border); }',
      '.bp-footer .bp-hint { margin:0; }',
      '.bp-button { min-height:32px; padding:0 14px; border:1px solid var(--bp-border-strong); border-radius:var(--bp-radius-sm);',
      '  background:transparent; color:var(--bp-text); font:inherit; font-size:14px; line-height:22px; cursor:pointer; }',
      '.bp-button:hover:not(:disabled) { background:var(--bp-hover); }',
      '.bp-button--primary { border-color:var(--bp-accent); background:var(--bp-accent); color:var(--dsw-alias-bg-base); }',
      '.bp-button--primary:hover:not(:disabled) { border-color:var(--bp-accent-deep); background:var(--bp-accent-deep); }',
      '.bp-button:disabled { opacity:.5; cursor:not-allowed; }',
      '@media (prefers-reduced-motion: reduce) { .bp-card__chevron, .bp-switch__track, .bp-switch__thumb { transition:none; } }',
      '@media (max-width: 560px) { .bp-card__header { padding:16px; } .bp-card__body { padding:0 16px 16px; }',
      '  .bp-section { padding:12px 12px 4px; } }',
    ].join('\n')

    const h = React === undefined ? undefined : React.createElement

    const Switch = ({ checked, disabled, label, ariaLabel, onChange }) => h('label', { className: 'bp-switch' },
      h('input', {
        type: 'checkbox',
        checked,
        disabled,
        'aria-label': ariaLabel ?? label,
        onChange: (event) => onChange(event.target.checked),
      }),
      h('span', { className: 'bp-switch__track' }, h('span', { className: 'bp-switch__thumb' })),
      label === undefined || label === '' ? null : h('span', { className: 'bp-switch__label' }, label),
    )

    function SettingsPanel() {
      const [open, setOpen] = React.useState(false)
      const [config, setConfig] = React.useState(null)
      const [dirty, setDirty] = React.useState(false)
      const [saving, setSaving] = React.useState(false)
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      React.useEffect(() => {
        let alive = true
        loadConfig()
          .then((raw) => { if (alive) setConfig(normalizeConfig(raw ?? window.__dshBugPerf?.config)) })
          .catch(() => { if (alive) setConfig(normalizeConfig(DEFAULT_CONFIG)) })
        return () => { alive = false }
      }, [])
      const updateSection = (key, patch) => {
        setConfig({ ...config, [key]: { ...config[key], ...patch } })
        setDirty(true)
        setError('')
        setNotice('')
      }
      const save = async () => {
        setSaving(true)
        setError('')
        try {
          const response = await fetch(CONFIG_PATH, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ config }),
          })
          const body = await response.json().catch(() => undefined)
          if (!response.ok) throw new Error(body?.error ?? `HTTP ${response.status}`)
          setConfig(normalizeConfig(body?.config ?? config))
          setDirty(false)
          setNotice('已保存,刷新页面生效')
        } catch (failure) {
          setError(`保存失败:${failure instanceof Error ? failure.message : String(failure)}`)
        } finally {
          setSaving(false)
        }
      }
      return h('div', { className: 'bp-card' + (open ? ' bp-card--open' : '') },
        h('button', {
          type: 'button',
          className: 'bp-card__header',
          'aria-expanded': open,
          onClick: () => setOpen(!open),
        },
          h('span', { className: 'bp-card__head-text' },
            h('span', { className: 'bp-card__name' }, '缺陷兜底与性能补丁'),
            h('span', { className: 'bp-card__description' }, '会话流、终端与列表的运行时补丁;每个功能独立开关'),
          ),
          h('span', { className: 'bp-card__chevron', 'aria-hidden': 'true' },
            h('svg', { width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none' },
              h('path', {
                d: 'M3.5 5.25L7 8.75L10.5 5.25',
                stroke: 'currentColor',
                'stroke-width': '1.2',
                'stroke-linecap': 'round',
                'stroke-linejoin': 'round',
              }),
            ),
          ),
        ),
        open && h('div', { className: 'bp-card__body' },
          h('p', { className: 'bp-hint' }, '修改后点保存;客户端补丁刷新页面生效,列表瘦身在下次列表请求生效。'),
          error !== '' && h('p', { className: 'bp-error' }, error),
          config === null && h('p', { className: 'bp-hint' }, '加载配置…'),
          config !== null && h('div', { className: 'bp-sections' }, UI_SECTIONS.map((section) => h('section', { key: section.key, className: 'bp-section' },
            h('div', { className: 'bp-section__head' },
              h('span', { className: 'bp-section__title' }, section.title),
              h(Switch, {
                checked: config[section.key].enabled,
                disabled: saving,
                label: '启用',
                onChange: (enabled) => updateSection(section.key, { enabled }),
              }),
            ),
            h('p', { className: 'bp-section__description' }, section.description),
            section.fields.length === 0 && (section.toggles ?? []).length === 0 ? null : h('div', { className: 'bp-rows' },
              section.fields.map((field) => {
                const bounds = LIMITS[section.key]?.[field.name]
                return h('label', { key: field.name, className: 'bp-row' },
                  h('span', { className: 'bp-field__label' }, field.label),
                  h('span', { className: 'bp-field__control' },
                    h('input', {
                      type: 'number',
                      className: 'bp-input',
                      min: bounds?.min,
                      max: bounds?.max,
                      step: 1,
                      value: config[section.key][field.name],
                      disabled: saving,
                      onChange: (event) => {
                        const value = Number(event.target.value)
                        if (Number.isFinite(value)) updateSection(section.key, { [field.name]: value })
                      },
                    }),
                    h('span', { className: 'bp-field__unit' }, field.unit),
                  ),
                )
              }),
              (section.toggles ?? []).map((toggle) => h('div', { key: toggle.name, className: 'bp-row' },
                h('span', { className: 'bp-field__label' }, toggle.label),
                h(Switch, {
                  checked: config[section.key][toggle.name],
                  disabled: saving,
                  ariaLabel: toggle.label,
                  onChange: (value) => updateSection(section.key, { [toggle.name]: value }),
                }),
              )),
            ),
          ))),
          config !== null && h('div', { className: 'bp-footer' },
            h('button', {
              type: 'button',
              className: 'bp-button bp-button--primary',
              disabled: saving || !dirty,
              onClick: save,
            }, saving ? '保存中…' : '保存'),
            dirty && h('span', { className: 'bp-hint' }, '有未保存的修改'),
            !dirty && notice !== '' && h('span', { className: 'bp-hint' }, notice),
          ),
        ),
      )
    }

    // 设置卡片只占插件管理页的 bundle 配置槽(0.2.2 起官方唯一在用的 bundle 配置位);
    // settings.plugin.item 不在当前宿主的槽位契约里, 注册它只会留下永不触发的等待
    const SETTINGS_SLOT = 'plugins.bundle.config'
    const registerSettingsUi = (ctx) => {
      if (h === undefined || typeof ctx.inject !== 'function') return
      ctx.inject(['slots'], (scope) => {
        const slots = scope.slots
        if (slots === undefined) return
        try {
          scope.effect(() => {
            const style = document.createElement('style')
            style.setAttribute('data-plugin', PKG_ID)
            style.setAttribute('data-style', SETTINGS_STYLE_MARKER)
            style.textContent = UI_CSS
            document.head.appendChild(style)
            return () => style.remove()
          })
        } catch (error) {
          console.warn(`${LOG_PREFIX} styles unavailable:`, error instanceof Error ? error.message : String(error))
        }
        try {
          slots.inject(SETTINGS_SLOT, () => {
            try {
              slots.register({ name: SETTINGS_SLOT, key: PKG_ID }, () => h(SettingsPanel))
            } catch (error) {
              console.warn(`${LOG_PREFIX} settings slot ${SETTINGS_SLOT} register failed:`, error instanceof Error ? error.message : String(error))
            }
          })
        } catch (error) {
          console.warn(`${LOG_PREFIX} settings slot ${SETTINGS_SLOT} unavailable:`, error instanceof Error ? error.message : String(error))
        }
      })
    }

    // 每代安装的还原句柄收集器。apply 返回它也由 cordis 按 fiber 收集, 同时提前注册一个 effect:
    // apply 中途抛错时没有人返回句柄, 只有已注册的 effect 还能跑清理。
    // window 令牌兜底同页重放(模块重估不会跑上一代的清理), 否则定时器与监听按代数叠加。
    const DISPOSE_TOKEN = Symbol.for('@mzzsfy/dsh-bug-perf/dispose')
    const createLifecycle = (ctx) => {
      const disposers = []
      let disposed = false
      const run = (dispose) => {
        try {
          dispose()
        } catch (error) {
          console.warn(`${LOG_PREFIX} dispose failed:`, error instanceof Error ? error.message : String(error))
        }
      }
      const dispose = () => {
        if (disposed) return
        disposed = true
        for (const disposeOne of disposers.splice(0).reverse()) run(disposeOne)
        if (window[DISPOSE_TOKEN] === dispose) delete window[DISPOSE_TOKEN]
      }
      const previous = window[DISPOSE_TOKEN]
      if (typeof previous === 'function') run(previous)
      window[DISPOSE_TOKEN] = dispose
      if (typeof ctx?.effect === 'function') {
        try {
          ctx.effect(() => dispose)
        } catch (error) {
          console.warn(`${LOG_PREFIX} lifecycle effect unavailable:`, error instanceof Error ? error.message : String(error))
        }
      }
      return {
        get disposed() { return disposed },
        // 安装结果带 dispose 即纳入本代还原; 已卸载时立即还原, 不留跨代残留
        track(result) {
          const disposeOne = result?.dispose
          if (typeof disposeOne !== 'function') return result
          if (disposed) run(disposeOne)
          else disposers.push(disposeOne)
          return result
        },
        dispose,
      }
    }

    const apply = (ctx) => {
      const lifecycle = createLifecycle(ctx)
      registerSettingsUi(ctx)
      const report = { config: undefined, features: {} }
      window.__dshBugPerf = report
      const diag = createDiag(timers)
      report.diag = diag
      lifecycle.track(startDiagSampling({ win: window, clock: timers, diag, doc: window.document }))
      // 会话流连接在页面启动早期建立, 保活先按默认值同步安装, 配置到达后再校正间隔
      const keepAlive = lifecycle.track(safely(() => installSocketKeepAlive({
        win: window,
        options: DEFAULT_CONFIG.socketKeepAlive,
        clock: timers,
        diag,
        onDisabled: (reason) => { report.features.socketKeepAlive = { installed: false, reason } },
      })))
      report.features.socketKeepAlive = summarize(keepAlive)
      void (async () => {
        const config = normalizeConfig(await loadConfig())
        if (lifecycle.disposed) return
        report.config = config
        const reporting = startDiagReporting({ win: window, clock: timers, diag, options: config.diag })
        lifecycle.track(reporting)
        report.features.diag = reporting.enabled ? { installed: true } : { installed: false, reason: 'disabled' }
        if (!config.socketKeepAlive.enabled) {
          keepAlive.uninstall?.()
          report.features.socketKeepAlive = { installed: false, reason: 'disabled' }
        } else if (keepAlive.installed === true) {
          keepAlive.setIntervalMs?.(config.socketKeepAlive.intervalMs)
        }
        report.features.restartCoalesce = config.restartCoalesce.enabled
          ? lifecycle.track(installRestartCoalesceFromRequire({ requireImpl: require, windowMs: config.restartCoalesce.windowMs, timers }))
          : { installed: false, reason: 'disabled' }
        if (config.terminalWatchdog.enabled) {
          installTerminalWatchdogWhenReady(ctx, config.terminalWatchdog, report, lifecycle)
        } else {
          report.features.terminalWatchdog = { installed: false, reason: 'disabled' }
        }
        report.features.terminalWidthMeasure = config.terminalWidthMeasure.enabled
          ? summarize(lifecycle.track(safely(() => installTerminalWidthMeasure({ win: window, options: config.terminalWidthMeasure }))))
          : { installed: false, reason: 'disabled' }
        report.features.lowMotion = config.lowMotion.enabled
          ? summarize(lifecycle.track(safely(() => installLowMotion({ doc: window.document, options: config.lowMotion }))))
          : { installed: false, reason: 'disabled' }
        const stuckOptions = config.stuckSession
        const startStuckSession = (connection) => {
          // 服务就绪可能晚于本代卸载: 已卸载就不装, 避免装完立刻还原
          if (lifecycle.disposed) return
          report.actions = { reconnect: () => { try { connection?.reconnect?.() } catch { } } }
          report.features.stuckSession = stuckOptions.enabled
            ? summarize(lifecycle.track(safely(() => installStuckSession({ win: window, options: stuckOptions, clock: timers, connection }))))
            : { installed: false, reason: 'disabled' }
        }
        const startJobStreamLimit = (jobs) => {
          if (lifecycle.disposed) return
          report.features.jobStreamLimit = config.jobStreamLimit.enabled
            ? safely(() => {
              const result = lifecycle.track(installJobStreamLimit({ jobs, options: config.jobStreamLimit, workspacesOf: () => ctx.get?.('workspaces'), uiSessionOf: () => ctx.get?.('uiSession'), doc: window.document }))
              return result.installed === true ? { installed: true, state: result.state } : result
            })
            : { installed: false, reason: 'disabled' }
        }
        const startListProjectionQuiet = (sessions) => {
          if (lifecycle.disposed) return
          report.features.listProjectionQuiet = config.listProjectionQuiet.enabled
            ? safely(() => {
              const result = lifecycle.track(installListProjectionQuiet({ sessions, options: config.listProjectionQuiet, timers }))
              return result.installed === true ? { installed: true, state: result.state } : result
            })
            : { installed: false, reason: 'disabled' }
        }
        const readyJobs = ctx.get?.('jobs')
        if (readyJobs !== undefined || ctx.inject === undefined) {
          startJobStreamLimit(readyJobs)
        } else {
          ctx.inject(['jobs'], (scope) => { startJobStreamLimit(scope.jobs) })
        }
        const readySessions = ctx.get?.('sessions')
        if (readySessions !== undefined || ctx.inject === undefined) {
          startListProjectionQuiet(readySessions)
        } else {
          report.features.listProjectionQuiet = { installed: false, reason: 'waiting for sessions' }
          ctx.inject(['sessions'], (scope) => { startListProjectionQuiet(scope.sessions) })
        }
        const readyConnection = ctx.get?.('connection')
        if (readyConnection !== undefined || ctx.inject === undefined) {
          startStuckSession(readyConnection)
        } else {
          // connection 由核心插件提供; 等它就绪后再装, 避免错过主动重连入口
          ctx.inject(['connection'], (scope) => { startStuckSession(scope.connection) })
        }
        console.info(`${LOG_PREFIX} applied`, JSON.stringify(report.features))
      })().catch((error) => {
        report.features.applyError = error instanceof Error ? error.message : String(error)
        console.warn(`${LOG_PREFIX} apply failed:`, report.features.applyError)
      })
      return lifecycle.dispose
    }

    return {
      inject: [],
      apply,
      __test: {
        DEFAULT_CONFIG,
        LIMITS,
        DIAG_SAMPLE_MS,
        DIAG_MAX_SAMPLES,
        DIAG_MAX_SOCKETS,
        DIAG_PROBE_MS,
        DIAG_BLOCK_MS,
        normalizeConfig,
        registerSettingsUi,
        UI_SECTIONS,
        createDiag,
        startDiagSampling,
        startDiagReporting,
        createLifecycle,
        installRestartCoalesce,
        installRestartCoalesceFromRequire,
        watchdogTick,
        installTerminalWatchdog,
        installTerminalWidthMeasure,
        installSocketKeepAlive,
        installLowMotion,
        installJobStreamLimit,
        installListProjectionQuiet,
        LIST_PROJECTION_STRUCTURAL_KEYS,
        installStuckSession,
        sessionStalled,
      },
    }
  },
})
