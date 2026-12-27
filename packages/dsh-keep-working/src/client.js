// dsh-keep-working Client 半区:设置面板与报错等待操作。
// 以 DSH client-modules 自注册格式发布:__ModuleLoader__.load({id, factory}),
// factory(require) 中 require('react') 由 DSH client runtime 模块表解析。
// 配置写入后原地更新实时引擎，不丢弃已排定的恢复。

window.__ModuleLoader__.load({
  id: '@mzzsfy/dsh-keep-working',
  factory(require) {
    const { createElement: h, useCallback, useEffect, useRef, useState } = require('react')

    const PKG_ID = '@mzzsfy/dsh-keep-working'

    const API_PATH = 'api/keep-working/config'
    const RETRY_PATH = 'api/keep-working/retry'
    const SECOND = 1000
    const REQUEST_TIMEOUT_MS = 15 * SECOND
    const FEEDBACK_MS = 4 * SECOND
    const RETRY_REFRESH_MS = 5 * SECOND
    const ERROR_RECHECK_MS = 250
    const seconds = { min: 0, step: 'any', scale: SECOND, unit: '秒' }
    const count = { min: 1, max: Number.MAX_SAFE_INTEGER, step: 1, scale: 1, unit: '次' }
    const NUMBERS = {
      graceMs: { ...seconds, max: 5 * 60, label: '等待时间', hint: '未结案、中断等普通补发前的最短等待时间。同一回合内继续不等待。' },
      cooldownMs: { ...seconds, max: 60 * 60, label: '连续补发后的冷却', hint: '普通补发的基础间隔，不影响报错重试。' },
      maxConsecutive: { ...count, label: '快速补发次数', hint: '用完后，普通补发转为低频，仍受自动恢复次数限制。' },
      maxGoalFailures: { ...count, label: '最大自动恢复次数', hint: '首次请求不计。有产出或收到新用户消息后重新计数。' },
      scanLimit: { ...count, label: '扫描成功上限', hint: '每轮只计成功恢复的会话。', unit: '个' },
      freshMs: { ...seconds, scale: 60 * SECOND, unit: '分钟', max: 7 * 24 * 60, label: '发现时间窗',
        hint: '只发现最近有活动的会话。时间窗过短可能来不及扫描。' },
    }

    function numberError({ label, min, max, step, unit }, raw) {
      if (typeof raw !== 'string') return ''
      const n = Number(raw)
      if (step === 1) return Number.isSafeInteger(n) && n >= min ? '' : `${label}：请填写正整数`
      return raw.trim() && n >= min && n <= max ? '' : `${label}请输入 ${min} 至 ${max} ${unit}`
    }

    async function requestJson(path, signal, body) {
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      const bounded = AbortSignal.any([signal, timeout])
      try {
        const response = await fetch(path, body === undefined ? { signal: bounded, cache: 'no-store' } : {
          method: 'POST', signal: bounded,
          headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        })
        const payload = await response.json().catch(() => null)
        bounded.throwIfAborted()
        if (!response.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`)
        return payload
      } catch (error) {
        if (timeout.aborted && !signal.aborted) throw new Error('请求超时，请重试')
        throw error
      }
    }

    async function requestConfig(signal, patch) {
      const payload = await requestJson(API_PATH, signal, patch)
      const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
      if (payload?.ok !== true || !isRecord(payload.value) || (patch === undefined && !isRecord(payload.defaults))) {
        throw new Error('配置响应格式无效')
      }
      // 读写回包都按实际生效状态建立表单和基线，避免修改其他项时覆盖两键差异。
      const { value, defaults, retryDelaysMs } = payload
      return { value: { ...value, resumePausedGoals: value.resumeGoals && value.resumePausedGoals }, defaults, retryDelaysMs }
    }

    async function readRetry(sessionId, signal) {
      const payload = await requestJson(`${RETRY_PATH}?sessionId=${encodeURIComponent(sessionId)}`, signal)
      const retry = payload?.retry
      if (payload?.ok !== true || (retry !== null && (
        !Number.isSafeInteger(retry?.seq) || retry.seq < 0 ||
        !Number.isSafeInteger(retry.attempt) || retry.attempt < 1 ||
        !Number.isSafeInteger(retry.limit) || retry.limit < retry.attempt ||
        !Number.isSafeInteger(retry.remainingMs) || retry.remainingMs < 0
      ))) throw new Error('重试状态无效')
      return retry
    }

    async function stopRetry(sessionId, seq, signal) {
      const payload = await requestJson(RETRY_PATH, signal, { sessionId, seq })
      if (payload?.ok !== true || typeof payload.stopped !== 'boolean') throw new Error('停止结果无效')
      return payload.stopped
    }

    // 色彩槽位:根作用域声明包局部 token,直接引用宿主语义别名,不写 fallback
    // (规范见 DEVELOPMENT/plugin-ui-design.md,字面量在暗色主题与主题切换时漏色)
    const CSS = `
.kw-panel { --kw-accent: var(--dsw-alias-brand-primary); --kw-accent-deep: var(--dsw-alias-button-primary-hover);    --kw-danger: var(--dsw-alias-state-error-primary);  --kw-text: var(--dsw-alias-label-primary); --kw-text-sub: var(--dsw-alias-label-secondary); --kw-text-dim: var(--dsw-alias-label-tertiary); --kw-bg: var(--dsw-alias-bg-layer-1);  --kw-bg-muted: var(--dsw-alias-bg-module-platform); --kw-card: var(--dsw-alias-bg-layer-1); --kw-card-border: var(--dsw-alias-border-l2); --kw-border: var(--dsw-alias-border-l2); --kw-border-strong: var(--dsw-alias-border-l3); --kw-hover: var(--dsw-alias-interactive-bg-hover);  --kw-skeleton: var(--dsw-alias-bg-skeleton); --kw-radius-sm: var(--dsw-radius-sm); --kw-radius-md: var(--dsw-radius-md); 
  display: flex; flex-direction: column; gap: 16px; max-width: 560px; color: var(--kw-text); font-size: 14px; line-height: 22px; }
.kw-form { margin: 0; padding: 0; border: 0; min-inline-size: 0; }
.kw-head__hint { color: var(--kw-text-sub); font-size: 13px; line-height: 20px; }
.kw-card { padding: 12px 16px; background: var(--kw-card); border: .5px solid var(--kw-card-border); border-radius: var(--kw-radius-md); }
.kw-card__title { font-weight: 600; font-size: 14px; line-height: 22px; color: var(--kw-text); }
.kw-card > summary { display: list-item; cursor: pointer; margin: -12px -16px; padding: 12px 16px; }
.kw-card > summary:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); border-radius: var(--kw-radius-md); }
.kw-card[open] > summary, .kw-card > div.kw-card__title { margin-bottom: 8px; }
.kw-card__meta { color: var(--kw-text-sub); font-size: 12px; line-height: 18px; padding-bottom: 8px; }
.kw-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px 16px; align-items: center; padding: 12px 0; border-top: .5px solid var(--kw-border); }
.kw-row__text { display: flex; flex-direction: column; gap: 2px; min-width: 0; overflow-wrap: anywhere; }
.kw-row__label { color: var(--kw-text); font-size: 14px; line-height: 22px; }
.kw-row__hint { color: var(--kw-text-sub); font-size: 13px; line-height: 20px; }
.kw-row__control { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: flex-end; min-width: 0; }
.kw-unit { color: var(--kw-text-dim); font-size: 11px; line-height: 18px; }
.kw-number { width: 96px; height: 32px; box-sizing: border-box; padding: 0 10px; font: inherit; font-size: 14px; line-height: 22px; text-align: right; color: var(--kw-text); background: var(--kw-bg); border: 1px solid var(--kw-border-strong); border-radius: var(--kw-radius-sm); }
.kw-number:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
.kw-number[aria-invalid="true"] { border-color: var(--kw-danger); }
.kw-number:disabled { opacity: .5; cursor: not-allowed; }
.kw-field { display: flex; flex-direction: column; gap: 8px; padding: 12px 0; border-top: .5px solid var(--kw-border); }
.kw-field__label { color: var(--kw-text); font-size: 14px; line-height: 22px; }
.kw-textarea { width: 100%; box-sizing: border-box; min-height: 64px; padding: 8px 10px; font: inherit; font-size: 14px; line-height: 22px; color: var(--kw-text); background: var(--kw-bg); border: 1px solid var(--kw-border-strong); border-radius: var(--kw-radius-sm); resize: vertical; }
.kw-textarea:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
.kw-actions { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding-top: 4px; }
.kw-btn { height: 32px; padding: 0 14px; font: inherit; font-size: 14px; line-height: 22px; border-radius: var(--kw-radius-sm); border: 1px solid var(--kw-border-strong); background: transparent; color: var(--kw-text); cursor: pointer; transition: background .15s, border-color .15s; }
.kw-btn:hover { background: var(--kw-hover); }
.kw-btn--primary { background: var(--kw-accent); border-color: var(--kw-accent); color: var(--dsw-alias-bg-base); }
.kw-btn--primary:hover { background: var(--kw-accent-deep); border-color: var(--kw-accent-deep); }
.kw-btn:disabled { opacity: .5; cursor: not-allowed; }
.kw-status { font-size: 12px; line-height: 18px; color: var(--kw-text-dim); }
.kw-status--error { border-left: 2px solid var(--kw-danger); padding-left: 8px; color: var(--kw-text); }
.kw-skeleton { display: flex; flex-direction: column; gap: 8px; padding: 12px 0; }
.kw-skeleton__row { height: 16px; border-radius: var(--kw-radius-sm); background: var(--kw-skeleton); }
.kw-switch { position: relative; display: inline-flex; align-items: center; justify-content: center; min-width: 44px; min-height: 44px; cursor: pointer; }
.kw-switch input[type="checkbox"] { position: absolute; opacity: 0; width: 0; height: 0; }
.kw-switch__track { position: relative; flex: none; width: 34px; height: 19px; box-sizing: border-box; border-radius: 999px; background: var(--kw-bg-muted); border: 1px solid var(--kw-border); transition: background .15s, border-color .15s; }
.kw-switch__thumb { position: absolute; top: 50%; left: 2px; width: 13px; height: 13px; border-radius: 50%; background: var(--kw-text-dim); transform: translateY(-50%); transition: left .15s, background .15s; }
.kw-switch:hover .kw-switch__track { background: color-mix(in srgb, var(--kw-bg-muted) 88%, var(--kw-text)); }
.kw-switch input[type="checkbox"]:checked + .kw-switch__track { background: var(--kw-accent); border-color: var(--kw-accent); }
.kw-switch input[type="checkbox"]:checked + .kw-switch__track .kw-switch__thumb { left: 17px; background: var(--kw-bg); }
.kw-switch input[type="checkbox"]:focus-visible + .kw-switch__track { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
.kw-switch input[type="checkbox"]:disabled + .kw-switch__track { opacity: .5; cursor: not-allowed; }
@media (max-width: 640px) {
  .kw-row--number { grid-template-columns: 1fr; gap: 8px; }
  .kw-row--number .kw-row__control { justify-content: flex-start; }
}
@media (prefers-reduced-motion: reduce) {
  .kw-switch__track, .kw-switch__thumb, .kw-btn { transition: none; }
}
/* 与宿主待办共用输入卡宽度和两侧留白。 */
.kw-retry {
  box-sizing: border-box; margin-inline: auto; container-type: inline-size;
  width: calc(100% - 2 * var(--dsh-composer-side-clearance) - 4 * var(--dsh-composer-dock-inset));
  max-width: calc(var(--dsh-composer-card-max-width) - 4 * var(--dsh-composer-dock-inset));
  display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 8px 12px;
  border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font-size: 12px; line-height: 18px;
}
.kw-retry--error { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); }
.kw-retry__message { display: flex; align-items: center; gap: 8px; flex: 1 1 9em; min-width: 0; overflow-wrap: anywhere; }
.kw-retry__message svg { flex: none; color: var(--dsw-alias-state-error-primary); }
.kw-retry__status { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; }
.kw-retry__reason { padding-inline-end: 12px; border-inline-end: 1px solid var(--dsw-alias-border-l3); }
.kw-retry__count { font-weight: 500; margin-inline-start: 4px; font-variant-numeric: tabular-nums; }
.kw-retry__actions { display: flex; align-items: center; gap: 12px; margin-inline-start: auto; }
.kw-retry__time { display: inline-flex; align-items: center; gap: 4px; font-variant-numeric: tabular-nums; font-weight: 500; white-space: nowrap; }
.kw-retry__time svg { color: var(--dsw-alias-label-secondary); }
@container (max-width: 340px) {
  .kw-retry__reason { display: none; }
}
.kw-retry button { flex: none; height: 28px; padding: 0 12px; font: inherit; color: inherit; background: transparent; border: 1px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-sm); cursor: pointer; }
.kw-retry button:enabled:hover { background: var(--dsw-alias-interactive-bg-hover); }
.kw-retry button:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
.kw-retry button:disabled { opacity: .5; cursor: not-allowed; }
`

    function RetryDock({ session }) {
      if (!session?.sessionId || session.subagent !== null || session.openState !== 'open' ||
          session.removed || session.blank || session.running) return null
      return h(RetryNotice, { key: session.sessionId, sessionId: session.sessionId, error: session.lastAgentError })
    }

    function RetryNotice({ sessionId, error }) {
      const [retry, setRetry] = useState(null)
      const [secondsLeft, setSecondsLeft] = useState(0)
      const [stopping, setStopping] = useState(false)
      const [feedback, setFeedback] = useState('')
      const [failure, setFailure] = useState('')
      const query = useRef(null)
      const post = useRef(null)

      const load = useCallback(async () => {
        if (post.current) return
        query.current?.abort()
        const controller = new AbortController()
        query.current = controller
        const { signal } = controller
        try {
          const next = await readRetry(sessionId, signal)
          if (signal.aborted) return
          setRetry(next)
          setSecondsLeft(next ? Math.ceil(next.remainingMs / SECOND) : 0)
          setFailure('')
          return next
        } catch {
          if (!signal.aborted) setFailure('无法确认自动重试状态。')
        }
      }, [sessionId])

      useEffect(() => {
        let active = true
        let timer
        // 错误提示可能先于终态到达。无工作时只补查一次，不留常驻查询。
        void load().then(next => {
          if (active && error && next === null) timer = setTimeout(load, ERROR_RECHECK_MS)
        })
        return () => { active = false; clearTimeout(timer) }
      }, [load, error])
      useEffect(() => () => {
        query.current?.abort()
        post.current?.abort()
      }, [])

      useEffect(() => {
        if (!retry || stopping || failure) return
        const refresh = () => { if (!document.hidden) void load() }
        const delay = Math.min(retry.remainingMs || RETRY_REFRESH_MS, RETRY_REFRESH_MS)
        const timer = setTimeout(refresh, delay)
        document.addEventListener('visibilitychange', refresh)
        return () => {
          clearTimeout(timer)
          document.removeEventListener('visibilitychange', refresh)
        }
      }, [retry, stopping, failure, load])

      useEffect(() => {
        if (!feedback) return
        const timer = setTimeout(() => setFeedback(''), FEEDBACK_MS)
        return () => clearTimeout(timer)
      }, [feedback])

      useEffect(() => {
        if (!retry?.remainingMs) return
        const deadline = Date.now() + retry.remainingMs
        const timer = setInterval(() => {
          const left = Math.max(0, deadline - Date.now())
          setSecondsLeft(Math.ceil(left / SECOND))
          if (!left) clearInterval(timer)
        }, SECOND)
        return () => clearInterval(timer)
      }, [retry])

      async function stop() {
        if (!retry || post.current) return
        query.current?.abort()
        const controller = new AbortController()
        post.current = controller
        const { signal } = controller
        setStopping(true)
        setFeedback('')
        setFailure('')
        try {
          const stopped = await stopRetry(sessionId, retry.seq, signal)
          if (signal.aborted) return
          setRetry(null)
          setFeedback(stopped ? '已停止本次自动重试。' : '上次等待已结束，未能停止。')
          post.current = null
          if (!stopped) void load()
        } catch {
          if (!signal.aborted) setFailure('未能确认停止结果，请再试。')
        } finally {
          post.current = null
          if (!signal.aborted) setStopping(false)
        }
      }

      if (!retry && !feedback && !failure) return null
      return h('div', { className: retry || failure ? 'kw-retry kw-retry--error' : 'kw-retry' },
        h('div', { className: 'kw-retry__message' },
          (retry || failure) && h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': true },
            h('path', { fill: 'currentColor', fillRule: 'evenodd', d: 'M6.7 2a1.5 1.5 0 0 1 2.6 0l6 10.4a1.5 1.5 0 0 1-1.3 2.2H2a1.5 1.5 0 0 1-1.3-2.2ZM7.2 5h1.6v5H7.2Zm0 6.2h1.6v1.6H7.2Z' })),
          failure ? h('span', { role: 'alert' }, failure)
            : h('span', { className: 'kw-retry__status', role: 'status' }, feedback,
              retry && h('span', { className: 'kw-retry__reason' }, feedback ? '新回合出错' : '回合出错'),
              retry && h('span', null, '等待重试 ', h('span', { className: 'kw-retry__count' }, `${retry.attempt}/${retry.limit}`)))),
        retry ? h('div', { className: 'kw-retry__actions' },
          secondsLeft > 0 && h('span', { className: 'kw-retry__time', role: 'timer', 'aria-label': `距离重试还有 ${secondsLeft} 秒` },
            h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, 'aria-hidden': true },
              h('circle', { cx: 8, cy: 8, r: 6.5 }), h('path', { d: 'M8 4.5V8l2.5 1.5', strokeLinecap: 'round', strokeLinejoin: 'round' })),
            `${secondsLeft}s`),
          h('button', { type: 'button', onClick: stop, disabled: stopping }, stopping ? '停止中…' : '不继续'))
          : failure && h('button', { type: 'button', onClick: load }, '重新查询'))
    }

    const group = (title, ...children) => h('details', { className: 'kw-card' },
      h('summary', { className: 'kw-card__title' }, title), ...children)

    const row = (key, label, hint, control, unit) =>
      h('div', { className: unit ? 'kw-row kw-row--number' : 'kw-row', key },
        h('div', { className: 'kw-row__text' },
          h('label', { className: 'kw-row__label', htmlFor: `kw-${key}` }, label),
          h('span', { className: 'kw-row__hint', id: `kw-${key}-hint` }, hint)),
        h('div', { className: 'kw-row__control' }, control,
          unit && h('span', { className: 'kw-unit', id: `kw-${key}-unit` }, unit)))

    function KeepWorkingPanel() {
      const [config, setConfig] = useState(null)
      const [defaults, setDefaults] = useState(null)
      const [retryDelays, setRetryDelays] = useState('')
      const [status, setStatus] = useState('')
      const [failed, setFailed] = useState(false)

      const [saving, setSaving] = useState(false)
      const form = useRef(null)
      const baseline = useRef(null)
      const resetRequested = useRef(false)
      const request = useRef(null)

      const load = useCallback(async () => {
        if (request.current !== null) return
        const controller = new AbortController()
        request.current = controller
        setFailed(false)
        try {
          const payload = await requestConfig(controller.signal)
          if (controller.signal.aborted) return
          baseline.current = payload.value
          setConfig(payload.value)
          setDefaults(payload.defaults)
          const delays = payload.retryDelaysMs
          if (Array.isArray(delays) && delays.every(ms => Number.isSafeInteger(ms) && ms > 0)) {
            setRetryDelays(delays.map(ms => ms / SECOND).join('、'))
          }
          setStatus('')
        } catch (error) {
          if (controller.signal.aborted) return
          setStatus(`读取失败：${error.message}`)
          setFailed(true)
        } finally {
          if (request.current === controller) request.current = null
        }
      }, [])

      useEffect(() => {
        void load()
        return () => {
          request.current?.abort()
          request.current = null
        }
      }, [load])

      const patch = (key, value) => {
        if (request.current !== null) return
        setFailed(false)
        setStatus('')
        setConfig((current) => ({ ...current, [key]: value }))
      }

      const save = async () => {
        if (config === null || baseline.current === null || request.current !== null) return
        const changes = {}
        for (const key of Object.keys(defaults)) {
          const raw = config[key]
          let value = raw
          const field = NUMBERS[key]
          if (field && typeof raw === 'string') {
            const error = numberError(field, raw)
            if (error) {
              setStatus(error)
              setFailed(true)
              const input = form.current?.querySelector(`#kw-${key}`)
              const group = input?.closest('details')
              if (group) group.open = true
              input?.focus()
              return
            }
            // 只换算实际修改的输入，避免原始毫秒值经除乘往返发生浮点漂移。
            const n = Number(raw)
            if (!resetRequested.current && n === baseline.current[key] / field.scale) continue
            value = n * field.scale
          }
          if (resetRequested.current || value !== baseline.current[key]) changes[key] = value
        }
        if (Object.keys(changes).length === 0) {
          setStatus('没有待保存的改动')
          setFailed(false)
          return
        }
        const controller = new AbortController()
        request.current = controller
        setSaving(true)
        setFailed(false)
        setStatus('保存中')
        try {
          const { value } = await requestConfig(controller.signal, changes)
          if (controller.signal.aborted) return
          baseline.current = value
          resetRequested.current = false
          setConfig(value)
          setStatus('已保存，立即生效')
        } catch (error) {
          if (controller.signal.aborted) return
          setStatus(`保存失败：${error.message}`)
          setFailed(true)
        } finally {
          if (request.current === controller) request.current = null
          if (!controller.signal.aborted) setSaving(false)
        }
      }

      const reset = () => {
        if (defaults === null || request.current !== null) return
        resetRequested.current = true
        setConfig((current) => ({ ...current, ...defaults }))
        setStatus('已填入默认值，点保存生效')
        setFailed(false)
      }

      if (config === null) {
        return h('div', { className: 'kw-panel' }, h('div', { className: 'kw-card' },
          failed ? h('p', { role: 'alert' }, status) : h('div', {
            className: 'kw-skeleton', role: 'status', 'aria-busy': true, 'aria-label': '正在读取配置',
          }, [0, 1, 2].map((key) => h('div', { className: 'kw-skeleton__row', key }))),
          failed && h('button', { type: 'button', className: 'kw-btn', onClick: () => void load() }, '重试')))
      }

      const switchRow = (key, label, hint, checked = config[key] === true) =>
        row(key, label, hint, h('label', { className: 'kw-switch' },
          h('input', {
            type: 'checkbox', id: `kw-${key}`, checked, 'aria-label': label, 'aria-describedby': `kw-${key}-hint`,
            onChange: ({ target }) => patch(key, key === 'paused' ? !target.checked : target.checked),
          }),
          h('span', { className: 'kw-switch__track' }, h('span', { className: 'kw-switch__thumb' }))))

      const numberRow = (key, extraHint = '') => {
        const field = NUMBERS[key]
        const { label, hint, unit, scale, min, max, step } = field
        const raw = config[key]
        const error = numberError(field, raw)
        return row(key, label, error || hint + extraHint, h('input', {
          className: 'kw-number', id: `kw-${key}`, type: 'number', min, max, step,
          'aria-label': label, 'aria-describedby': `kw-${key}-unit kw-${key}-hint`, 'aria-invalid': !!error,
          value: typeof raw === 'string' ? raw : raw / scale,
          onChange: ({ target }) => patch(key, target.value),
        }), unit)
      }

      const textField = (key, label) => h('label', { className: 'kw-field', key },
        h('span', { className: 'kw-field__label' }, label),
        h('textarea', {
          className: 'kw-textarea', 'aria-label': label, value: config[key],
          onChange: ({ target }) => patch(key, target.value),
        }))

      return h('fieldset', { className: 'kw-panel kw-form', ref: form, disabled: saving, 'aria-label': '持续工作配置' },
        h('div', { className: 'kw-head__hint' }, resetRequested.current
          ? '保存会更新全部面板设置，包括折叠项。'
          : '更改和恢复默认都需点击「保存」才生效。'),
        h('div', { className: 'kw-card' },
          h('div', { className: 'kw-card__title' }, '常用开关'),
          switchRow('paused', '启用自动继续', '手动停止或取消原因不明时不自动继续。关闭会撤销待补发任务，不改动宿主原有队列。', !config.paused),
          switchRow('resumePausedGoals', '开轮时恢复目标', '每个新回合的首步执行前，恢复待继续或已暂停的目标。手动发言和工具通知也会触发。关闭不影响消息补发。'),
          switchRow('resumeSilentTurns', '恢复空回合', '模型没有可见回复时，优先在本回合继续。'),
          switchRow('enforceClosure', '强制结案标记', '末行缺少 TASK_DONE 或 TASK_BLOCKED: 原因 时，优先在本回合提醒一次。', config.enforceClosure !== false),
          switchRow('closureReminder', '运行中注入提示词', '强制结案时，将提醒并入长回合的当前步骤，不另开回合。'),
          switchRow('pauseWhenOffline', '断网时暂停', '联网后自动继续重试。')),
        group('重试节奏',
          h('div', { className: 'kw-card__meta' },
            retryDelays && `连续报错且没有新产出时，依次等待 ${retryDelays} 秒，之后重复最后一档。`,
            '报错重试不受下方等待时间、冷却和快速补发次数影响。可点倒计时旁的「不继续」。'),
          numberRow('graceMs'), numberRow('cooldownMs'), numberRow('maxConsecutive'),
          numberRow('maxGoalFailures', defaults?.maxGoalFailures ? `默认 ${defaults.maxGoalFailures} 次。` : '')),
        group('启动扫描',
          switchRow('scanOnBoot', '重启后接着跑', '启动时检查可恢复的回合和原队列，跳过手动停止或取消原因不明的会话。关闭不影响接回已登记的补发。'),
          numberRow('scanLimit'), numberRow('freshMs')),
        group('补发文案',
          h('div', { className: 'kw-card__meta' }, '有消息排队时不补发。两条队列都为空时，才按原因使用以下文案。'),
          textField('continueText', '出错后'), textField('continueTextInterrupted', '中断后'),
          textField('restartText', 'dsh 重启后'), textField('continueTextSilent', '空回合'),
          textField('continueTextMaxTokens', '输出截断'), textField('closureText', '未结案提醒')),
        h('div', { className: 'kw-actions' },
          h('button', { type: 'button', className: 'kw-btn kw-btn--primary', disabled: saving, onClick: () => void save() }, '保存'),
          h('button', { type: 'button', className: 'kw-btn', disabled: saving, onClick: reset }, '恢复默认'),
          h('span', { className: failed ? 'kw-status kw-status--error' : 'kw-status', role: failed ? 'alert' : 'status' }, status)))
    }

    return {
      name: 'keep-working',
      // 设置分区挂载在 slots 上,缺声明时宿主拒绝服务访问
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => {
          const style = document.createElement('style')
          // 自带 data-plugin:缺失时宿主 claimStyles 会把样式归属给后续材质化插件,其重建即误删
          style.setAttribute('data-plugin', '@mzzsfy/dsh-keep-working')
          style.textContent = CSS
          document.head.appendChild(style)
          return () => style.remove()
        }, 'keep-working styles')
        // 配置卡片挂在插件管理页的包详情里,与 context 等插件同形态,不占设置导航项
        ctx.slots.inject('plugins.bundle.config', () =>
          ctx.slots.register(
            { name: 'plugins.bundle.config', key: PKG_ID },
            () => h(KeepWorkingPanel),
          ))
        // 在宿主待办、目标和任务列表下方，输入框之前。
        ctx.slots.inject('conversation.input.dock', () =>
          ctx.slots.register({ name: 'conversation.input.dock', id: 'keep-working-retry', order: 30 }, RetryDock))
      },
      __test: { KeepWorkingPanel },
    }
  },
})
