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
      const SLOT_KEY = 'llm-pi-ai'
      const IDENTIFY_PATH = '/api/dsh-llm-pi-gateway/fingerprint/identify'
      const REFRESH_PATH = '/api/dsh-llm-pi-gateway/fingerprint/refresh'
      const SNAPSHOT_PATH = '/api/dsh-llm-pi-gateway/fingerprint'
      const HISTORY_PATH = '/api/dsh-llm-pi-gateway/fingerprint/history'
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
        card: { width: 'min(900px,96vw)', maxHeight: '86vh', overflow: 'auto', background: CARD_BG, color: TEXT, borderRadius: RADIUS_LG, padding: 16, boxShadow: 'var(--dsw-shadow-lv3)', border: `0.5px solid ${BORDER}` },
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
        resultTitle: { fontFamily: MONO_FONT, fontSize: 13, lineHeight: '20px', fontWeight: 500 },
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
        challengeRow: { display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8 },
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
        select: { width: 14, height: 14, margin: 0, cursor: 'pointer' },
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
        const probability = result?.probability
        const pct = probability === null || probability === undefined
          ? ''
          : ` (${Math.round(probability * 100)}%)`
        const failed = result?.predictionName === undefined || result?.predictionName === null
        return {
          key: run.key,
          failed,
          verdict: failed
            ? ((run?.error ?? result?.error) ? `失败：${run?.error ?? result?.error}` : '失败')
            : `${result.predictionName}${pct}`,
          at: run?.finishedAt ?? run?.startedAt ?? null,
        }
      }

      // 终态落卡:解锁该行、反显上次识别,并返回待有序写入的摘要
      function finalizeRun(state, run, result) {
        const finished = { ...run, result, finishedAt: Date.now() }
        const summary = summaryOf(finished)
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
      function Button({ style, children, ...rest }) {
        const h = React.createElement
        const [hover, setHover] = React.useState(false)
        return h('button', {
          type: 'button',
          ...rest,
          style: { ...style, background: hover ? HOVER : style.background },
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
      const formatElapsed = (ms) => (ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`)
      // 服务端已给出每样本首字与吞吐,汇总卡直接取服务端平均值;缺失按未知显示
      const formatFirstToken = (ms) => (typeof ms === 'number' && Number.isFinite(ms) ? formatElapsed(ms) : '—')
      const formatThroughput = (speed) => (typeof speed === 'number' && Number.isFinite(speed) ? `${speed} tok/s` : '—')

      // 识别结论的中文标签(decision 是参考库评分口径)
      const DECISION_LABELS = {
        scored: '三条样本已评分',
        partial: '部分样本排名',
        unscorable: '无法评分',
        not_model: '不像语言模型回答',
      }

      // 思考等级:off 在插件层发 reasoning_effort=none(真正关闭思考),low 供不支持 none 的模型使用
      const REASONING_EFFORT_OPTIONS = [
        { value: 'off', label: 'off' },
        { value: 'low', label: 'low' },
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

      function FingerprintBody({ state, providerId, onIdentify, onToggle, onToggleAll, onRefresh, onUpdateLibrary, onReasoningEffortChange }) {
        const h = React.createElement
        const sub = (extra, children) => h('p', { style: { ...UI.sub, ...(extra ?? {}) } }, children)
        const providers = state.providers ?? []
        // 浮层挂在某个 provider 的编辑卡上,只列该 provider 的模型
        const models = providers
          .filter((entry) => providerId === undefined || entry.provider === providerId)
          .flatMap((entry) => (entry.models ?? []).map((model) => ({
            ...model,
            provider: entry.provider,
          })))
        const selected = state.selected ?? new Set()
        const runs = state.runs ?? []
        const running = new Set(state.running ?? [])
        const rowKey = (entry) => `${entry.provider}/${entry.id}`
        // 搜索按模型 id 子串过滤:几百个模型的渠道也能定位目标
        const [query, setQuery] = React.useState('')
        const needle = normalizeModelQuery(query)
        const visible = filterModels(models, query)
        // 可点击识别的模型数:排除正在识别的模型(可追加其他模型并行识别)
        const selectable = visible.filter((entry) => !running.has(rowKey(entry)))
        const selectableSelected = models.filter(entry => selected.has(rowKey(entry)) && !running.has(rowKey(entry)))
        const allChecked = selectable.length > 0 && selectable.every(entry => selected.has(rowKey(entry)))
        return h('div', null,
          state.error && h('p', { style: { ...UI.sub, ...UI.warn }, role: 'alert' }, state.error),
          sub(null, '「识别」对勾选的模型各发 3 条随机整数挑战（约 300 个整数/条），实时显示每条挑战的提示词与输出，'
            + '用参考库排序给出最像的模型；排名是证据，不是模型身份证明。'),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12, flexWrap: 'wrap' } },
            h(Button, { style: UI.btnSmall, onClick: onRefresh, disabled: state.busy }, '刷新路由'),
            h(Button, {
              style: UI.btnSmall,
              disabled: selectableSelected.length === 0,
              onClick: () => onIdentify(new Set(selectableSelected.map(rowKey)), state.reasoningEffort),
            }, `识别所选（${selectableSelected.length}）`),
            h('input', {
              type: 'search',
              style: UI.search,
              value: query,
              placeholder: '搜索模型名（如 deepseek、claude）',
              'aria-label': '搜索模型',
              onChange: (event) => setQuery(event.target.value),
            }),
            h('span', { style: { ...UI.sub, margin: 0 } },
              needle.length === 0 ? `共 ${models.length} 个模型` : `${visible.length}/${models.length} 个模型`),
            h('span', { style: { marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 8 } },
              h('span', { style: { ...UI.sub, margin: 0 } }, '思考等级'),
              h('select', {
                style: UI.selectControl,
                value: state.reasoningEffort,
                'aria-label': '思考等级',
                onChange: (event) => onReasoningEffortChange?.(event.target.value),
              },
              REASONING_EFFORT_OPTIONS.map((option) => h('option', { key: option.value, value: option.value }, option.label))),
              h('span', { style: { ...UI.sub, margin: 0 } }, `库版本:${state.builtAt ?? '未知'}`),
              h(Button, { style: UI.btnSmall, onClick: () => void onUpdateLibrary?.(), disabled: state.busy }, '更新'))),
          models.length === 0
            ? sub(null, '未发现可检测的官方模型路由。')
            : visible.length === 0
              ? sub(null, `没有匹配「${query.trim()}」的模型。`)
            : h('table', { style: UI.table },
              h('thead', null, h('tr', null,
                h('th', { style: UI.th },
                  h('input', {
                    type: 'checkbox',
                    style: UI.select,
                    checked: allChecked,
                    disabled: selectable.length === 0,
                    'aria-label': '全选',
                    onChange: () => onToggleAll?.(selectable.map(rowKey), !allChecked),
                  })),
                h('th', { style: UI.th }, '模型'),
                h('th', { style: UI.th }, '上次识别'),
                h('th', { style: UI.th }, '时间'),
                h('th', { style: UI.th }, '操作'))),
              h('tbody', null, visible.map((entry) => h('tr', { key: rowKey(entry) },
                h('td', { style: UI.cell },
                  h('input', {
                    type: 'checkbox',
                    style: UI.select,
                    checked: selected.has(rowKey(entry)),
                    disabled: running.has(rowKey(entry)),
                    onChange: () => onToggle?.(rowKey(entry)),
                  })),
                h('td', { style: UI.cell },
                  h('span', { style: UI.mono }, entry.id)),
                h('td', { style: UI.cell }, lastVerdictCell((state.history ?? {})[rowKey(entry)])),
                h('td', { style: UI.cell },
                  h('span', { style: { ...UI.notice, margin: 0 } },
                    formatTime((state.history ?? {})[rowKey(entry)]?.at))),
                h('td', { style: UI.cell },
                  h(Button, {
                    style: UI.btnSmall,
                    disabled: running.has(rowKey(entry)),
                    onClick: () => onIdentify(new Set([rowKey(entry)]), state.reasoningEffort),
                  }, running.has(rowKey(entry)) ? '识别中…' : '识别')))))),
          runs.map((run) => h(IdentifyRun, { key: run.runId, run })))
      }

      // 该模型上一次识别的结论:成功显示「最像模型 (概率)」,失败显示失败原因
      function lastVerdictCell(summary) {
        const h = React.createElement
        if (summary === undefined || summary === null) return null
        return h('div', { style: { ...UI.notice, margin: 0, color: summary.failed ? WARN : undefined } },
          summary.verdict)
      }

      // 时间戳以本地时间显示
      const formatTime = (at) => {
        if (at === null || at === undefined) return ''
        const date = new Date(at)
        const pad = (value) => String(value).padStart(2, '0')
        return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
      }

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
      const historyOfProvider = (all, provider) => (all ?? {})[provider] ?? {}
      const writeHistory = summary => requestJson(HISTORY_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ summaries: [summary] }),
      })

      // 请求与写入可跨弹窗存活，最后一个订阅和任务结束后释放挑战内容。
      const sessions = new Map()
      // runId 序号源:单调递增,保证同批各 run 与重测 run 的卡键唯一
      let runSeq = 0
      function sessionFor(providerId) {
        if (sessions.has(providerId)) return sessions.get(providerId)
        const listeners = new Set()
        const writes = new Map()
        let snapshot = { runs: [], running: [], history: {}, saveError: null }
        const release = () => {
          if (!listeners.size && !writes.size && !snapshot.running.length) sessions.delete(providerId)
        }
        const publish = next => {
          snapshot = next
          for (const listener of listeners) listener()
        }
        const session = {
          read: () => snapshot,
          subscribe(listener) {
            sessions.set(providerId, session)
            listeners.add(listener)
            return () => { listeners.delete(listener); release() }
          },
          publish,
          save(summary) {
            const key = summary.key
            // 同模型按完成顺序写入，忽略响应中的整表快照。
            const job = (writes.get(key) ?? Promise.resolve()).then(() => writeHistory(summary))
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

      function FingerprintModal({ provider, onClose }) {
        const h = React.createElement
        const session = React.useMemo(() => sessionFor(provider.provider), [provider.provider])
        const live = React.useSyncExternalStore(session.subscribe, session.read)
        const [state, setState] = React.useState({
          busy: false, providers: [], builtAt: null, updating: false, reasoningEffort: 'off',
          history: {},
          selected: new Set(), error: null, notice: null,
        })
        const load = React.useCallback(async () => {
          try {
            const body = await requestJson(SNAPSHOT_PATH)
            setState((prev) => ({
              ...prev,
              providers: body.providers ?? [],
              builtAt: body.builtAt ?? null,
              history: historyOfProvider(body.history, provider.provider),
              error: null,
            }))
          } catch (error) {
            setState((prev) => ({ ...prev, error: error instanceof Error ? error.message : String(error) }))
          }
        }, [provider.provider])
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
              const { state, summary } = finalizeRun(current, run, result)
              session.publish(state)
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
        }, [session])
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
        return h('div', { style: UI.modal, role: 'dialog', 'aria-modal': 'true', onClick: onClose, 'aria-busy': busy },
          h('div', { style: UI.card, onClick: (event) => event.stopPropagation() },
            h('div', { style: UI.head },
              h('h3', { style: UI.title }, `模型指纹检测 · ${provider.displayName ?? provider.provider ?? ''}`),
              h(Button, { style: UI.btnSmall, onClick: onClose }, '关闭')),
            h(FingerprintBody, {
              state: {
                ...state, ...live, busy,
                error: state.error ?? live.saveError,
                history: { ...state.history, ...live.history },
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
