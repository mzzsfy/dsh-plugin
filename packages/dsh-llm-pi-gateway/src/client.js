// dsh-llm-pi-gateway Client 半区:向 nav-icons 声明插件图标,在「设置 → 模型」的
// provider 编辑卡操作行(取消/保存)注入「指纹检测」按钮,点击后经本插件 web 路由发起
// 模型识别,用宿主 slot 承载浮层展示挑战提示词、实时输出与评分结果。宿主官方操作行没有扩展点,按钮走
// DOM 注入(MutationObserver 补插),浮层仍走官方 keyed slot,不消费宿主内部状态。
// 非 web 环境(window/__ModuleLoader__ 缺失)整段跳过。

if (typeof window !== 'undefined' && window.__ModuleLoader__) {
  window.__ModuleLoader__.load({
    id: '@mzzsfy/dsh-llm-pi-gateway',
    factory(require) {
      const React = require('react')
      const tools = require('@mzzsfy/dsh-common-tools/client')
      const SLOT_KEY = 'llm-pi-ai'
      const IDENTIFY_PATH = '/api/dsh-llm-pi-gateway/fingerprint/identify'
      const REFRESH_PATH = '/api/dsh-llm-pi-gateway/fingerprint/refresh'
      const SNAPSHOT_PATH = '/api/dsh-llm-pi-gateway/fingerprint'
      const HISTORY_PATH = '/api/dsh-llm-pi-gateway/fingerprint/history'
      const MONITOR_PATH = `${SNAPSHOT_PATH}/monitor`
      const DEFAULT_MINUTES = 1
      const MAX_MINUTES = 24 * 60
      const MONITOR_TIMEOUT_MS = 15 * 1000
      const BUS_GRACE_MS = 3 * 1000
      const STOP_LIMIT = 200
      // 参考库评分要求三条挑战,前端先摆出三个空框,等后端挑战事件填提示词
      const CHALLENGE_COUNT = 3
      // 模型搜索:按模型 id 子串匹配,大小写不敏感,去首尾空白;空查询返回原列表
      const normalizeModelQuery = (query) => String(query ?? '').trim().toLowerCase()
      const filterModels = (models, query) => {
        const needle = normalizeModelQuery(query)
        return needle.length === 0 ? models : models.filter((entry) => String(entry.id).toLowerCase().includes(needle))
      }
      // 列表行键 `<provider>/<model>` 拆回识别目标:模型名可含 `/`(如 deepseek/deepseek-r1),
      // 只按第一个斜杠切 provider,其余整体是模型名
      const parseModelKey = (key) => {
        const slash = key.indexOf('/')
        return slash === -1
          ? { provider: key, model: '' }
          : { provider: key.slice(0, slash), model: key.slice(slash + 1) }
      }
      // 注入按钮的标记属性,用于幂等判重与卸载清理
      const BUTTON_ATTR = 'data-dsh-llm-pi-gateway-fingerprint'
      const ACTION_BUTTON_LABELS = ['取消', '保存']

      // 键 = 市场短名(发现页收录显示形态);nav-icons 未就绪时入队,由其启动时排空
      const NAV_ICON = { 'dsh-llm-pi-gateway': 'globe' }
      if (window.__navicIcons !== undefined) window.__navicIcons.register(NAV_ICON)
      else if (Array.isArray(window.__navicIconQueue)) window.__navicIconQueue.push(NAV_ICON)
      else window.__navicIconQueue = [NAV_ICON]

      // 沿用官方控件形制:次按钮 36 高、radius-md、0.5px 描边;颜色只引用宿主语义别名
      const BORDER = 'var(--dsw-alias-border-l3)'
      const TEXT = 'var(--dsw-alias-label-primary)'
      const TEXT_SUB = 'var(--dsw-alias-label-secondary)'
      const HOVER = 'var(--dsw-alias-interactive-bg-hover)'
      const CARD_BG = 'var(--dsw-alias-bg-layer-1)'
      const MODAL_BG = 'var(--dsw-alias-bg-layer-2)'
      const RADIUS_SM = 'var(--dsw-radius-sm)'
      const RADIUS_MD = 'var(--dsw-radius-md)'
      const RADIUS_LG = 'var(--dsw-radius-lg)'
      const MONO_FONT = 'var(--ds-font-family-code)'
      const WARN = 'var(--dsw-alias-state-error-primary)'
      const OK = 'var(--dsw-alias-state-success-primary)'
      const CARD_BORDER = 'var(--dsw-alias-border-l2)'
      const MODULE_BG = 'var(--dsw-alias-bg-module-platform)'

      const UI = {
        btn: { boxSizing: 'border-box', height: 36, padding: '0 14px', borderRadius: RADIUS_MD, border: `0.5px solid ${BORDER}`, background: 'transparent', color: TEXT, font: 'inherit', fontSize: 14, lineHeight: '22px', cursor: 'pointer' },
        btnSmall: { boxSizing: 'border-box', height: 28, padding: '0 10px', borderRadius: RADIUS_SM, border: `0.5px solid ${BORDER}`, background: 'transparent', color: TEXT, font: 'inherit', fontSize: 12, lineHeight: '18px', cursor: 'pointer' },
        modal: { position: 'fixed', inset: 0, zIndex: 1200, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'color-mix(in srgb, var(--dsw-alias-bg-base) 55%, transparent)' },
        overlay: {
          position: 'absolute', inset: 0, zIndex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center',
          background: 'color-mix(in srgb, var(--dsw-alias-bg-base) 72%, transparent)', color: TEXT, fontSize: 14,
        },
        card: { boxSizing: 'border-box', width: 'min(1000px,96vw)', maxHeight: '88dvh', overflow: 'auto', background: CARD_BG, color: TEXT, borderRadius: RADIUS_LG, padding: 16, boxShadow: 'var(--dsw-shadow-lv3)', border: `0.5px solid ${BORDER}` },
        head: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 12 },
        title: { fontSize: 16, fontWeight: 600, margin: 0 },
        sub: { fontSize: 12, lineHeight: '18px', color: TEXT_SUB, margin: '0 0 12px' },
        table: { width: '100%', borderCollapse: 'collapse', fontSize: 13, lineHeight: '20px' },
        th: { textAlign: 'left', padding: '8px', color: TEXT_SUB, fontWeight: 400, borderBottom: `0.5px solid ${BORDER}`, verticalAlign: 'top' },
        cell: { textAlign: 'left', padding: '8px', borderBottom: `0.5px solid ${BORDER}`, verticalAlign: 'top' },
        mono: { fontFamily: MONO_FONT },
        warn: { color: WARN },
        resultCard: { marginTop: 16, padding: 12, background: MODULE_BG, border: `0.5px solid ${CARD_BORDER}`, borderRadius: RADIUS_MD },
        resultHead: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 },
        resultTitle: { fontFamily: MONO_FONT, fontSize: 13, lineHeight: '20px', fontWeight: 500, overflowWrap: 'anywhere' },
        badge: (color) => ({ flex: 'none', fontSize: 11, lineHeight: '16px', padding: '2px 6px', borderRadius: 999, color, background: `color-mix(in srgb, ${color} 12%, transparent)` }),
        kv: { margin: 0, display: 'flex', flexDirection: 'column', gap: 4 },
        kvRow: { display: 'grid', gridTemplateColumns: '96px minmax(0, 1fr)', gap: 8, alignItems: 'baseline' },
        kvKey: { fontSize: 12, lineHeight: '18px', color: TEXT_SUB, margin: 0 },
        kvValue: { margin: 0, display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: 6, minWidth: 0 },
        code: { fontFamily: MONO_FONT, fontSize: 12, lineHeight: '18px', wordBreak: 'break-all' },
        notice: { margin: '8px 0 0', fontSize: 12, lineHeight: '18px', color: TEXT_SUB },
        rankRow: { display: 'grid', gridTemplateColumns: '24px minmax(0, 1fr) auto', gap: 8, alignItems: 'baseline', padding: '4px 0' },
        rankIndex: { fontSize: 12, lineHeight: '18px', color: TEXT_SUB, fontVariantNumeric: 'tabular-nums' },
        rankName: { fontFamily: MONO_FONT, fontSize: 13, lineHeight: '20px' },
        rankMeta: { fontSize: 11, lineHeight: '16px', color: TEXT_SUB },
        verdict: { fontSize: 14, lineHeight: '22px', fontWeight: 500, margin: '0 0 8px' },
        challengeRow: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 240px), 1fr))', gap: 8 },
        challengeBox: {
          border: `0.5px solid ${CARD_BORDER}`, borderRadius: RADIUS_SM,
          marginBottom: 8, overflow: 'hidden', background: MODAL_BG, minWidth: 0,
        },
        challengeHead: {
          display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px',
          background: MODULE_BG, fontSize: 12, lineHeight: '18px', color: TEXT_SUB,
          borderBottom: `0.5px solid ${CARD_BORDER}`, cursor: 'pointer',
        },
        challengeTiming: {
          padding: '4px 10px', fontSize: 11, lineHeight: '16px', color: TEXT_SUB,
          borderBottom: `0.5px solid ${CARD_BORDER}`,
        },
        challengePrompt: {
          margin: 0, padding: '6px 10px', fontSize: 11, lineHeight: '16px', color: TEXT_SUB,
          whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 96, overflow: 'auto',
          borderBottom: `0.5px solid ${CARD_BORDER}`,
        },
        challengeOutput: {
          margin: 0, padding: '6px 10px', fontFamily: MONO_FONT, fontSize: 12, lineHeight: '18px',
          whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 160, overflow: 'auto',
        },
        modelChip: { display: 'inline-flex', alignItems: 'center', gap: 4, marginRight: 8, fontSize: 12 },
        controls: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
        toolbar: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginBottom: 12 },
        group: { border: `0.5px solid ${CARD_BORDER}`, borderRadius: RADIUS_MD, marginBottom: 8, overflow: 'hidden' },
        groupHead: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', width: '100%', gap: 8, border: 0, background: MODAL_BG, color: TEXT, font: 'inherit', fontSize: 13, padding: '8px 12px', cursor: 'pointer', textAlign: 'left', overflowWrap: 'anywhere' },
        detail: { fontSize: 12, lineHeight: '18px', color: TEXT_SUB, overflowWrap: 'anywhere' },
        selectControl: {
          height: 28, padding: '0 6px', borderRadius: RADIUS_SM, border: `0.5px solid ${BORDER}`,
          background: 'transparent', color: TEXT, font: 'inherit', fontSize: 12, lineHeight: '18px', cursor: 'pointer',
        },
        search: {
          flex: '1 1 220px', minWidth: 0, height: 28, boxSizing: 'border-box', padding: '0 8px',
          borderRadius: RADIUS_SM, border: `0.5px solid ${BORDER}`, background: MODAL_BG,
          color: TEXT, font: 'inherit', fontSize: 12, lineHeight: '18px', outline: 'none',
        },
      }

      async function requestJson(url, options) {
        const response = await fetch(url, options)
        const text = await response.text()
        let body
        try {
          body = text.length === 0 ? {} : JSON.parse(text)
        } catch {
          body = { error: text.slice(0, 200) }
        }
        if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`)
        return body
      }

      // SSE 读取:按空行分块,解析 event/data 两行;done 即终态,取消读取器不再悬挂等 EOF
      async function readSse(stream, onEvent) {
        const reader = stream.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        for (;;) {
          const { value, done: ended } = await reader.read()
          if (ended) break
          buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n')
          let boundary = buffer.indexOf('\n\n')
          while (boundary !== -1) {
            const block = buffer.slice(0, boundary)
            buffer = buffer.slice(boundary + 2)
            let event = 'message'
            let data = ''
            for (const line of block.split('\n')) {
              if (line.startsWith('event:')) event = line.slice(6).trim()
              else if (line.startsWith('data:')) data += line.slice(5).trimStart()
            }
            if (data.length > 0) {
              onEvent(event, JSON.parse(data))
              if (event === 'done') {
                await reader.cancel().catch(() => {})
                return
              }
            }
            boundary = buffer.indexOf('\n\n')
          }
        }
      }

      // 上次识别结果摘要:每个模型一行,失败也列出来
      const summaryOf = (run) => {
        const result = run?.result
        const ranked = result?.decision === 'scored' || result?.decision === 'partial'
        const probability = result?.decision === 'scored' ? result.probability ?? null : null
        const pct = probability === null || probability === undefined
          ? ''
          : ` (${Math.round(probability * 100)}%)`
        const name = result?.predictionName || result?.prediction
        const failed = !ranked || !name || Boolean(result.error || run.error)
        return {
          key: run.key,
          failed,
          verdict: failed
            ? ((run?.error ?? result?.error) ? `失败：${run?.error ?? result?.error}` : DECISION_LABELS[result?.decision] ?? '失败')
            : `${name}${pct}`,
          at: run?.finishedAt ?? run?.startedAt ?? null,
          ...(!failed && result.prediction && {
            match: { id: result.prediction, name, probability }, ttftMs: result.ttftMs ?? null, speed: result.speed ?? null,
          }),
        }
      }

      // 终态落卡:解锁该行、反显上次识别,并返回待有序写入的摘要
      function finalizeRun(state, run, result, last) {
        const finished = { ...run, result, finishedAt: result.finishedAt ?? Date.now() }
        const summary = summaryOf(finished)
        if (summary.failed && last?.match) {
          summary.match = last.match
          summary.matchedAt = last.matchedAt ?? last.at
          summary.ttftMs = last.ttftMs ?? null
          summary.speed = last.speed ?? null
        }
        return {
          state: {
            ...state,
            running: state.running.filter(key => key !== run.key),
            runs: state.runs.map(item => item === run ? finished : item),
            history: { ...state.history, [run.key]: summary },
          },
          summary,
        }
      }

      // 流式事件只来自这几种;start/done 等协议事件不落卡
      const SLOT_EVENTS = new Set(['challenge', 'request', 'retry', 'delta', 'reasoning', 'sample'])

      // 流式事件落到挑战框:run 由 runId 解析,按 index 找挑战框
      function applySlotEvent(state, run, event, payload) {
        const slots = run.slots.map((slot) => {
          if (slot.index !== payload.index) return slot
          if (event === 'challenge') return { ...slot, prompt: payload.prompt, expected: payload.expected }
          if (event === 'retry') return { ...slot, effortRetry: { from: payload.from, to: payload.to } }
          if (event === 'request') {
            return {
              ...slot,
              request: {
                maxTokens: payload.maxTokens,
                temperature: payload.temperature,
                reasoningEffort: payload.reasoningEffort,
                messages: payload.messages,
              },
            }
          }
          if (event === 'delta') return { ...slot, text: slot.text + payload.text }
          if (event === 'reasoning') return { ...slot, thought: (slot.thought ?? '') + payload.text }
          return {
            ...slot,
            done: true,
            numbers: payload.numbers,
            stopReason: payload.stopReason,
            elapsedMs: payload.elapsedMs,
            ttftMs: payload.ttftMs ?? null,
            speed: payload.speed ?? null,
            reasoningChars: payload.reasoningChars,
            reason: payload.reason,
            truncated: payload.truncated === true,
          }
        })
        return {
          ...state,
          runs: state.runs.map((item) => (item === run ? { ...item, slots } : item)),
        }
      }

      // 悬停态没有可注入的样式表,用受控事件改内联底色
      function Button({ style, children, hoverBackground = HOVER, ...rest }) {
        const h = React.createElement
        const [hover, setHover] = React.useState(false)
        return h('button', {
          type: 'button',
          ...rest,
          style: { ...style, background: hover && !rest.disabled ? hoverBackground : style.background },
          onMouseEnter: () => setHover(true),
          onMouseLeave: () => setHover(false),
        }, children)
      }

      // 模型结束原因的中文标签(协议枚举不直接上界面)
      const STOP_REASON_LABELS = {
        stop: '正常结束',
        'max-tokens': '输出被截断',
        length: '输出被截断',
        aborted: '已中断',
        abort: '已中断',
        timeout: '超时停止',
        error: '出错',
        toolCalls: '工具调用',
      }
      const stopReasonLabel = (reason) => STOP_REASON_LABELS[reason] ?? reason ?? ''
      const formatElapsed = (ms) => (ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`)
      // 服务端已给出每样本首字与吞吐,汇总卡直接取服务端平均值;缺失按未知显示
      const formatFirstToken = (ms) => (typeof ms === 'number' && Number.isFinite(ms) ? formatElapsed(ms) : '—')
      const formatThroughput = (speed) => (Number.isFinite(speed) ? `${Number(speed.toFixed(2))} tok/s` : '—')

      // 识别结论的中文标签(decision 是参考库评分口径)
      const DECISION_LABELS = {
        scored: '三条样本已评分',
        partial: '部分样本排名',
        unscorable: '无法评分',
        not_model: '不像语言模型回答',
      }

      // 思考等级:off 在插件层发 reasoning_effort=none(真正关闭思考),low 供不支持 none 的模型使用
      const REASONING_EFFORT_OPTIONS = [
        { value: 'off', label: '关闭' },
        { value: 'low', label: '低' },
      ]

      // 单个挑战框:提示词与实时输出,可展开收起;输出框跟随滚动
      function ChallengeBox({ slot, hasResult }) {
        const h = React.createElement
        const [open, setOpen] = React.useState(!hasResult)
        const [promptOpen, setPromptOpen] = React.useState(false)
        const outputRef = React.useRef(null)
        // 判断结果出现后折叠一次(仍可手动展开)
        React.useEffect(() => {
          if (hasResult) setOpen(false)
        }, [hasResult])
        React.useEffect(() => {
          const node = outputRef.current
          if (node !== null) node.scrollTop = node.scrollHeight
        }, [slot?.text, slot?.thought])
        if (slot === undefined) return null
          const count = `${slot.numbers ?? 0} 个数字`
          const output = slot.done
            ? (slot.numbers ?? 0) > 0
              ? (slot.truncated ? `${count}(残缺)` : count)
              : (slot.reason || '没有产出')
            : hasResult ? '未完成' : '生成中…'
        const meta = slot.done
          ? `${stopReasonLabel(slot.stopReason)}${slot.elapsedMs !== undefined ? ` · ${formatElapsed(slot.elapsedMs)}` : ''}`
          : ''
        const timing = slot.done
          ? `首字 ${formatFirstToken(slot.ttftMs)} · 吞吐 ${formatThroughput(slot.speed)}`
          : ''
        return h('div', { style: UI.challengeBox },
          h('div', { style: UI.challengeHead, onClick: () => setOpen(!open) },
            h('span', null, open ? '▾' : '▸'),
            h('span', null, `挑战 #${slot.index + 1}`),
            h('span', null, `目标 ${slot.expected ?? '?'} 个数字`),
            h('span', { style: { marginLeft: 'auto', textAlign: 'right' } },
              h('span', null, output),
              meta.length > 0 ? h('span', { style: { marginLeft: 8 } }, meta) : null)),
          timing.length > 0 ? h('div', { style: UI.challengeTiming }, timing) : null,
          open && slot.prompt
            ? h('div', null,
              h('div', { style: UI.challengeHead, onClick: () => setPromptOpen(!promptOpen) },
                h('span', null, promptOpen ? '▾' : '▸'),
                h('span', null, '提示词与请求')),
              promptOpen
                ? h('p', { style: UI.challengePrompt }, slot.prompt)
                : null,
              promptOpen && slot.request
                ? h('div', { style: UI.challengePrompt },
                  h('div', null, `请求：max_tokens=${slot.request.maxTokens} · temperature=${slot.request.temperature} · reasoning_effort=${slot.request.reasoningEffort ?? '（未指定）'}`),
                  slot.effortRetry
                    ? h('div', null, `思考等级不支持 ${slot.effortRetry.from}，已自动改试 ${slot.effortRetry.to}`)
                    : null,
                  (slot.request.messages ?? []).map((message, index) => h('div', { key: index },
                    `${message.role}: ${message.text}`)))
                : null)
            : null,
          open && slot.thought !== undefined && slot.thought.length > 0
            ? h('div', null,
              h('p', { style: UI.challengePrompt }, '思考'),
              h('pre', { ref: outputRef, style: UI.challengeOutput }, slot.thought))
            : null,
          open && slot.text.length > 0
            ? h('pre', { ref: outputRef, style: UI.challengeOutput }, slot.text)
            : null)
      }

      // 识别结果卡:参考库内最像的三名与判定依据
      function IdentifyRun({ run }) {
        const h = React.createElement
        if (run === undefined || run === null || run.key === undefined) return null
        const result = run.result
        const samples = result?.samples ?? []
        const valid = samples.filter((sample) => (sample.numbers ?? 0) > 0).length
        const noConfidence = result?.decision === 'partial'
        const failure = run.error ?? result?.error
        return h('section', { style: { ...UI.resultCard, marginTop: 12 }, 'aria-label': '模型识别结果' },
          h('div', { style: UI.resultHead },
            h('span', { style: UI.resultTitle }, run.key),
            result?.decision
              ? h('span', { style: UI.badge(result.decision === 'scored' ? OK : WARN) },
                DECISION_LABELS[result.decision] ?? result.decision)
              : null),
          failure
            ? h('p', { style: { ...UI.notice, margin: '0 0 8px', color: WARN, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } },
              `失败原因：${failure}`)
            : null,
          result && !failure
            ? h('p', { style: UI.verdict },
              result.predictionName ? `最像：${result.predictionName}` : '参考库没有给出排名')
            : null,
          noConfidence
            ? h('p', { style: UI.notice }, '有效样本不足 3 条，只能给出排名，不给置信概率')
            : null,
          (result?.top ?? []).map((item, index) => h('div', { key: item.model, style: UI.rankRow },
            h('span', { style: UI.rankIndex }, `#${index + 1}`),
            h('span', { style: UI.rankName }, item.displayName ?? item.model),
            h('span', { style: UI.rankMeta },
              (item.probability === null || item.probability === undefined
                ? `${item.familyName} · 得分 ${Number(item.score ?? 0).toFixed(2)}`
                : `${item.familyName} · ${Math.round(item.probability * 100)}%`)))),
          result && (!failure || samples.length > 0)
            ? h('p', { style: UI.notice },
              `首字延迟 ${formatFirstToken(result.ttftMs)} · 平均吞吐 ${formatThroughput(result.speed)}`)
            : null,
          h('div', { style: UI.challengeRow },
            (run.slots ?? []).map((slot) => h(ChallengeBox, {
              key: `${run.runId}-${slot.index}`,
              slot,
              hasResult: result !== undefined && result !== null,
            }))),
          samples.length > 0
            ? h('p', { style: UI.notice },
              `样本：${valid}/${samples.length} 条有效`
              + samples.map((sample, index) => `｜#${index + 1} ${sample.numbers ?? 0} 个数字`
                + (sample.truncated ? '(残缺)' : sample.stopReason ? `(${stopReasonLabel(sample.stopReason)})` : '')).join(' '))
            : null,
          result?.evidence?.reason ? h('p', { style: UI.notice }, result.evidence.reason) : null,
          result?.builtAt
            ? h('p', { style: UI.notice },
              `参考库构建于 ${result.builtAt}；排名是参考库内的封闭集合排序，不是模型身份证明。`)
            : null)
      }

      const narrowModels = () => window.innerWidth < 720
      function watchModelWidth(listener) {
        window.addEventListener?.('resize', listener)
        return () => window.removeEventListener?.('resize', listener)
      }
      const rowKey = entry => `${entry.provider}/${entry.id}`
      const currentFirst = providerId => (a, b) => Number(b.provider === providerId) - Number(a.provider === providerId)

      function ProviderGroup({ provider, providerId, count, selection, children }) {
        const h = React.createElement
        const current = provider === providerId
        const [open, setOpen] = React.useState(current || providerId === undefined)
        return h('section', { style: UI.group, 'aria-label': provider },
          h('div', { style: { display: 'flex', alignItems: 'center', background: MODAL_BG } },
            h(Button, { style: { ...UI.groupHead, minWidth: 0 }, 'aria-expanded': open, onClick: () => setOpen(!open) },
              h('span', { 'aria-hidden': true }, open ? '▾' : '▸'), h('strong', null, provider),
              current && h('span', { style: UI.detail }, '当前供应商'),
              h('span', { style: { ...UI.detail, marginLeft: 'auto' } }, count)),
            selection),
          open && children)
      }

      function EffortSelect({ value, onChange }) {
        const h = React.createElement
        return h('label', { style: { ...UI.controls, ...UI.detail } }, '思考等级',
          h('select', { style: UI.selectControl, value, 'aria-label': '思考等级', onChange: e => onChange?.(e.target.value) },
            REASONING_EFFORT_OPTIONS.map(option => h('option', { key: option.value, value: option.value }, option.label))))
      }

      function FingerprintBody(props) {
        const h = React.createElement
        const { state, providerId } = props
        const [view, setView] = React.useState(props.initialView ?? '模型检测')
        const monitor = useMonitors()
        const byRoute = React.useMemo(() => new Map(monitor?.monitors?.map(item => [routeKey(item), item])), [monitor?.monitors])
        const narrow = React.useSyncExternalStore(watchModelWidth, narrowModels)
        const providers = React.useMemo(() => (state.providers ?? []).filter(entry => entry.models?.length)
          .sort(currentFirst(providerId)).map(({ provider, models }) => ({
            provider, models: models.map(model => ({ ...model, provider })),
          })), [state.providers, providerId])
        const shared = { ...props, monitor, byRoute, narrow, providers, showModels: () => setView('模型检测') }
        const views = { '模型检测': ModelView, '同模型对比': CompareView, '巡检管理': ManageView, '变更日志': LogView }
        return h('div', null,
          h('nav', { 'aria-label': '指纹检测视图', style: { ...UI.toolbar, background: MODULE_BG, padding: 4, borderRadius: RADIUS_SM } },
            Object.keys(views).map(name => h(Button, {
              key: name, 'aria-pressed': view === name, onClick: () => setView(name),
              style: { ...UI.btnSmall, flex: narrow ? '1 1 40%' : undefined, height: 32, border: 0, fontSize: 13,
                fontWeight: view === name ? 600 : 400, color: view === name ? TEXT : TEXT_SUB,
                background: view === name ? CARD_BG : 'transparent' },
            }, name))),
          state.error && h('p', { style: UI.sub, role: 'alert' }, state.error),
          monitor && h(MonitorFeedback, { state: monitor }),
          view === '模型检测' && monitor?.monitors?.some(item => item.enabled)
            && (monitor.notificationFailed || window.Notification?.permission === 'denied') && h(NotificationPermission, { state: monitor }),
          !monitor && (view === '巡检管理' || view === '变更日志')
            ? h('p', { style: UI.sub }, '巡检服务未连接。') : h(views[view], shared),
          (view === '模型检测' || view === '同模型对比') && state.runs?.length > 0 && h('details', {
            style: { marginTop: 12, overflowWrap: 'anywhere' },
          }, h('summary', { style: { ...UI.detail, cursor: 'pointer' } },
            `查看识别详情（${state.runs.length}） · 候选排名、响应速度与原始回答`),
          state.runs.map(run => h(IdentifyRun, { key: run.runId, run }))))
      }

      function latestMatch(manual, monitor) {
        const at = manual?.matchedAt ?? manual?.at
        if (monitor?.match && (!manual?.match || (monitor.matchedAt ?? 0) > (at ?? 0))) {
          return { ...monitor, source: '巡检', at: monitor.matchedAt }
        }
        if (manual?.match) return { ...manual, at, source: '手动识别' }
        return manual && { ...manual, source: '手动识别', match: null }
      }

      function CompareView({ providers, state, byRoute, onIdentify, onReasoningEffortChange }) {
        const h = React.createElement
        const [selection, setSelection] = React.useState('')
        const groups = React.useMemo(() => {
          const grouped = new Map()
          for (const { models } of providers) {
            for (const entry of models) {
              if (!grouped.has(entry.id)) grouped.set(entry.id, new Set())
              grouped.get(entry.id).add(entry.provider)
            }
          }
          return [...grouped].filter(([, sites]) => sites.size > 1)
        }, [providers])
        if (state.loading) return h('p', { style: UI.sub }, '正在读取模型目录…')
        if (!groups.length) return h('p', { style: UI.sub }, '没有跨供应商的同名模型。模型 ID 完全相同时才可对比。')
        const [model, sites] = groups.find(([id]) => id === selection) ?? groups[0]
        const keys = [...sites].map(provider => routeKey({ provider, model }))
        const busy = key => state.running?.includes(key)
        const measure = list => onIdentify(new Set(list), state.reasoningEffort)
        const metric = (name, value) => h('div', { style: { ...UI.controls, justifyContent: 'space-between' } },
          h('span', { style: UI.detail }, name), h('span', { style: { fontVariantNumeric: 'tabular-nums' } }, value))
        return h('div', null,
          h('div', { style: UI.toolbar },
            h('select', { value: model, onChange: e => setSelection(e.target.value), 'aria-label': '对比模型',
              style: { ...UI.selectControl, minWidth: 0, maxWidth: '100%', flex: '1 1 180px' } },
            groups.map(([id, providers]) => h('option', { key: id, value: id }, `${id} · ${providers.size} 站`))),
            h(EffortSelect, { value: state.reasoningEffort, onChange: onReasoningEffortChange }),
            h(Button, { style: UI.btnSmall, disabled: keys.some(busy), onClick: () => measure(keys) },
              `复测全部 ${sites.size} 站 · ${sites.size * CHALLENGE_COUNT} 条挑战`)),
          h('p', { style: UI.sub }, '各站显示最近有效匹配，部分排名没有置信度。复测按请求计费；上游拒绝关闭思考时会重试。'),
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%, 212px),1fr))', gap: 12 } },
            [...sites].map((provider, index) => {
              const key = keys[index]
              const result = latestMatch(state.history?.[key], byRoute.get(key))
              const probability = result?.match?.probability
              return h('article', { key, 'aria-label': key, style: { ...UI.resultCard, display: 'grid', gap: 8, minWidth: 0, overflowWrap: 'anywhere' } },
                h('strong', null, provider),
                h('span', { style: UI.detail }, result ? `${result.source} · ${formatTime(result.at) || '时间未知'}` : '暂无结果'),
                h('div', { style: { fontSize: 16, fontWeight: 600 } }, result?.match?.name || result?.match?.id || result?.verdict || '—'),
                metric('置信度', probability == null ? '—' : `${Math.round(probability * 100)}%`),
                metric('首字延迟', formatFirstToken(result?.ttftMs)), metric('平均吞吐', formatThroughput(result?.speed)),
                state.history?.[key]?.failed && result?.match && h('span', { style: UI.detail }, '上次手动复测失败，保留有效结果'),
                h(Button, { style: UI.btnSmall, 'aria-label': `复测 ${key} · ${CHALLENGE_COUNT} 条挑战`, disabled: busy(key), onClick: () => measure([key]) },
                  busy(key) ? '复测中…' : `复测 · ${CHALLENGE_COUNT} 条挑战`))
            })))
      }

      const statusFilters = {
        all: ['全部状态', () => true], running: ['运行中', item => item.enabled],
        error: ['异常', item => item.enabled && item.error], changed: ['有变更', item => item.changes.length],
        stopped: ['已停用', item => !item.enabled],
      }
      function ManageView({ monitor, providers, providerId, state, showModels }) {
        const h = React.createElement
        const [status, setStatus] = React.useState('all')
        const [query, setQuery] = React.useState('')
        const [confirm, setConfirm] = React.useState(null)
        const catalog = new Set(providers.flatMap(group => group.models.map(rowKey)))
        const all = monitor.monitors ?? []
        const active = all.filter(item => item.enabled)
        const daily = active.reduce((sum, item) => sum + MAX_MINUTES / item.intervalMinutes, 0)
        const needle = normalizeModelQuery(query)
        const rows = all.filter(item => statusFilters[status][1](item) && routeKey(item).toLowerCase().includes(needle))
          .sort(currentFirst(providerId))
        const groups = new Map()
        for (const item of rows) {
          if (!groups.has(item.provider)) groups.set(item.provider, [])
          groups.get(item.provider).push(item)
        }
        const stop = rows.filter(item => item.enabled).map(({ provider, model }) => ({ provider, model }))
        const scope = JSON.stringify(stop)
        const disabled = Boolean(monitor.pending || monitor.error || !stop.length || stop.length > STOP_LIMIT)
        if (monitor.monitors && !all.length) return h('div', { style: UI.resultCard },
          h('strong', null, '还没有设置巡检'),
          h('p', { style: UI.notice }, '先识别一个模型。通过后，可在该模型旁设置定时检测。匹配结果变化时会通知你。'),
          h(Button, { style: { ...UI.btnSmall, marginTop: 12 }, onClick: showModels }, '去识别模型'))
        return h('div', null,
          monitor.monitors && h('div', { style: UI.toolbar },
            h('strong', null, `全站运行中 ${active.length}`),
            h('span', null, `异常 ${active.filter(item => item.error).length}`),
            h('span', null, `有变更 ${all.filter(item => item.changes.length).length}`),
            h('span', null, `已停用 ${all.length - active.length}`),
            h('span', { style: UI.detail }, `预计每天 ${Math.round(daily).toLocaleString('zh-CN')} 条计费请求`),
            active.length > 0 && h(Button, { style: UI.btnSmall,
              disabled: !monitor.floatHidden && Boolean(monitor.error || monitor.saveError || monitor.pending),
              onClick: () => monitorStore.hideFloat(!monitor.floatHidden) },
              monitor.floatHidden ? '显示悬浮窗' : '本页隐藏悬浮窗'),
            h(NotificationPermission, { state: monitor })),
          h('div', { style: UI.toolbar },
            h('input', { style: UI.search, type: 'search', value: query, placeholder: '搜索供应商或模型', 'aria-label': '搜索巡检路由',
              onChange: e => { setQuery(e.target.value); setConfirm(null) } }),
            h('select', { style: UI.selectControl, 'aria-label': '巡检状态', value: status,
              onChange: e => { setStatus(e.target.value); setConfirm(null) } },
            Object.entries(statusFilters).map(([value, [name]]) => h('option', { key: value, value }, name))),
            h(Button, { style: UI.btnSmall, disabled, onClick: () => setConfirm(scope) },
              monitor.pending === '批量停止' ? '停止中…' : `停止筛选结果（${stop.length}）`)),
          stop.length > STOP_LIMIT && h('p', { style: UI.sub }, `每次最多停止 ${STOP_LIMIT} 个，请缩小筛选范围。`),
          confirm === scope && h('div', { role: 'alertdialog', 'aria-label': '确认停止筛选结果', style: { ...UI.resultCard, margin: '0 0 12px' } },
            h('strong', null, `停止以下 ${stop.length} 个巡检？包含折叠组，保留变更日志。`),
            h('ul', { style: { ...UI.detail, maxHeight: '20dvh', overflow: 'auto', paddingLeft: 16 } },
              stop.map(item => h('li', { key: routeKey(item) }, routeKey(item)))),
            h('div', { style: UI.controls },
              h('button', { type: 'button', style: { ...UI.btnSmall, background: WARN, color: 'var(--dsw-alias-bg-base)' }, disabled,
                onClick: () => { setConfirm(null); void monitorStore.save({ stop }) } }, '确认停止'),
              h(Button, { style: UI.btnSmall, onClick: () => setConfirm(null) }, '取消'))),
          monitor.monitors && !rows.length && h('p', { style: UI.sub }, '没有符合筛选条件的巡检。'),
          [...groups].map(([provider, items]) => h(ProviderGroup, {
            key: provider, provider, providerId, count: `${items.length} 项 · 异常 ${items.filter(item => item.enabled && item.error).length}`,
          }, items.map(item => h('div', { key: routeKey(item), style: {
            ...UI.controls, alignItems: 'baseline', padding: '8px 12px', borderTop: `0.5px solid ${CARD_BORDER}`,
          } },
          h('div', { style: { flex: '1 1 200px', overflowWrap: 'anywhere' } },
            h('strong', { style: UI.code }, item.model),
            h('div', { style: UI.detail }, state.catalogReady && !state.loading && !catalog.has(routeKey(item)) && '当前目录未列出 · ',
              !item.enabled ? '已停用' : item.error ? '异常' : '运行中',
              item.changes.length > 0 && ` · 最近变更 ${formatTime(item.changes[0].at)}`)),
          h('div', { style: { flex: '2 1 320px', minWidth: 0 } }, item.enabled
            ? h(MonitorControls, { state: monitor, item, provider, model: item.model })
            : h(ChangeLog, { item })))))))
      }

      function ModelView({ state, monitor, byRoute, providers, narrow, providerId, onIdentify, onToggle, onToggleAll, onRefresh, onUpdateLibrary, onReasoningEffortChange }) {
        const h = React.createElement
        const selected = state.selected ?? new Set()
        const running = new Set(state.running ?? [])
        const [query, setQuery] = React.useState('')
        const models = providers.flatMap(entry => entry.models)
        const visible = providers.map(group => ({ ...group, models: filterModels(group.models, query) })).filter(group => group.models.length)
        const count = visible.reduce((sum, group) => sum + group.models.length, 0)
        const chosen = models.map(rowKey).filter(key => selected.has(key) && !running.has(key))
        const filtered = Boolean(normalizeModelQuery(query))
        const firstVisit = !Object.keys(state.history ?? {}).length && !monitor?.verified?.size && !monitor?.monitors?.length
        return h('div', null,
          firstVisit && !state.loading && h('div', { style: { ...UI.resultCard, margin: '0 0 12px' } },
            h('strong', { style: { fontSize: 14 } }, '先识别一次，看看模型最像谁'),
            h('p', { style: UI.notice }, '点模型旁的「识别」，或勾选多个模型一起识别。结果仅供参考。通过后可按需开启巡检，匹配变化时收到提醒。')),
          h('div', { style: UI.toolbar },
            h('input', {
              type: 'search', style: UI.search, value: query, placeholder: '搜索模型名称',
              'aria-label': '搜索模型', onChange: e => setQuery(e.target.value),
            }),
            h('span', { style: UI.detail }, !filtered ? `共 ${models.length} 个模型` : `${count}/${models.length} 个模型`),
            selected.size > 0 && h(Button, { style: UI.btnSmall, onClick: () => onToggleAll([...selected], false) }, '清空选择'),
            h(Button, { style: { ...UI.btnSmall, ...(chosen.length ? { background: TEXT, color: CARD_BG } : { opacity: 0.55, cursor: 'not-allowed' }) },
              hoverBackground: `color-mix(in srgb, ${TEXT} 85%, ${CARD_BG})`,
              disabled: !chosen.length, onClick: () => onIdentify(new Set(chosen), state.reasoningEffort) },
              `识别所选（${chosen.length}）`)),
          h('p', { style: UI.sub },
            chosen.length > 0 && h('strong', { style: { color: TEXT } }, `共 ${chosen.length * CHALLENGE_COUNT} 条挑战，含折叠和筛选外已选项。`),
            `每个模型发送 ${CHALLENGE_COUNT} 个测试问题，按请求计费，必要时会重试。`),
          state.loading ? h('p', { style: UI.sub }, '正在读取模型目录…')
            : !models.length ? h('p', { style: UI.sub }, '未发现可检测的官方模型路由。')
            : !count ? h('p', { style: UI.sub }, `没有匹配「${query.trim()}」的模型。`)
              : visible.map(({ provider, models }) => {
                const keys = models.map(rowKey).filter(key => !running.has(key))
                const picked = keys.filter(key => selected.has(key)).length
                const all = keys.length > 0 && picked === keys.length
                return h(ProviderGroup, {
                  key: provider, provider, providerId,
                  count: picked ? `已选 ${picked}/${keys.length}` : `${models.length} 个模型`,
                  selection: h(ModelSelection, {
                    checked: all, mixed: picked > 0 && !all, disabled: !keys.length,
                    'aria-label': `全选 ${provider} ${filtered ? '匹配的模型' : '全部模型'}`,
                    onChange: () => onToggleAll?.(keys, !all),
                  }, filtered ? '全选匹配项' : '全选'),
                }, h(ModelTable, { visible: models, monitor, byRoute, narrow, selected, running, state, onToggle, onIdentify }))
              }),
          h('details', null,
            h('summary', { style: { ...UI.detail, cursor: 'pointer', padding: '6px 0' } }, '高级设置'),
            h('div', { style: UI.controls },
              h(EffortSelect, { value: state.reasoningEffort, onChange: onReasoningEffortChange }),
              h(Button, { style: UI.btnSmall, onClick: onRefresh, disabled: state.busy }, '刷新路由'),
              h('span', { style: UI.detail }, `参考库：${state.builtAt ?? '未知'}`),
              h(Button, { style: UI.btnSmall, onClick: onUpdateLibrary, disabled: state.busy }, '更新参考库')),
            state.notice && h('p', { style: UI.notice }, state.notice)))
      }

      function ModelSelection({ checked, mixed = false, disabled, children, ...props }) {
        const h = React.createElement
        const [focus, setFocus] = React.useState(false)
        const active = checked || mixed
        const accent = 'var(--dsw-alias-brand-primary)'
        return h('label', { style: {
          position: 'relative', display: 'inline-flex', flexShrink: 0, alignItems: 'center', justifyContent: 'center',
          minWidth: 28, minHeight: 28, gap: 6, marginRight: children ? 12 : 0, verticalAlign: 'middle',
          fontSize: 13, whiteSpace: 'nowrap', color: TEXT, opacity: disabled ? 0.5 : 1,
        } },
          h('input', {
            ...props, type: 'checkbox', checked, disabled, onFocus: () => setFocus(true), onBlur: () => setFocus(false),
            ref: node => { if (node) node.indeterminate = mixed },
            style: { position: 'absolute', inset: 0, opacity: 0, width: '100%', height: '100%', margin: 0, cursor: disabled ? 'not-allowed' : 'pointer' },
          }),
          h('span', { 'aria-hidden': true, style: {
            width: 16, height: 16, boxSizing: 'border-box', borderRadius: 4, display: 'grid', placeItems: 'center',
            border: `1px solid ${active ? accent : TEXT_SUB}`, background: active ? accent : CARD_BG,
            color: 'var(--dsw-alias-bg-base)', outline: focus ? `2px solid ${accent}` : undefined, outlineOffset: 2,
          } }, active && h('svg', { width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none' },
            h('path', { d: mixed ? 'M3 7h8' : 'M3 7l3 3 5-6', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' }))),
          children)
      }

      function ModelTable({ visible, monitor, byRoute, narrow, selected, running, state, onToggle, onIdentify }) {
        const h = React.createElement
        const withMonitor = monitor && visible.some(row => monitor.verified?.has(rowKey(row)) || byRoute.has(rowKey(row)))
        const runs = new Map(state.runs?.map(run => [run.key, run]))
        const rowStyle = narrow ? {
          display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr) auto', alignItems: 'center',
          gap: 8, padding: '8px 0', borderBottom: `1px solid ${CARD_BORDER}`,
        } : undefined
        const cell = narrow ? { minWidth: 0, textAlign: 'left' } : { ...UI.cell, verticalAlign: 'middle' }
        const full = narrow ? { ...cell, gridColumn: '1 / -1', overflowWrap: 'anywhere' } : cell
        return h('div', { style: { overflowX: 'auto', padding: narrow ? '0 12px' : 0 } },
          h('table', { style: { ...UI.table, display: narrow ? 'block' : 'table' } },
              !narrow && h('thead', null, h('tr', null,
                h('th', { style: { ...UI.th, width: 28, whiteSpace: 'nowrap' } }, '选择'),
                h('th', { style: UI.th }, '模型'),
                h('th', { style: UI.th }, '识别结果'),
                withMonitor && h('th', { style: UI.th }, '后台巡检'),
                h('th', { style: UI.th }, '操作'))),
              h('tbody', { style: narrow ? { display: 'block' } : undefined }, visible.map(entry => {
                const key = rowKey(entry)
                const summary = state.history?.[key]
                const busy = running.has(key)
                const verified = monitor?.verified?.has(key) && !busy
                const item = byRoute.get(key)
                const label = busy ? '识别中…' : summary ? '重新识别' : '识别'
                return h('tr', { key, style: rowStyle },
                h('td', { style: cell },
                  h(ModelSelection, {
                    'aria-label': `选择 ${key}`, checked: selected.has(key), disabled: busy,
                    onChange: () => onToggle?.(key),
                  })),
                h('td', { style: cell },
                  h('span', { style: { ...UI.mono, overflowWrap: 'anywhere' } }, entry.id)),
                (!narrow || summary || busy || verified) && h('td', { style: { ...full, overflowWrap: 'anywhere' } },
                  h(ModelOutcome, { summary, busy, verified, run: runs.get(key), known: Boolean(monitor?.monitors) })),
                withMonitor && (!narrow || verified || item) && h('td', { style: narrow ? full : { ...cell, width: '31%' } },
                  narrow && item?.enabled && h('span', { style: UI.detail }, '后台巡检'),
                  (verified || item) ? h(MonitorControls, {
                    key: item?.enabled ? 'active' : verified ? 'ready' : 'locked', state: monitor, item,
                    provider: entry.provider, model: entry.id, verified, reasoningEffort: state.reasoningEffort,
                  }) : h('span', { style: UI.detail }, '—')),
                h('td', { style: narrow ? { ...cell, gridArea: '1 / 3' } : cell },
                  h(Button, {
                    style: { ...UI.btnSmall, whiteSpace: 'nowrap', color: 'var(--dsw-alias-state-business-primary)' },
                    'aria-label': `${label} ${key}`, disabled: busy,
                    onClick: () => onIdentify(new Set([key]), state.reasoningEffort),
                  }, label)))
              }))))
      }

      function ModelOutcome({ summary, run, busy, verified, known }) {
        const h = React.createElement
        if (busy) return h('span', { role: 'status', style: UI.detail }, `已完成 ${run?.slots.filter(slot => slot.done).length ?? 0}/${CHALLENGE_COUNT} 项测试`)
        if (!summary) return h('span', { style: UI.detail }, verified ? '已通过验证' : '未识别')
        const partial = run?.result?.decision === 'partial'
        const reason = run?.result?.evidence?.reason
        return h('div', null,
          summary.failed ? h('details', { style: { ...UI.detail, color: verified ? TEXT_SUB : WARN } },
            h('summary', { style: { cursor: 'pointer' } }, verified ? '历史失败记录' : '识别未通过 · 查看原因'),
            summary.verdict, reason && `：${reason}`)
            : h('span', null, `上次识别最像 ${summary.verdict}`),
          h('div', { style: UI.detail },
            verified && h('span', { style: { color: OK } }, '已通过验证 · '),
            !summary.failed && known && !verified && (partial ? '样本不足，需重新识别 · ' : '未通过验证，需重新识别 · '),
            formatTime(summary.at)))
      }

      // 时间戳以本地时间显示
      const formatTime = (at) => {
        if (at === null || at === undefined) return ''
        const date = new Date(at)
        const pad = (value) => String(value).padStart(2, '0')
        return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
      }

      const routeKey = ({ provider, model }) => `${provider}/${model}`
      async function readMonitors(lifetime, command) {
        const options = command ? {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(command),
        } : {}
        const request = new AbortController()
        const abort = () => request.abort(lifetime.reason)
        lifetime.addEventListener('abort', abort, { once: true })
        const timer = setTimeout(() => request.abort(new Error('请求超时')), MONITOR_TIMEOUT_MS)
        const { signal } = request
        try {
          const cancelled = new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
          const result = await Promise.race([requestJson(MONITOR_PATH, { ...options, signal }), cancelled])
          if (!Array.isArray(result?.monitors)) throw new Error('未收到巡检状态')
          return { monitors: result.monitors, verified: new Set(result.verified ?? []) }
        } finally {
          clearTimeout(timer)
          lifetime.removeEventListener('abort', abort)
        }
      }

      function notifyChange(event) {
        const { title, body, at } = event
        if (typeof title !== 'string' || typeof body !== 'string') return
        try { tools.toast.show(`${title}：${body}`, { kind: 'warn', appearance: 'panel' }) }
        catch { console.warn('指纹变更页内提示失败') }
        if (window.Notification?.permission !== 'granted') return
        try { new window.Notification(title, { body, tag: `fingerprint:${routeKey(event)}:${at}` }) }
        catch { return false }
        return true
      }

      function confirmsIntent(monitors, command) {
        const enabled = new Set(monitors.filter(item => item.enabled).map(routeKey))
        return command.enabled ? enabled.has(routeKey(command))
          : (command.stop ?? [command]).every(item => !enabled.has(routeKey(item)))
      }

      // 弹窗与全局悬浮窗共用宿主快照；只有活动实例接收推送，末实例退出或换代后丢弃迟到响应。
      const MONITOR_DISPOSE = 'llm-pi-gateway:monitor-dispose'
      function createMonitorStore() {
        const listeners = new Set()
        const owners = new Set()
        let state = null, worker = null
        function publish(next) {
          if (next?.floatHidden && !next.error && !next.monitors?.some(item => item.enabled)) next.floatHidden = false
          state = next
          for (const listener of listeners) listener()
        }
        function start() {
          window[MONITOR_DISPOSE]?.()
          const controller = new AbortController()
          const { signal } = controller
          let revision = 0, invalidated = false, intent = null
          const snapshot = tools.createSnapshotRefresh(async () => {
            clearTimeout(initial)
            if (state.pending) { invalidated = true; return }
            const current = revision
            try {
              const { monitors, verified } = await readMonitors(signal)
              if (signal.aborted || current !== revision) return
              if (intent && confirmsIntent(monitors, intent)) intent = null
              publish({ ...state, monitors, verified, error: null, saveError: intent ? state.saveError : null })
            } catch (error) {
              if (!signal.aborted && current === revision) publish({ ...state, error: error.message })
            }
          })
          // 总线迟迟未就绪也要恢复计费提示，首连到达后仍按失效协议对账。
          const initial = setTimeout(snapshot.refresh, BUS_GRACE_MS)
          // 只在本机用户点击时申请；不等待权限结果就提交巡检命令。
          async function requestPermission() {
            if (window.Notification?.permission !== 'default' || state.asking) return
            publish({ ...state, asking: true })
            try {
              await window.Notification.requestPermission()
              if (!signal.aborted) publish({ ...state, asking: false, permissionFailed: false })
            } catch {
              if (!signal.aborted) publish({ ...state, asking: false, permissionFailed: true })
            }
          }
          // 写入返回全表，串行应用；写前已发出的读取不能覆盖新状态。
          async function save(command) {
            if (state.pending) return
            if (command.enabled) void requestPermission()
            const submitted = ++revision
            intent = null
            const action = command.stop ? '批量停止' : routeKey(command)
            publish({ ...state, pending: action, saveError: null })
            try {
              const result = await readMonitors(signal, command)
              if (!signal.aborted) publish({ ...state, monitors: result.monitors,
                verified: submitted === revision ? result.verified : state.verified, pending: null, error: null })
            } catch (error) {
              if (signal.aborted) return
              intent = command
              publish({ ...state, pending: null, saveError: `${action} 未确认：${error.message}` })
              invalidated = true
            }
            if (invalidated) { invalidated = false; void snapshot.refresh() }
          }
          const dispose = () => {
            clearTimeout(initial)
            snapshot.dispose()
            controller.abort()
            for (const owner of owners) owner.unsubscribe()
            owners.clear()
            worker = null
            publish(null)
            if (window[MONITOR_DISPOSE] === dispose) delete window[MONITOR_DISPOSE]
          }
          function verification(key, passed) {
            revision++
            const verified = new Set(state.verified)
            if (passed) verified.add(key)
            else verified.delete(key)
            publish({ ...state, verified })
            if (state.pending) invalidated = true
            else void snapshot.refresh()
          }
          worker = { refresh: snapshot.refresh, save, verification, requestPermission, dispose }
          window[MONITOR_DISPOSE] = dispose
          publish({ monitors: null, error: null })
        }
        function connect(bus) {
          if (!worker) start()
          const owner = {}
          owners.add(owner)
          const active = () => owners.values().next().value === owner
          const refresh = () => { if (active()) void worker.refresh() }
          owner.unsubscribe = bus.subscribe(event => {
            if (event?.type === 'refresh') refresh()
            if (active() && event?.type === 'change') {
              const delivered = notifyChange(event)
              if (delivered !== undefined) publish({ ...state, notificationFailed: !delivered })
            }
          }, { onReset: refresh })
          return () => {
            if (!owners.delete(owner)) return
            owner.unsubscribe()
            if (!owners.size) worker.dispose()
          }
        }
        return {
          connect,
          hideFloat: hidden => { if (state) publish({ ...state, floatHidden: hidden }) },
          setDialogOpen: open => { if (state) publish({ ...state, dialogOpen: open }) },
          refresh: () => worker?.refresh(),
          save: command => worker?.save(command),
          verification: (key, passed) => worker?.verification(key, passed),
          requestPermission: () => worker?.requestPermission(),
          read: () => state,
          subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
        }
      }
      const monitorStore = createMonitorStore()
      const useMonitors = () => React.useSyncExternalStore(monitorStore.subscribe, monitorStore.read)

      function NotificationPermission({ state }) {
        const h = React.createElement
        const permission = window.Notification?.permission
        if (permission === 'granted' && state.notificationFailed) return h('span', { role: 'alert', style: UI.detail },
          '本机通知发送失败，请检查系统通知设置和浏览器支持')
        if (permission === 'default') return h(Button, {
          style: UI.btnSmall, onClick: monitorStore.requestPermission, disabled: state.asking,
        }, state.asking ? '等待授权…' : state.permissionFailed ? '授权失败，重试' : '允许本机通知')
        return h('span', { style: UI.detail }, permission === 'granted' ? '本机通知已允许'
          : permission === 'denied' ? '本机通知被阻止，可在浏览器网站设置中允许' : '当前页面不支持本机通知')
      }

      function MonitorFeedback({ state }) {
        const h = React.createElement
        if (state.error) return h('span', { role: 'alert', style: UI.detail },
          `巡检状态未知：${state.error} `, h(Button, { style: UI.btnSmall, onClick: monitorStore.refresh }, '重试'))
        if (state.saveError) return h('span', { role: 'alert', style: UI.detail }, state.saveError)
        if (!state.monitors) return h(Button, { style: UI.btnSmall, onClick: monitorStore.refresh }, '加载巡检状态')
        return null
      }

      const matchLabel = (match, includeId = false) => (match.name || match.id)
        + (includeId && match.name && match.id !== match.name ? ` [${match.id}]` : '')
        + (match.probability == null ? '' : ` (${Math.round(match.probability * 100)}%)`)

      function downloadChanges(rows) {
        const link = document.createElement('a')
        link.href = URL.createObjectURL(new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' }))
        link.download = `fingerprint-changes-${Date.now()}.json`
        try { link.click() } finally { setTimeout(() => URL.revokeObjectURL(link.href), 0) }
      }

      function LogView({ monitor }) {
        const h = React.createElement
        const [query, setQuery] = React.useState('')
        const [limit, setLimit] = React.useState(50)
        const needle = normalizeModelQuery(query)
        const rows = React.useMemo(() => (monitor.monitors ?? []).flatMap(({ provider, model, changes }) =>
          changes.map(({ at, from, to }) => ({ provider, model, at, from, to })))
          .filter(item => !needle || [routeKey(item), item.from.name, item.from.id, item.to.name, item.to.id]
            .some(value => value.toLowerCase().includes(needle)))
          .sort((a, b) => b.at - a.at), [monitor.monitors, needle])
        if (!monitor.monitors) return null
        return h('div', null,
          h('div', { style: UI.toolbar },
            h('input', { type: 'search', style: UI.search, value: query, 'aria-label': '搜索日志', placeholder: '搜索供应商、模型或候选',
              onChange: e => { setLimit(50); setQuery(e.target.value) } }),
            h('span', { style: UI.detail }, `${rows.length} 条变更 · 含已停用和已移除路由`),
            h(Button, { style: UI.btnSmall, disabled: !rows.length, onClick: () => downloadChanges(rows) }, '导出筛选结果 JSON')),
          !rows.length ? h('p', { style: UI.sub }, needle ? '暂无符合条件的变更。' : '暂无变更，首次匹配只建立基线。')
            : h('ol', { style: { ...UI.detail, margin: 0, padding: 0, listStyle: 'none' } },
              rows.slice(0, limit).map(item => h(ChangeItem, { key: `${routeKey(item)}:${item.at}`, item }))),
          rows.length > limit && h(Button, { style: UI.btnSmall, onClick: () => setLimit(limit + 50) }, '查看更多'))
      }

      function ChangeItem({ item }) {
        const h = React.createElement
        const { at, from, to, provider } = item
        const time = new Date(at)
        return h('li', { style: { ...UI.controls, padding: '8px 0', borderBottom: `0.5px solid ${CARD_BORDER}` } },
          h('time', { dateTime: time.toISOString(), style: { fontVariantNumeric: 'tabular-nums' } }, `${time.getFullYear()}-${formatTime(at)}`),
          provider && h('strong', { style: { flex: '1 1 160px' } }, routeKey(item)),
          h('span', { style: { color: TEXT, flex: '2 1 260px' } }, `${matchLabel(from, true)} → ${matchLabel(to, true)}`))
      }

      function ChangeLog({ item }) {
        const h = React.createElement
        const [open, setOpen] = React.useState(false)
        return h('div', null,
          h(Button, {
            style: { ...UI.btnSmall, border: 0, padding: '0 4px', color: TEXT_SUB },
            'aria-label': `${open ? '收起' : '查看'}变更日志 ${routeKey(item)}`,
            'aria-expanded': open, onClick: () => setOpen(!open),
          }, `${open ? '收起' : ''}变更日志（${item.changes.length}）`),
          open && (item.changes.length === 0 ? '暂无变更' : h('ol', {
            'aria-label': `${routeKey(item)} 变更日志`,
            style: { margin: 0, padding: '0 8px', listStyle: 'none', maxHeight: '28dvh', overflow: 'auto', background: MODAL_BG, borderRadius: RADIUS_SM },
          }, item.changes.map(change => h(ChangeItem, { key: change.at, item: change })))))
      }

      function MonitorControls({ state, item, provider, model, reasoningEffort, verified }) {
        const h = React.createElement
        const [draft, setDraft] = React.useState(null)
        const minutes = draft ?? item?.intervalMinutes ?? DEFAULT_MINUTES
        const intervalMinutes = Number(minutes)
        const valid = Number.isInteger(intervalMinutes) && intervalMinutes >= DEFAULT_MINUTES && intervalMinutes <= MAX_MINUTES
        const running = item?.enabled
        const key = routeKey({ provider, model })
        const errorId = React.useId()
        const saving = state.pending === key
        const locked = !state.monitors || Boolean(state.pending) || Boolean(state.error)
        return h('div', { style: UI.detail },
          running ? h('div', { style: UI.controls },
            h('span', { style: { color: OK } }, `巡检中 · 每 ${item.intervalMinutes} 分钟`),
            h(Button, { style: UI.btnSmall, disabled: Boolean(state.pending), 'aria-label': `停止巡检 ${key}`,
              onClick: () => void monitorStore.save({ provider, model, enabled: false }) }, saving ? '保存中…' : '停止巡检'))
            : verified && (draft === null ? h(Button, {
              style: UI.btnSmall, disabled: locked, 'aria-label': `设置巡检 ${key}`,
              onClick: () => setDraft(String(minutes)),
            }, '设置巡检') : h('div', { role: 'group', 'aria-label': `设置巡检 ${key}`, style: { display: 'grid', gap: 8 } },
              h('label', { style: { ...UI.controls, gap: 4 } }, '每', h('input', {
                type: 'number', min: DEFAULT_MINUTES, max: MAX_MINUTES, step: 1, value: minutes,
                'aria-label': `${key} 巡检间隔（分钟）`, 'aria-invalid': !valid, 'aria-describedby': !valid ? errorId : undefined,
                style: { ...UI.selectControl, width: 68 }, disabled: saving, onChange: e => setDraft(e.target.value),
              }), '分钟检测一次'),
              valid ? h('strong', { style: { color: TEXT } }, `预计每天 ${Math.round(MAX_MINUTES / intervalMinutes).toLocaleString('zh-CN')} 条请求`)
                : h('div', { id: errorId, role: 'alert' }, `请输入 ${DEFAULT_MINUTES}–${MAX_MINUTES} 的整数`),
              h('span', null, '开启后立即检测。关闭页面仍持续计费，匹配变化时通知。'),
              h('div', { style: UI.controls },
                h(Button, { style: UI.btnSmall, disabled: locked || !valid, 'aria-label': `确认开启巡检 ${key}`,
                  onClick: () => void monitorStore.save({ provider, model, enabled: true, intervalMinutes, reasoningEffort }) },
                saving ? '保存中…' : '确认开启'),
                h(Button, { style: UI.btnSmall, disabled: saving, onClick: () => setDraft(null) }, '取消')))),
          running && h('div', null, `样本 ${item.count}/${CHALLENGE_COUNT} · ${item.lastAt ? formatTime(item.lastAt) : '等待首轮'}`,
            item.match && ` · 上次匹配 ${matchLabel(item.match)}`),
          running && item.error && h('div', { role: 'alert' }, `本轮失败：${item.error}`),
          item?.changes.length > 0 && h(ChangeLog, { item }))
      }

      const DOCK_KEY = 'llm-pi-gateway:monitor-dock'
      const DOCK_HEIGHT = 36, DOCK_GAP = 8, DRAG_THRESHOLD = 6, KEY_STEP = 10
      const clampPercent = value => Math.max(0, Math.min(100, value))

      function readDock() {
        try {
          const saved = JSON.parse(window.sessionStorage.getItem(DOCK_KEY))
          if (Number.isFinite(saved?.y)) return { left: saved.left === true, y: clampPercent(saved.y) }
        } catch { /* 浏览器可能禁用存储 */ }
        return { left: false, y: 30 }
      }

      // 只在松手后记住停靠边和相对高度；拖动中的点击不能穿透到入口或任务。
      function useMonitorDock(rail, toggle) {
        const [dock, setDock] = React.useState(readDock)
        const drag = React.useRef(null)
        const suppress = React.useRef(false)
        function place(next) {
          setDock(next)
          try { window.sessionStorage.setItem(DOCK_KEY, JSON.stringify(next)) } catch { /* 仍可在当前页面操作 */ }
        }
        function move(event, finish) {
          const start = drag.current
          if (!start || start.id !== event.pointerId) return
          const dx = event.clientX - start.x, dy = event.clientY - start.y
          if (Math.hypot(dx, dy) >= DRAG_THRESHOLD) suppress.current = true
          if (finish) drag.current = null
          if (!suppress.current) return
          const y = clampPercent(start.origin.y + dy / start.height * 100)
          if (finish) place({ left: event.clientX < window.innerWidth / 2, y })
          else setDock({ left: start.origin.left, y, dx: Math.max(start.min, Math.min(start.max, dx)) })
        }
        function cancel(event) {
          if (drag.current?.id !== event.pointerId) return
          setDock(drag.current.origin)
          drag.current = null
        }
        return { ...dock, events: {
          onPointerDown(event) {
            if (event.button !== 0 || event.isPrimary === false || drag.current) return
            suppress.current = false
            const box = event.currentTarget.getBoundingClientRect()
            drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, origin: dock,
              height: rail.current.getBoundingClientRect().height || window.innerHeight,
              min: DOCK_GAP - box.left, max: window.innerWidth - DOCK_GAP - box.right }
            event.currentTarget.setPointerCapture?.(event.pointerId)
          },
          onPointerMove: event => move(event, false), onPointerUp: event => move(event, true),
          onPointerCancel: cancel, onLostPointerCapture: cancel,
          onClick(event) { if (!suppress.current || event.detail === 0) toggle() },
          onKeyDown(event) {
            if (event.altKey || event.metaKey || event.ctrlKey || drag.current) return
            const { left, y } = dock
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') place({ left: event.key === 'ArrowLeft', y })
            else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') place({ left, y: clampPercent(y + (event.key === 'ArrowUp' ? -KEY_STEP : KEY_STEP)) })
            else return
            event.preventDefault()
            event.stopPropagation()
          },
        } }
      }

      function MonitorFloat() {
        const state = useMonitors()
        const [manage, setManage] = React.useState(null)
        const returning = React.useRef(false)
        if (manage) return React.createElement(FingerprintModal, {
          provider: { provider: manage }, initialView: '巡检管理',
          onClose: () => { returning.current = !state?.floatHidden && state?.monitors?.some(item => item.enabled); setManage(null) },
        })
        const active = state?.monitors?.filter(item => item.enabled) ?? []
        if (state?.dialogOpen || state?.floatHidden || (!active.length && !state?.error)) return null
        return React.createElement(MonitorPanel, { state, active, returning, onManage: () => setManage(active[0].provider) })
      }

      function MonitorPanel({ state, active, returning, onManage }) {
        const h = React.createElement
        const [open, setOpen] = React.useState(false)
        const rail = React.useRef(null), trigger = React.useRef(null)
        const { left, y, dx, events } = useMonitorDock(rail, () => setOpen(value => !value))
        React.useEffect(() => {
          if (returning.current) { returning.current = false; trigger.current?.focus() }
        }, [returning])
        const side = left ? 'left' : 'right'
        const faults = active.filter(item => item.error).length
        const unknown = Boolean(state.error || state.saveError)
        const label = unknown ? '巡检状态未知' : faults ? `巡检 ${active.length} · ${faults} 异常` : `巡检 ${active.length}`
        const close = () => { setOpen(false); trigger.current?.focus() }
        React.useEffect(() => {
          if (!open) return
          const collapse = event => { if (!rail.current?.contains(event.target)) setOpen(false) }
          document.addEventListener('pointerdown', collapse, true)
          return () => document.removeEventListener('pointerdown', collapse, true)
        }, [open])
        const above = y > 50
        const available = above ? y : 100 - y
        const inset = DOCK_HEIGHT / 2 + DOCK_GAP
        const surface = { pointerEvents: 'auto', background: CARD_BG, color: TEXT, border: `1px solid ${CARD_BORDER}`,
          boxSizing: 'border-box', boxShadow: 'var(--dsw-shadow-lv3)', position: 'absolute', [side]: 0 }
        return h('aside', {
          'aria-label': '指纹巡检', ref: rail,
          onKeyDown: event => { if (open && event.key === 'Escape') { event.stopPropagation(); close() } },
          style: { position: 'fixed', pointerEvents: 'none', zIndex: 15, width: 0,
            [side]: `max(${DOCK_GAP}px, env(safe-area-inset-${side}))`,
            top: `calc(${inset}px + env(safe-area-inset-top))`, bottom: `calc(${inset}px + env(safe-area-inset-bottom))` },
        },
        h('button', {
          ...events, ref: trigger, type: 'button', 'aria-expanded': open,
          'aria-label': `${open ? '收起' : '展开'}指纹${label}，可拖动或用方向键移动`,
          style: { ...UI.btnSmall, ...surface, display: 'inline-flex', alignItems: 'center', gap: 6,
            top: `${y}%`, transform: `translate(${dx ?? 0}px, -50%)`, height: DOCK_HEIGHT, borderRadius: DOCK_HEIGHT / 2,
            touchAction: 'none', cursor: dx == null ? 'grab' : 'grabbing', userSelect: 'none', whiteSpace: 'nowrap', fontWeight: 500 },
        },
        h('span', { 'aria-hidden': true, style: { width: 7, height: 7, borderRadius: '50%', background: unknown || faults ? WARN : OK } }),
        label, h('span', { 'aria-hidden': true, style: { color: TEXT_SUB } }, open ? '收起' : above ? '▴' : '▾')),
        open && h('div', { style: { ...surface, visibility: dx == null ? 'visible' : 'hidden',
          [above ? 'bottom' : 'top']: `calc(${100 - available}% + ${inset}px)`,
          width: `min(336px, calc(100vw - ${2 * DOCK_GAP}px - env(safe-area-inset-left) - env(safe-area-inset-right)))`,
          maxHeight: `min(460px, calc(${available}% - ${DOCK_GAP}px))`, overflowY: 'auto', overscrollBehavior: 'contain',
          overflowWrap: 'anywhere', fontSize: 12, lineHeight: '18px', borderRadius: RADIUS_MD, padding: 12 } },
        h(MonitorOverview, { state, active, onManage, trigger })))
      }

      const MonitorOverview = React.memo(function MonitorOverview({ state, active, onManage, trigger }) {
        const h = React.createElement
        const [confirm, setConfirm] = React.useState(null)
        const finishConfirm = () => { setConfirm(null); trigger.current?.focus() }
        const latest = Math.max(0, ...active.map(item => item.lastAt ?? 0))
        const changed = Math.max(0, ...active.map(item => item.changes[0]?.at ?? 0))
        const hide = () => {
          monitorStore.hideFloat(true)
          tools.toast.show('已在本页隐藏。巡检仍在运行，可从「巡检管理」恢复显示。')
        }
        return h(React.Fragment, null,
          h('div', { style: { ...UI.controls, justifyContent: 'space-between' } },
            h('strong', { style: { fontSize: 14 } }, '指纹巡检'),
            active.length > 0 && h(Button, { style: UI.btnSmall, onClick: onManage }, '巡检管理')),
          h(MonitorFeedback, { state }),
          active.length > 0 && h('div', { style: { ...UI.detail, margin: '6px 0 10px' } },
            h('div', null, `最近检测 ${latest ? formatTime(latest) : '等待首轮'}`),
            h('div', null, `最近变更 ${changed ? formatTime(changed) : '暂无'}`)),
          active.map(item => {
            const key = routeKey(item)
            const stop = () => { finishConfirm(); void monitorStore.save({ provider: item.provider, model: item.model, enabled: false }) }
            return h('section', { key, style: { padding: '10px 0', borderTop: `1px solid ${CARD_BORDER}` } },
              h('strong', { style: UI.code }, key),
              h('div', { style: UI.detail }, `每 ${item.intervalMinutes} 分钟 · `,
                item.match ? `上次匹配 ${matchLabel(item.match)}` : `积累样本 ${item.count}/${CHALLENGE_COUNT}`),
              item.error && h('div', { role: 'alert' }, `本轮异常：${item.error}`),
              confirm === key ? h('div', { role: 'alertdialog', 'aria-label': `确认停止 ${key}` },
                h('p', { style: UI.notice }, `停止 ${key} 的巡检？已保存的变更日志会保留。`),
                h('div', { style: UI.controls },
                  h(Button, { style: UI.btnSmall, autoFocus: true, onClick: finishConfirm }, '取消'),
                  h('button', { type: 'button', disabled: Boolean(state.pending), style: { ...UI.btnSmall, background: WARN, color: 'var(--dsw-alias-bg-base)' }, onClick: stop }, '确认停止')))
                : h('div', { style: { ...UI.controls, justifyContent: 'space-between' } },
                  item.changes.length > 0 && h(ChangeLog, { item }),
                  h(Button, { style: { ...UI.btnSmall, marginLeft: 'auto', border: 0, color: TEXT_SUB },
                    disabled: Boolean(state.pending), 'aria-label': `停止巡检 ${key}`, onClick: () => setConfirm(key) },
                  state.pending === key ? '停止中…' : '停止巡检')))
          }),
          active.length > 0 && !state.error && !state.saveError && h('div', {
            style: { ...UI.controls, paddingTop: 8, borderTop: `1px solid ${CARD_BORDER}`, justifyContent: 'space-between' },
          }, h('span', { style: UI.detail }, '拖动入口可换位置'),
          h(Button, { style: { ...UI.btnSmall, color: TEXT_SUB }, onClick: hide, disabled: Boolean(state.pending) }, '本页隐藏')))
      })

      // 浮层单例:注入按钮在任何位置都能把它打开;每个 provider 卡挂载的 slot 只渲染
      // 自己 provider 命中的那一次,避免重复挂载多个弹窗
      const overlay = {
        target: null,
        listeners: new Set(),
        set(value) {
          overlay.target = value
          for (const listener of overlay.listeners) listener(value)
        },
      }

      function useOverlayTarget() {
        const [target, setTarget] = React.useState(overlay.target)
        React.useEffect(() => {
          overlay.listeners.add(setTarget)
          return () => { overlay.listeners.delete(setTarget) }
        }, [])
        return target
      }

      // 上次识别摘要由宿主存储域持久化(经 history 路由读写),不落浏览器本地存储
      const flattenHistory = all => Object.fromEntries(Object.values(all ?? {}).flatMap(group => Object.entries(group)))
      const matchTime = row => row?.match ? row.matchedAt ?? row.at ?? 0 : -1
      function newer(stored, local) {
        if (!stored || !local) return stored ?? local
        if (stored.at !== local.at) return stored.at > local.at ? stored : local
        return matchTime(stored) > matchTime(local) ? stored : local
      }
      function mergeHistory(stored, local) {
        const result = { ...stored }
        for (const [key, row] of Object.entries(local)) result[key] = newer(stored[key], row)
        return result
      }
      const writeHistory = summary => requestJson(HISTORY_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ summaries: [summary] }),
      })

      // 供应商只决定默认展开项；跨入口重开共享同一组识别，按完整路由互斥。
      let activeSession = null
      // runId 序号源:单调递增,保证同批各 run 与重测 run 的卡键唯一
      let runSeq = 0
      function sessionFor() {
        if (activeSession) return activeSession
        const listeners = new Set()
        const writes = new Map()
        let snapshot = { runs: [], running: [], history: {}, saveError: null }
        const release = () => {
          if (!listeners.size && !writes.size && !snapshot.running.length && activeSession === session) activeSession = null
        }
        const publish = next => {
          snapshot = next
          for (const listener of listeners) listener()
        }
        const session = {
          read: () => snapshot,
          subscribe(listener) {
            activeSession = session
            listeners.add(listener)
            return () => { listeners.delete(listener); release() }
          },
          publish,
          save(summary) {
            const key = summary.key
            // 回包只核对本次提交的行，避免别处较新的有效匹配被本页失败快照覆盖。
            const job = (writes.get(key) ?? Promise.resolve()).then(() => writeHistory(summary))
              .then(({ history }) => {
                if (snapshot.history[key] !== summary) return
                const saved = history?.[parseModelKey(key).provider]?.[key]
                if (newer(saved, summary) !== summary) publish({ ...snapshot, history: { ...snapshot.history, [key]: saved } })
              })
              .catch(error => {
                if (snapshot.history[key] === summary) publish({ ...snapshot, saveError: `历史保存失败：${error.message}` })
              }).finally(() => {
                if (writes.get(key) === job) writes.delete(key)
                release()
              })
            writes.set(key, job)
          },
        }
        return session
      }

      function FingerprintModal({ provider, onClose, initialView }) {
        const h = React.createElement
        React.useEffect(() => {
          monitorStore.setDialogOpen(true)
          return () => monitorStore.setDialogOpen(false)
        }, [])
        const session = React.useMemo(sessionFor, [])
        const live = React.useSyncExternalStore(session.subscribe, session.read)
        const [state, setState] = React.useState({
          busy: false, loading: true, providers: [], builtAt: null, updating: false, reasoningEffort: 'off',
          history: {},
          selected: new Set(), error: null, notice: null,
        })
        const load = React.useCallback(async () => {
          setState(prev => ({ ...prev, loading: true }))
          try {
            const body = await requestJson(SNAPSHOT_PATH, { signal: AbortSignal.timeout(MONITOR_TIMEOUT_MS) })
            setState((prev) => ({
              ...prev,
              loading: false, catalogReady: true,
              providers: body.providers ?? [],
              builtAt: body.builtAt ?? null,
              history: flattenHistory(body.history),
              error: null,
            }))
          } catch (error) {
            setState((prev) => ({ ...prev, loading: false, catalogReady: false, error: error instanceof Error ? error.message : String(error) }))
          }
        }, [])
        React.useEffect(() => { void load() }, [load])
        const identify = React.useCallback(async (keys, reasoningEffort) => {
          const prev = session.read()
          // 互斥:检查中的模型不再登记;一次点击同步登记全部有效 run
          const starting = [...keys]
            .filter(key => !prev.running.includes(key))
            .map(parseModelKey)
            .filter(target => target.provider.length > 0 && target.model.length > 0)
          if (starting.length === 0) return
          const stamp = Date.now()
          // 活动批次重测只替换该模型的卡;全部终态后下次点击清掉所有旧卡
          const replaceKeys = new Set(starting.map(target => `${target.provider}/${target.model}`))
          const keep = prev.running.length > 0
            ? prev.runs.filter(run => !replaceKeys.has(run.key))
            : []
          const fresh = starting.map((target) => ({
            key: `${target.provider}/${target.model}`,
            runId: `run-${stamp}-${runSeq += 1}`,
            startedAt: stamp,
            slots: Array.from({ length: CHALLENGE_COUNT }, (_, index) => ({ index, text: '', done: false })),
          }))
          session.publish({
            ...prev,
            saveError: null,
            running: [...prev.running, ...fresh.map(run => run.key)],
            runs: [...keep, ...fresh],
          })
          // 单条流只认自己的 runId:重测替换或批次清卡后,旧流事件命中不到即丢弃
          const accept = (runId, event, payload) => {
            const current = session.read()
            const run = current.runs.find(item => item.runId === runId)
            if (run === undefined) return
            // result 已到即该行终态:忽略所有迟到事件
            if (run.result !== undefined) return
            if (event === 'result' || event === 'done' || event === 'stream-end' || event === 'stream-error') {
              const result = event === 'result'
                ? payload
                : {
                  key: run.key,
                  error: event === 'stream-error'
                    ? payload?.error ?? '识别流已断开'
                    : '识别流提前结束',
                }
              const last = newer(state.history[run.key], current.history[run.key])
              const { state: next, summary } = finalizeRun(current, run, result, last)
              session.publish(next)
              monitorStore.verification(run.key, result.verified === true)
              session.save(summary)
              return
            }
            if (!SLOT_EVENTS.has(event)) return
            session.publish(applySlotEvent(current, run, event, payload))
          }
          // 每个模型单独一条 SSE POST:断流或 done 无结果只失败该行,不影响其他模型
          await Promise.all(fresh.map(async (run) => {
            const { provider, model } = parseModelKey(run.key)
            try {
              const response = await fetch(IDENTIFY_PATH, {
                method: 'POST',
                headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
                body: JSON.stringify({ provider, model, stream: true, reasoningEffort }),
              })
              if (!response.ok) {
                const text = await response.text().catch(() => '')
                let message = ''
                try { message = JSON.parse(text)?.error ?? '' } catch { message = '' }
                throw new Error(message || `HTTP ${response.status}`)
              }
              if (response.body === null) throw new Error(`HTTP ${response.status}`)
              await readSse(response.body, (event, payload) => accept(run.runId, event, payload))
              accept(run.runId, 'stream-end', {})
            } catch (error) {
              accept(run.runId, 'stream-error', { error: error?.message ?? String(error) })
            }
          }))
        }, [session, state.history])
        const updateLibrary = React.useCallback(async () => {
          setState((prev) => ({ ...prev, busy: true, updating: true, error: null }))
          try {
            const body = await requestJson(REFRESH_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
            setState((prev) => ({ ...prev, builtAt: body.builtAt ?? prev.builtAt, notice: `参考库已更新（构建于 ${body.builtAt ?? '未知'}）` }))
          } catch (error) {
            setState((prev) => ({ ...prev, error: error instanceof Error ? error.message : String(error) }))
          } finally {
            setState((prev) => ({ ...prev, busy: false, updating: false }))
          }
        }, [])
        const toggle = React.useCallback((key) => {
          setState((prev) => {
            const next = new Set(prev.selected)
            if (next.has(key)) next.delete(key)
            else next.add(key)
            return { ...prev, selected: next }
          })
        }, [])
        const toggleAll = React.useCallback((keys, checked) => {
          setState((prev) => {
            const next = new Set(prev.selected)
            for (const key of keys) {
              if (checked) next.add(key)
              else next.delete(key)
            }
            return { ...prev, selected: next }
          })
        }, [])
        const setReasoningEffort = React.useCallback((value) => {
          setState((prev) => ({ ...prev, reasoningEffort: value }))
        }, [])
        const busy = state.updating || live.running.length > 0
        return h('div', { style: { ...UI.modal, pointerEvents: 'auto' }, role: 'dialog', 'aria-modal': 'true', onClick: onClose, 'aria-busy': busy,
          onKeyDown: event => { if (event.key === 'Escape') { event.stopPropagation(); onClose() } } },
          h('div', { style: UI.card, onClick: (event) => event.stopPropagation() },
            h('div', { style: UI.head },
              h('h3', { style: UI.title }, initialView ? '模型指纹检测' : `模型指纹检测 · ${provider.displayName ?? provider.provider ?? ''}`),
              h(Button, { style: UI.btnSmall, onClick: onClose, autoFocus: Boolean(initialView) }, '关闭')),
            h(FingerprintBody, {
              initialView,
              state: {
                ...state, ...live, busy,
                error: state.error ?? live.saveError,
                history: mergeHistory(state.history, live.history),
              },
              providerId: provider.provider,
              onIdentify: identify,
              onToggle: toggle,
              onToggleAll: toggleAll,
              onRefresh: () => void load(),
              onUpdateLibrary: updateLibrary,
              onReasoningEffortChange: setReasoningEffort,
            })),
          state.updating ? h('div', { style: UI.overlay, role: 'status' }, '正在更新参考库…') : null)
      }

      // 浮层由其所在 provider 卡承载:slot 以 provider 为纬度分发,只有目标 provider
      // 的实例渲染弹窗
      function FingerprintSlot({ provider }) {
        const target = useOverlayTarget()
        const mine = target !== null && provider !== undefined && provider !== null
          && target.provider === provider.provider
        if (!mine) return null
        return React.createElement(FingerprintModal, { provider, onClose: () => overlay.set(null) })
      }

      // 官方操作行没有扩展点:找「取消」「保存」两个按钮的共同父元素,在取消前插入检测
      const textOf = (element) => (element.textContent ?? '').trim()

      function actionsContainer() {
        for (const button of document.querySelectorAll('button')) {
          if (!ACTION_BUTTON_LABELS.includes(textOf(button))) continue
          const container = button.parentElement
          if (container === null) continue
          const labels = [...container.children].filter((child) => child.tagName === 'BUTTON').map(textOf)
          if (ACTION_BUTTON_LABELS.every((label) => labels.includes(label))) return container
        }
        return null
      }

      // provider id:打开状态的编辑卡在 rowHead 里显示 editorRoute(displayName 与 provider
      // 不同时),否则显示名本身就是 provider id;删除按钮的 aria-label 也带括号内的 id
      function providerIdOf(card) {
        const route = card.querySelector('[class*="editorRoute"]')
        if (route !== null && textOf(route).length > 0) return textOf(route)
        const removable = [...card.querySelectorAll('button[aria-label]')]
          .map((button) => button.getAttribute('aria-label') ?? '')
          .find((label) => /\(([^()]+)\)$/.test(label))
        if (removable !== undefined) return /\(([^()]+)\)$/.exec(removable)[1]
        const name = card.querySelector('[class*="rowName"]')
        return name === null ? null : textOf(name)
      }

      function mountInjectedButton(container) {
        if (container.querySelector(`[${BUTTON_ATTR}]`) !== null) return
        const card = container.closest('li')
        const provider = card === null ? null : providerIdOf(card)
        if (provider === null) return
        const button = document.createElement('button')
        button.setAttribute(BUTTON_ATTR, '')
        button.type = 'button'
        // 镜像官方次按钮形制(见官方 ModelsSection.module.css 的 secondaryButton)
        const css = {
          boxSizing: 'border-box', height: '36px', padding: '0 14px', borderRadius: RADIUS_MD,
          border: `0.5px solid ${BORDER}`, background: 'transparent', color: TEXT,
          font: 'inherit', fontSize: '14px', lineHeight: '22px', cursor: 'pointer',
        }
        Object.assign(button.style, css)
        button.textContent = '指纹检测'
        button.addEventListener('mouseenter', () => { button.style.background = HOVER })
        button.addEventListener('mouseleave', () => { button.style.background = 'transparent' })
        button.addEventListener('click', () => {
          const card = container.closest('li')
          const id = card === null ? provider : providerIdOf(card) ?? provider
          overlay.set({ provider: id })
        })
        container.insertBefore(button, container.firstElementChild)
      }

      function scanActions() {
        const container = actionsContainer()
        if (container !== null) mountInjectedButton(container)
      }

      return {
        // 浏览器 cordis loader 装载经裸名 id 取本记录
        inject: ['slots'],
        __testing: { normalizeModelQuery, filterModels, parseModelKey, FingerprintBody, FingerprintModal, FingerprintSlot },
        apply(ctx) {
          const bus = tools.setupCommonTools(ctx)
          ctx.effect(() => monitorStore.connect(bus), '指纹巡检快照与通知')
          ctx.slots.inject('shell.overlay', () => ctx.slots.register(
            { name: 'shell.overlay', id: 'llm-pi-gateway-monitor' }, MonitorFloat,
          ))
          // 模型设置页模型卡注入点:key = settingsNs(llm-pi-ai),官方 dispatch 时按该键命中
          ctx.slots.inject('settings.models.provider-card', () =>
            ctx.slots.register(
              { name: 'settings.models.provider-card', key: SLOT_KEY },
              (props) => React.createElement(FingerprintSlot, props),
            ))
          ctx.effect(() => {
            const observer = new MutationObserver(() => scanActions())
            observer.observe(document.body, { childList: true, subtree: true })
            scanActions()
            return () => {
              observer.disconnect()
              for (const button of document.querySelectorAll(`[${BUTTON_ATTR}]`)) button.remove()
            }
          }, 'fingerprint action button')
        },
      }
    },
  })
}
