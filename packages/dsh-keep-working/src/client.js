// dsh-keep-working Client 半区:设置面板(总开关、节奏、恢复项、文案)。
// 以 DSH client-modules 自注册格式发布:__ModuleLoader__.load({id, factory}),
// factory(require) 中 require('react') 由 DSH client runtime 模块表解析。
// 配置写入后原地更新实时引擎，不丢弃已排定的恢复。

window.__ModuleLoader__.load({
  id: '@mzzsfy/dsh-keep-working',
  factory(require) {
    const React = require('react')
    const { useCallback, useEffect, useRef, useState } = React

    const PKG_ID = '@mzzsfy/dsh-keep-working'

    const API_PATH = 'api/keep-working/config'
    const NUMBER_MIN = { graceMs: 0, cooldownMs: 0, maxConsecutive: 1, maxGoalFailures: 1 }
    const REQUEST_TIMEOUT_MS = 15 * 1000

    async function requestConfig(signal, patch) {
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      const bounded = AbortSignal.any([signal, timeout])
      try {
        const response = await fetch(API_PATH, patch === undefined ? { signal: bounded } : {
          method: 'POST', signal: bounded,
          headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch),
        })
        const payload = await response.json().catch(() => null)
        bounded.throwIfAborted()
        if (!response.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`)
        const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
        if (payload?.ok !== true || !isRecord(payload.value) || (patch === undefined && !isRecord(payload.defaults))) {
          throw new Error('配置响应格式无效')
        }
        return payload
      } catch (error) {
        if (timeout.aborted && !signal.aborted) throw new Error('请求超时，请重试')
        throw error
      }
    }

    // 毫秒字段在面板按秒编辑,避免用户数零
    const MS_PER_SECOND = 1000

    const HEAD_HINT = '开关与数字在点保存后才生效;恢复默认只把默认值填回输入框,仍需保存。'

    // 色彩槽位:根作用域声明包局部 token,直接引用宿主语义别名,不写 fallback
    // (规范见 DEVELOPMENT/plugin-ui-design.md,字面量在暗色主题与主题切换时漏色)
    const CSS = `
.kw-panel { --kw-accent: var(--dsw-alias-brand-primary); --kw-accent-deep: var(--dsw-alias-button-primary-hover);    --kw-danger: var(--dsw-alias-state-error-primary);  --kw-text: var(--dsw-alias-label-primary); --kw-text-sub: var(--dsw-alias-label-secondary); --kw-text-dim: var(--dsw-alias-label-tertiary); --kw-bg: var(--dsw-alias-bg-layer-1);  --kw-bg-muted: var(--dsw-alias-bg-module-platform); --kw-card: var(--dsw-alias-bg-layer-1); --kw-card-border: var(--dsw-alias-border-l2); --kw-border: var(--dsw-alias-border-l2); --kw-border-strong: var(--dsw-alias-border-l3); --kw-hover: var(--dsw-alias-interactive-bg-hover);  --kw-skeleton: var(--dsw-alias-bg-skeleton); --kw-radius-sm: var(--dsw-radius-sm); --kw-radius-md: var(--dsw-radius-md); 
  display: flex; flex-direction: column; gap: 16px; max-width: 560px; color: var(--kw-text); font-size: 14px; line-height: 22px; }
.kw-form { margin: 0; padding: 0; border: 0; min-inline-size: 0; }
.kw-head { display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; }
.kw-head__hint { color: var(--kw-text-sub); font-size: 13px; line-height: 20px; }
.kw-card { display: flex; flex-direction: column; padding: 14px 16px; background: var(--kw-card); border: .5px solid var(--kw-card-border); border-radius: var(--kw-radius-md); }
.kw-card__head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; padding-bottom: 8px; }
.kw-card__title { font-weight: 600; font-size: 14px; line-height: 22px; color: var(--kw-text); }
.kw-card__meta { margin-left: auto; color: var(--kw-text-dim); font-size: 12px; line-height: 18px; }
.kw-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px 16px; align-items: center; padding: 12px 0; border-top: .5px solid var(--kw-border); }
.kw-row__text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.kw-row__label { color: var(--kw-text); font-size: 14px; line-height: 22px; }
.kw-row__hint { color: var(--kw-text-sub); font-size: 13px; line-height: 20px; }
.kw-row__control { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: flex-end; min-width: 0; }
.kw-unit { color: var(--kw-text-dim); font-size: 11px; line-height: 18px; }
.kw-number { width: 96px; height: 32px; box-sizing: border-box; padding: 0 10px; font: inherit; font-size: 14px; line-height: 22px; text-align: right; color: var(--kw-text); background: var(--kw-bg); border: 1px solid var(--kw-border-strong); border-radius: var(--kw-radius-sm); }
.kw-number:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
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
.kw-status--error { color: var(--kw-danger); }
.kw-skeleton { display: flex; flex-direction: column; gap: 8px; padding: 12px 0; }
.kw-skeleton__row { height: 16px; border-radius: var(--kw-radius-sm); background: var(--kw-skeleton); }
.kw-switch { position: relative; display: inline-flex; align-items: center; cursor: pointer; }
.kw-switch input[type="checkbox"] { position: absolute; opacity: 0; width: 0; height: 0; }
.kw-switch__track { position: relative; flex: none; width: 34px; height: 19px; box-sizing: border-box; border-radius: 999px; background: var(--kw-bg-muted); border: 1px solid var(--kw-border); transition: background .15s, border-color .15s; }
.kw-switch__thumb { position: absolute; top: 50%; left: 2px; width: 13px; height: 13px; border-radius: 50%; background: var(--kw-text-dim); transform: translateY(-50%); transition: left .15s, background .15s; }
.kw-switch:hover .kw-switch__track { background: color-mix(in srgb, var(--kw-bg-muted) 88%, var(--kw-text)); }
.kw-switch input[type="checkbox"]:checked + .kw-switch__track { background: var(--kw-accent); border-color: var(--kw-accent); }
.kw-switch input[type="checkbox"]:checked + .kw-switch__track .kw-switch__thumb { left: 17px; background: var(--kw-bg); }
.kw-switch input[type="checkbox"]:focus-visible + .kw-switch__track { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
.kw-switch input[type="checkbox"]:disabled + .kw-switch__track { opacity: .5; cursor: not-allowed; }
@media (max-width: 640px) {
  .kw-card { padding: 16px; }
  .kw-row { grid-template-columns: 1fr; gap: 8px; }
  .kw-row__control { justify-content: flex-start; }
}
`

    /** 布尔项:label 包裹视觉隐藏的 checkbox 与胶囊轨道,规约要求的开关形态。 */
    const switchRow = (key, label, hint, value, onChange) =>
      React.createElement(
        'div',
        { className: 'kw-row', key },
        React.createElement(
          'div',
          { className: 'kw-row__text' },
          React.createElement('div', { className: 'kw-row__label' }, label),
          hint === undefined ? null : React.createElement('div', { className: 'kw-row__hint' }, hint),
        ),
        React.createElement(
          'div',
          { className: 'kw-row__control' },
          React.createElement(
            'label',
            { className: 'kw-switch' },
            React.createElement('input', {
              type: 'checkbox',
              'aria-label': label,
              checked: value === true,
              onChange: (event) => onChange(event.target.checked),
            }),
            React.createElement(
              'span',
              { className: 'kw-switch__track' },
              React.createElement('span', { className: 'kw-switch__thumb' }),
            ),
          ),
        ),
      )

    /** 数值项:毫秒字段按秒显示,写回时换算;单位随字段类型固定展示。 */
    const numberRow = (key, label, hint, value, unitMs, onChange) =>
      React.createElement(
        'div',
        { className: 'kw-row', key },
        React.createElement(
          'div',
          { className: 'kw-row__text' },
          React.createElement('div', { className: 'kw-row__label' }, label),
          hint === undefined ? null : React.createElement('div', { className: 'kw-row__hint' }, hint),
        ),
        React.createElement(
          'div',
          { className: 'kw-row__control' },
          React.createElement('input', {
            className: 'kw-number',
            'aria-label': label,
            type: 'number',
            min: NUMBER_MIN[key],
            step: unitMs ? 'any' : 1,
            value: typeof value === 'string' ? value : unitMs ? value / MS_PER_SECOND : value,
            onChange: (event) => onChange(event.target.value),
          }),
          React.createElement('span', { className: 'kw-unit' }, unitMs ? '秒' : '次'),
        ),
      )

    const textField = (key, label, value, onChange) =>
      React.createElement(
        'div',
        { className: 'kw-field', key },
        React.createElement('div', { className: 'kw-field__label' }, label),
        React.createElement('textarea', {
          className: 'kw-textarea',
          'aria-label': label,
          value,
          onChange: (event) => onChange(event.target.value),
        }),
      )

    function KeepWorkingPanel() {
      const [config, setConfig] = useState(null)
      const [defaults, setDefaults] = useState(null)
      const [status, setStatus] = useState('')
      const [failed, setFailed] = useState(false)

      const [saving, setSaving] = useState(false)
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
        setConfig((current) => ({ ...current, [key]: value }))
      }

      const save = async () => {
        if (config === null || baseline.current === null || request.current !== null) return
        const changes = {}
        for (const [key, raw] of Object.entries(config)) {
          let value = raw
          if (Object.hasOwn(NUMBER_MIN, key) && typeof raw === 'string') {
            const numeric = Number(raw)
            value = key === 'maxConsecutive' || key === 'maxGoalFailures' ? numeric : numeric * MS_PER_SECOND
            if (raw.trim() === '' || !Number.isFinite(value) || value < NUMBER_MIN[key] ||
                ((key === 'maxConsecutive' || key === 'maxGoalFailures') && !Number.isInteger(value))) {
              setStatus('请输入有效的等待时间、冷却时间和补发次数')
              setFailed(true)
              return
            }
          }
          if (value !== baseline.current[key] || (resetRequested.current && Object.hasOwn(defaults, key))) changes[key] = value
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

      if (config === null && failed) {
        return React.createElement('div', { className: 'kw-panel' },
          React.createElement('div', { className: 'kw-card' },
            React.createElement('p', { role: 'alert' }, status),
            React.createElement('button', { type: 'button', className: 'kw-btn', onClick: () => void load() }, '重试')))
      }
      if (config === null) {
        return React.createElement(
          'div',
          { className: 'kw-panel' },
          React.createElement(
            'div',
            { className: 'kw-head' },
            React.createElement('span', { className: 'kw-head__hint' }, status === '' ? '正在读取配置…' : status),
          ),
          React.createElement(
            'div',
            { className: 'kw-card' },
            React.createElement(
              'div',
              { className: 'kw-skeleton', 'aria-busy': 'true' },
              [0, 1, 2].map((index) => React.createElement('div', { className: 'kw-skeleton__row', key: index })),
            ),
          ),
        )
      }

      return React.createElement(
        'fieldset',
        { className: 'kw-panel kw-form', disabled: saving, 'aria-label': '持续工作配置' },
        React.createElement(
          'div',
          { className: 'kw-head' },
          React.createElement('span', { className: 'kw-head__hint' }, HEAD_HINT),
        ),
        React.createElement(
          'div',
          { className: 'kw-card' },
          React.createElement('div', { className: 'kw-card__head' }, React.createElement('span', { className: 'kw-card__title' }, '总开关')),
          switchRow(
            'enabled',
            '启用自动继续',
            '关闭后不再补发任何消息,已排队的发送一并取消',
            config.paused !== true,
            (next) => patch('paused', next !== true),
          ),
        ),
        React.createElement(
          'div',
          { className: 'kw-card' },
          React.createElement('div', { className: 'kw-card__head' }, React.createElement('span', { className: 'kw-card__title' }, '节奏')),
          numberRow(
            'graceMs',
            '等待时间',
            '回合结束后等多久再补发,留出用户插话的间隙',
            config.graceMs,
            true,
            (next) => patch('graceMs', next),
          ),
          numberRow(
            'cooldownMs',
            '连续补发后的冷却',
            '同一会话连续补发时,每次都按倍数拉长,这是起始值',
            config.cooldownMs,
            true,
            (next) => patch('cooldownMs', next),
          ),
          numberRow(
            'maxConsecutive',
            '快速补发次数',
            '连续补发的前几次按冷却节奏跑,超过该次数后改为低频(退避上界间隔)继续,不会停手',
            config.maxConsecutive,
            false,
            (next) => patch('maxConsecutive', next),
          ),
          numberRow(
            'maxGoalFailures',
            '最大连续失败次数',
            '连续零产出的失败回合达到该次数后停止自动恢复;有一次有效输出就重新计数',
            config.maxGoalFailures,
            false,
            (next) => patch('maxGoalFailures', next),
          ),
        ),
        React.createElement(
          'div',
          { className: 'kw-card' },
          React.createElement('div', { className: 'kw-card__head' }, React.createElement('span', { className: 'kw-card__title' }, '恢复项')),
          switchRow(
            'enforceClosure',
            '强制结案标记',
            '末行单独写 TASK_DONE 结案，声明 TASK_BLOCKED: 原因 可停止补发。关闭后不补发结案提醒，系统提示词不变。',
            config.enforceClosure !== false,
            (next) => patch('enforceClosure', next),
          ),
          switchRow(
            'closureReminder',
            '运行中注入提示词',
            '长回合里按 token 增量把结案规则重新投放到模型眼前。关闭后只在系统提示词里下发一次，中途不打断。',
            config.closureReminder === true,
            (next) => patch('closureReminder', next),
          ),
          switchRow(
            'scanOnBoot',
            '重启后接着跑',
            '宿主启动时扫描上次没结案的会话',
            config.scanOnBoot,
            (next) => patch('scanOnBoot', next),
          ),
          switchRow(
            'resumeSilentTurns',
            '恢复空回合',
            '模型只输出了思考、没有可见回复时也补发',
            config.resumeSilentTurns,
            (next) => patch('resumeSilentTurns', next),
          ),
          switchRow(
            'pauseWhenOffline',
            '断网时暂停',
            '网络不通时不重试,联网后自动继续',
            config.pauseWhenOffline,
            (next) => patch('pauseWhenOffline', next),
          ),
        ),
        React.createElement(
          'div',
          { className: 'kw-card' },
          React.createElement(
            'div',
            { className: 'kw-card__head' },
            React.createElement('span', { className: 'kw-card__title' }, '补发文案'),
            React.createElement('span', { className: 'kw-card__meta' }, '按触发原因分别配置'),
          ),
          textField('continueText', '出错后', config.continueText, (next) => patch('continueText', next)),
          textField('continueTextInterrupted', '中断后', config.continueTextInterrupted, (next) =>
            patch('continueTextInterrupted', next),
          ),
          textField('restartText', 'dsh 重启后', config.restartText, (next) => patch('restartText', next)),
          textField('continueTextSilent', '空回合', config.continueTextSilent, (next) =>
            patch('continueTextSilent', next),
          ),
          textField('continueTextMaxTokens', '输出截断', config.continueTextMaxTokens, (next) =>
            patch('continueTextMaxTokens', next),
          ),
          textField('closureText', '未结案提醒', config.closureText, (next) => patch('closureText', next)),
        ),
        React.createElement(
          'div',
          { className: 'kw-actions' },
          React.createElement(
            'button',
            { type: 'button', className: 'kw-btn kw-btn--primary', disabled: saving, onClick: () => void save() },
            '保存',
          ),
          React.createElement('button', { type: 'button', className: 'kw-btn', disabled: saving, onClick: reset }, '恢复默认'),
          React.createElement(
            'span',
            { className: failed ? 'kw-status kw-status--error' : 'kw-status', role: failed ? 'alert' : 'status' },
            status,
          ),
        ),
      )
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
            () => React.createElement(KeepWorkingPanel),
          ))
      },
      __test: { KeepWorkingPanel },
    }
  },
})
