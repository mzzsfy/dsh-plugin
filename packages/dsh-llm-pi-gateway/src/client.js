// 「设置 → 模型」的供应商卡片插槽承载指纹检测入口和弹窗，巡检悬浮窗独立于设置页。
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
      const NOTIFY_PATH = `${SNAPSHOT_PATH}/notify`
      const SECONDS_PER_MINUTE = 60
      const SECONDS_PER_DAY = 24 * 60 * SECONDS_PER_MINUTE
      const MIN_INTERVAL_SECONDS = 10
      const MAX_INTERVAL_SECONDS = SECONDS_PER_DAY
      const DEFAULT_INTERVAL_SECONDS = SECONDS_PER_MINUTE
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

      /* LOGIC-BEGIN */
      // IM 目标列表操作:与 src/notify.mjs 同形,parity 测试锁定不漂移。
      // botId/targetId 字符集均不含 '/',拼接键无歧义;与 dsh-im delivery-service 共用 ID 规格。
      const imTargetKey = (item) => item.botId + '/' + item.targetId
      function toggleImTargetList(list, botId, targetId, checked) {
        const wanted = { botId, targetId }
        const rest = list.filter((item) => imTargetKey(item) !== imTargetKey(wanted))
        return checked ? rest.concat([wanted]) : rest
      }
      function removeImTargetFromList(list, botId, targetId) {
        return list.filter((item) => imTargetKey(item) !== botId + '/' + targetId)
      }
      function unregisterImBotList(list, botId) {
        return list.filter((item) => item.botId !== botId)
      }
      function imBoundBotIds(list) {
        const botIds = []
        for (const item of list) {
          if (!botIds.includes(item.botId)) botIds.push(item.botId)
        }
        return botIds
      }
      /* LOGIC-END */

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
          width: '100%', border: 0, font: 'inherit', textAlign: 'left', flexWrap: 'wrap',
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
          color: TEXT, font: 'inherit', fontSize: 12, lineHeight: '18px',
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
      const postJson = (url, body = {}) => requestJson(url, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      })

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
      const percentLabel = probability => probability == null ? '' : ` (${Math.round(probability * 100)}%)`
      const summaryOf = (run) => {
        const result = run?.result
        const ranked = result?.decision === 'scored' || result?.decision === 'partial'
        const probability = result?.decision === 'scored' ? result.probability ?? null : null
        const name = result?.predictionName || result?.prediction
        const failed = !ranked || !name || Boolean(result.error || run.error)
        return {
          key: run.key,
          failed,
          verdict: failed
            ? ((run?.error ?? result?.error) ? `失败：${run?.error ?? result?.error}` : DECISION_LABELS[result?.decision] ?? '失败')
            : `${name}${percentLabel(probability)}`,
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
        scored: '已评分',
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
          h('button', { type: 'button', style: UI.challengeHead, 'aria-expanded': open, onClick: () => setOpen(!open) },
            h('span', null, open ? '▾' : '▸'),
            h('span', null, `挑战 #${slot.index + 1}`),
            h('span', null, `目标 ${slot.expected ?? '?'} 个数字`),
            h('span', { style: { marginLeft: 'auto', textAlign: 'right' } },
              h('span', null, output),
              meta.length > 0 ? h('span', { style: { marginLeft: 8 } }, meta) : null)),
          timing.length > 0 ? h('div', { style: UI.challengeTiming }, timing) : null,
          open && slot.prompt
            ? h('div', null,
              h('button', { type: 'button', style: UI.challengeHead, 'aria-expanded': promptOpen, onClick: () => setPromptOpen(!promptOpen) },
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
      function IdentifyRun({ run, children, onReturn, comparing }) {
        const h = React.createElement
        if (run === undefined || run === null || run.key === undefined) return null
        const result = run.result
        const samples = result?.samples ?? []
        const responses = samples.filter(sample => sample.textChars > 0).length
        const scorable = samples.filter(sample => sample.complete === true).length
        const noConfidence = result?.decision === 'partial'
        const ranked = result?.decision === 'scored' || noConfidence
        const failure = run.error ?? result?.error
        return h('section', { style: { ...UI.resultCard, marginTop: 12 }, 'aria-label': '模型识别结果',
          id: run.runId, tabIndex: -1 },
          h('div', { style: { ...UI.resultHead, flexWrap: 'wrap' } },
            h('span', { style: UI.resultTitle }, run.key),
            h('span', { style: UI.detail }, `手动识别 · ${formatTime(run.finishedAt ?? run.startedAt)}`),
            result?.decision
              ? h('span', { style: UI.badge(result.decision === 'scored' ? OK : WARN) },
                DECISION_LABELS[result.decision] ?? result.decision)
              : null,
            children,
            h(Button, { style: { ...UI.btnSmall, marginLeft: 'auto' }, onClick: onReturn }, comparing ? '返回对比' : '返回列表')),
          failure
            ? h('p', { style: { ...UI.notice, margin: '0 0 8px', color: WARN, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } },
              `失败原因：${failure}`)
            : null,
          result && !failure
            ? h('p', { style: UI.verdict },
              ranked && (result.predictionName || result.prediction) ? `最像：${summaryOf(run).verdict}` : '参考库没有给出排名')
            : null,
          noConfidence
            ? h('p', { style: UI.notice }, '可评分样本不足，只能给出排名，不给置信概率')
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
              `收到响应 ${responses}/${samples.length} · 可评分 ${scorable}/${samples.length}`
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

      function ProviderGroup({ provider, providerId, count, selection, children, expand, initiallySelected }) {
        const h = React.createElement
        const current = provider === providerId
        const [open, setOpen] = React.useState(current || providerId === undefined || Boolean(expand || initiallySelected))
        React.useEffect(() => { if (expand) setOpen(true) }, [expand])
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
        const { providerId } = props
        const snapshot = useMonitors()
        const state = { ...props.state, running: [...new Set([...(props.state.running ?? []), ...(snapshot?.identifying ?? [])])] }
        const [view, setView] = React.useState(props.initialView ?? '模型检测')
        const [query, setQuery] = React.useState('')
        const details = React.useRef(null)
        const origin = React.useRef(null)
        function showDetails(run, trigger) {
          origin.current = trigger
          details.current.open = true
          const card = document.getElementById(run.runId)
          card?.focus({ preventScroll: true })
          card?.scrollIntoView?.({ block: 'start' })
        }
        function returnToList() {
          details.current.open = false
          const target = origin.current?.isConnected ? origin.current : details.current.closest('[role="dialog"]')?.querySelector('nav [aria-pressed="true"]')
          target?.focus()
          target?.scrollIntoView?.({ block: 'center' })
        }
        const [draft, setDraft] = React.useState(null)
        const monitor = snapshot && { ...snapshot, draft, setDraft }
        const byRoute = React.useMemo(() => new Map(monitor?.monitors?.map(item => [routeKey(item), item])), [monitor?.monitors])
        // 同一路由共用草稿，启停或改频已经生效后不能继续提交旧表单。
        React.useEffect(() => {
          if (!draft) return
          const item = byRoute.get(draft.key)
          if (!snapshot?.verified?.has(draft.key) || state.running?.includes(draft.key) ||
            draft.original !== (item?.enabled ? item.intervalSeconds : null)) setDraft(null)
        }, [draft, snapshot, state.running, byRoute])
        const narrow = React.useSyncExternalStore(watchModelWidth, narrowModels)
        const providers = React.useMemo(() => (state.providers ?? []).filter(entry => entry.models?.length)
          .sort(currentFirst(providerId)).map(({ provider, models }) => ({
            provider, models: models.map(model => ({ ...model, provider })),
          })), [state.providers, providerId])
        const catalog = React.useMemo(() => new Set(providers.flatMap(group => group.models.map(rowKey))), [providers])
        const selection = compareSelection(catalog, state, monitor, byRoute)
        const shared = { ...props, state, monitor, byRoute, narrow, providers, selection, query, setQuery, showDetails,
          compare: () => setView('模型对比'), showModels: () => setView('模型检测') }
        const views = { '模型检测': ModelView, '模型对比': CompareView, '巡检管理': ManageView, '变更日志': LogView }
        const managing = view === '巡检管理' || view === '变更日志'
        const primary = managing ? '巡检管理' : '模型检测'
        return h('div', null,
          h('nav', { 'aria-label': '指纹检测视图', style: { ...UI.toolbar, background: MODULE_BG, padding: 4, borderRadius: RADIUS_SM } },
            ['模型检测', '巡检管理'].map(name => h(Button, {
              key: name, 'aria-pressed': primary === name, onClick: () => setView(name),
              style: { ...UI.btnSmall, flex: narrow ? '1 1 40%' : undefined, height: 32, border: 0, fontSize: 13,
                fontWeight: primary === name ? 600 : 400, color: primary === name ? TEXT : TEXT_SUB,
                background: primary === name ? CARD_BG : 'transparent' },
            }, name))),
          state.error && h('p', { style: UI.sub, role: 'alert' }, state.error),
          monitor && h(MonitorFeedback, { state: monitor }),
          view === '模型检测' && monitor?.monitors?.some(item => item.enabled)
            && (monitor.notificationFailed || window.Notification?.permission === 'denied') && h(NotificationPermission, { state: monitor }),
          managing && monitor && h('div', { style: { ...UI.toolbar, justifyContent: 'space-between' } },
            h('strong', { style: { fontSize: 14 } }, view === '变更日志' ? '变更日志' : '全站巡检'),
            h(Button, { style: UI.btnSmall, onClick: () => setView(view === '变更日志' ? '巡检管理' : '变更日志') },
              view === '变更日志' ? '返回巡检管理' : '变更日志')),
          !monitor && managing
            ? h('p', { style: UI.sub }, '巡检服务未连接。') : h(views[view], shared),
          (view === '模型检测' || view === '模型对比') && state.runs?.length > 0 && h('details', {
            ref: details, style: { marginTop: 12, overflowWrap: 'anywhere' },
          }, h('summary', { style: { ...UI.detail, cursor: 'pointer' } },
            `本批手动识别详情（${state.runs.length}）`),
          state.runs.map(run => h(IdentifyRun, { key: run.runId, run, onReturn: returnToList, comparing: view === '模型对比' },
            run.result && monitor && h(RouteMonitor, { route: run.key, item: byRoute.get(run.key), monitor,
              busy: state.running?.includes(run.key), result: run.result, reasoningEffort: state.reasoningEffort, compact: true })))))
      }

      function latestMatch(manual, monitor) {
        const at = manual?.matchedAt ?? manual?.at
        if (monitor?.match && (!manual?.match || (monitor.matchedAt ?? 0) > (at ?? 0))) {
          return { ...monitor, source: '巡检', at: monitor.matchedAt }
        }
        if (manual?.match) return { ...manual, at, source: '手动识别' }
        return manual && { ...manual, source: '手动识别', match: null }
      }

      function compareSelection(catalog, state, monitor, byRoute) {
        const keys = state.selected?.size ? [...catalog].filter(key => state.selected.has(key)) : []
        const results = new Map(keys.map(key => [key, latestMatch(state.history?.[key], byRoute.get(key))]))
        const unknown = state.loading ? '正在读取模型目录…' : state.catalogReady === false ? '请先刷新路由'
          : !monitor || monitor.error ? '巡检结果暂不可用' : !monitor.monitors ? '正在读取巡检结果…' : null
        const missing = keys.filter(key => !results.get(key)?.match)
        return { catalog, keys, results, unknown, missing, working: keys.some(key => state.running?.includes(key)) }
      }

      function CompareView({ selection, state, onIdentify, onReasoningEffortChange, onSelect, showModels, showDetails }) {
        const h = React.createElement
        const { catalog, keys, results, unknown, missing, working } = selection
        const groups = React.useMemo(() => {
          const grouped = new Map()
          for (const key of catalog) {
            const { model } = parseModelKey(key)
            if (!grouped.has(model)) grouped.set(model, [])
            grouped.get(model).push(key)
          }
          return [...grouped].filter(([, list]) => list.length > 1)
        }, [catalog])
        const same = groups.find(([, list]) => list.length === keys.length && list.every(key => state.selected.has(key)))
        const selectStyle = { ...UI.selectControl, minWidth: 0, maxWidth: '100%', flex: '1 1 180px' }
        const busy = key => state.running?.includes(key)
        const measure = list => onIdentify(new Set(list), state.reasoningEffort)
        const allNew = missing.length === keys.length
        const runs = new Map(state.runs?.map(run => [run.key, run]))
        const metric = (name, value) => h('div', { style: { ...UI.controls, justifyContent: 'space-between' } },
          h('span', { style: UI.detail }, name), h('span', { style: { fontVariantNumeric: 'tabular-nums' } }, value))
        return h('div', null,
          h('div', { style: UI.toolbar },
            h(Button, { style: UI.btnSmall, onClick: showModels }, '返回列表'),
            h('select', { value: '', 'aria-label': '添加对比模型', style: selectStyle,
              onChange: e => onSelect([...keys, e.target.value]) },
            h('option', { value: '', disabled: true }, '添加对比模型…'),
            [...catalog].map(key => h('option', { key, value: key, disabled: state.selected.has(key) }, key))),
            groups.length > 0 && h('select', { value: same?.[0] ?? '', 'aria-label': '同名快捷对比', style: selectStyle,
              onChange: e => onSelect(groups.find(([name]) => name === e.target.value)[1]) },
            h('option', { value: '', disabled: true }, '切换到同名模型…'),
            groups.map(([id, list]) => h('option', { key: id, value: id }, `同名：${id} · ${list.length} 站`))),
            keys.length > 0 && h(Button, { style: UI.btnSmall, onClick: () => onSelect([]) }, '清空对比')),
          keys.length < 2 && h('p', { style: UI.sub }, keys.length ? '再添加一个模型即可对比，名称和渠道都可以不同。' : '先添加两个想比较的模型，也可以在模型检测中勾选后点「对比所选」。'),
          keys.length > 0 && h('div', { style: UI.toolbar },
            h(EffortSelect, { value: state.reasoningEffort, onChange: onReasoningEffortChange }),
            !unknown && missing.length > 0 && !allNew && h(Button, { style: UI.btnSmall, disabled: working, onClick: () => measure(missing) },
              `只识别缺少结果的 ${missing.length} 项 · ${missing.length * CHALLENGE_COUNT} 个问题`),
            keys.length > 1 && h(Button, { style: UI.btnSmall, disabled: keys.some(busy), onClick: () => measure(keys) },
              `${allNew && !unknown ? '识别' : '复测'}全部 ${keys.length} 项 · ${keys.length * CHALLENGE_COUNT} 个问题`)),
          h('p', { style: UI.sub }, '查看对比免费。识别和复测按请求计费，必要时会重试。匹配度仅供参考。'),
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%, 212px),1fr))', gap: 12 } },
            keys.map(key => {
              const { provider, model } = parseModelKey(key)
              const result = results.get(key)
              const run = runs.get(key)
              const action = result?.match ? '复测' : '识别'
              const probability = result?.match?.probability
              return h('article', { key, 'aria-label': key, style: { ...UI.resultCard, display: 'grid', gap: 8, minWidth: 0, overflowWrap: 'anywhere' } },
                h('div', { style: { ...UI.controls, justifyContent: 'space-between' } },
                  h('span', { style: UI.detail }, provider),
                  h(Button, { style: { ...UI.btnSmall, border: 0, color: TEXT_SUB }, 'aria-label': `移除 ${key}`,
                    onClick: () => onSelect(keys.filter(k => k !== key)) }, '移除')),
                h('strong', { style: UI.mono }, model),
                h('span', { style: UI.detail }, result ? `${result.source} · ${formatTime(result.at) || '时间未知'}` : unknown || '还没有结果，识别后可比较匹配和响应速度。'),
                result && h('div', { style: { fontSize: 14, fontWeight: 600 } }, result.match ? `最像：${result.match.name || result.match.id}` : result.verdict),
                result?.match && metric('置信度', probability == null ? '—' : `${Math.round(probability * 100)}%`),
                result?.match && metric('首字延迟', formatFirstToken(result.ttftMs)), result?.match && metric('平均吞吐', formatThroughput(result.speed)),
                state.history?.[key]?.failed && result?.match && h('span', { style: UI.detail }, '上次手动复测失败，保留有效结果'),
                run && result?.source === '手动识别' && run.finishedAt === result.at && !result.failed &&
                  run.result?.prediction === result.match?.id && h(Button, { style: UI.btnSmall, onClick: e => showDetails(run, e.currentTarget) }, '查看详情'),
                h(Button, { style: UI.btnSmall, 'aria-label': `${action} ${key} · ${CHALLENGE_COUNT} 个问题`, disabled: busy(key), onClick: () => measure([key]) },
                  busy(key) ? '识别中…' : `${action} · ${CHALLENGE_COUNT} 个问题`))
            })))
      }

      function lostEligibility(state, item, busy) {
        return item?.enabled && !busy && !state.error && state.verified?.has(routeKey(item)) === false
      }
      function monitorFault(state, item, running) {
        return item.enabled && (item.error || lostEligibility(state, item, running.includes(routeKey(item))))
      }
      const statusFilters = {
        all: ['全部状态', () => true], running: ['运行中', item => item.enabled],
        error: ['异常', (item, fault) => fault(item)], changed: ['有变更', item => item.changes.length],
        stopped: ['已停用', item => !item.enabled],
      }
      const MISSING_VERIFICATION = '未收到巡检验证信息，请在「检测设置」中刷新路由'
      // 布尔开关:原生 checkbox 保留语义,视觉为胶囊轨道 + 圆点 thumb(宿主语义色)。
      function Toggle({ checked, onChange, disabled = false, children }) {
        const h = React.createElement
        return h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 8,
          cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.5 : 1,
          fontSize: 12, lineHeight: '18px', color: TEXT } },
        h('input', { type: 'checkbox', checked, disabled, onChange: e => onChange(e.target.checked),
          style: { position: 'absolute', opacity: 0, width: 0, height: 0 } }),
        h('span', { 'aria-hidden': true, style: { position: 'relative', flexShrink: 0, width: 34, height: 19,
          boxSizing: 'border-box', borderRadius: 999, transition: 'background 0.15s, border-color 0.15s',
          border: `1px solid ${checked ? 'var(--dsw-alias-brand-primary)' : BORDER}`,
          background: checked ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-bg-module-platform)' } },
        h('span', { style: { position: 'absolute', top: '50%', left: checked ? 17 : 2, width: 13, height: 13,
          borderRadius: '50%', transform: 'translateY(-50%)', transition: 'left 0.15s, background 0.15s',
          background: checked ? 'var(--dsw-alias-bg-base)' : TEXT_SUB } })),
        children)
      }
      const isValidWebhookUrl = (value) => {
        try {
          const parsed = new URL(value)
          return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
            && parsed.username.length === 0 && parsed.password.length === 0
        } catch {
          return false
        }
      }
      const notifyOf = (body) => ({
        webhookConfigured: body?.notify?.webhookConfigured === true,
        imTargets: Array.isArray(body?.notify?.imTargets) ? body.notify.imTargets : [],
      })

      // 巡检变更的外部推送设置:webhook 地址(不回显明文)与 dsh-im 接收对象。
      function NotifySettings() {
        const h = React.createElement
        const [config, setConfig] = React.useState(null)
        const [imAvailable, setImAvailable] = React.useState(false)
        const [loadError, setLoadError] = React.useState(null)
        const [busy, setBusy] = React.useState(false)
        const [status, setStatus] = React.useState(null)
        const [urlDraft, setUrlDraft] = React.useState('')
        const [botId, setBotId] = React.useState('')
        const [catalog, setCatalog] = React.useState(null)
        const alive = React.useRef(true)
        React.useEffect(() => {
          alive.current = true
          return () => { alive.current = false }
        }, [])
        const load = React.useCallback(async () => {
          setLoadError(null)
          try {
            const body = await requestJson(NOTIFY_PATH, { signal: AbortSignal.timeout(MONITOR_TIMEOUT_MS) })
            if (!alive.current) return
            setConfig(notifyOf(body))
            setImAvailable(body.imAvailable === true)
          } catch (error) {
            if (alive.current) setLoadError(error?.message ?? String(error))
          }
        }, [])
        React.useEffect(() => { void load() }, [load])
        const report = (text, error = false) => setStatus({ text, error })
        async function run(action) {
          if (busy) return
          setBusy(true)
          try {
            await action()
          } catch (error) {
            report(error?.message ?? String(error), true)
          } finally {
            if (alive.current) setBusy(false)
          }
        }
        const saveWebhook = (url) => run(async () => {
          if (url.length > 0 && !isValidWebhookUrl(url)) {
            report('webhook 地址须为不含用户信息的 http(s) URL', true)
            return
          }
          const body = await postJson(NOTIFY_PATH, { webhookUrl: url })
          setConfig(notifyOf(body))
          setUrlDraft('')
          report(url.length > 0 ? '地址已保存，可以测试推送' : '地址已清除，推送已停用')
        })
        const testWebhook = () => run(async () => {
          const result = await postJson(`${NOTIFY_PATH}/test-webhook`)
          report(result.ok ? `测试推送已受理（${result.detail}）` : `测试推送失败：${result.detail}`, !result.ok)
        })
        const persistTargets = (next, message) => run(async () => {
          const body = await postJson(NOTIFY_PATH, { imTargets: next })
          setConfig(notifyOf(body))
          report(message)
        })
        const toggleTarget = (sourceBotId, targetId, checked) => persistTargets(
          toggleImTargetList(config?.imTargets ?? [], sourceBotId, targetId, checked),
          checked ? `已添加接收对象 ${targetId}` : `已移除接收对象 ${targetId}`)
        const loadCatalog = (sourceBotId) => run(async () => {
          if (sourceBotId.length === 0) {
            report('请先填写 Bot ID', true)
            return
          }
          const body = await requestJson(`${NOTIFY_PATH}/im-targets?botId=${encodeURIComponent(sourceBotId)}`, {
            signal: AbortSignal.timeout(MONITOR_TIMEOUT_MS),
          })
          setBotId(sourceBotId)
          setCatalog({ botId: sourceBotId, targets: Array.isArray(body.targets) ? body.targets : [] })
        })
        const testIm = () => run(async () => {
          const result = await postJson(`${NOTIFY_PATH}/test-im`)
          const failed = Array.isArray(result.results) ? result.results.filter(item => !item.ok) : []
          if (result.ok) report('聊天测试消息已发送')
          else if (failed.length > 0) report(`聊天推送失败：${failed.map(item => `${item.targetId} (${item.detail})`).join('、')}`, true)
          else report(`聊天推送失败：${result.detail ?? '未知原因'}`, true)
        })
        if (loadError !== null) return h('p', { style: UI.sub, role: 'alert' },
          `未读取到通知配置：${loadError} `,
          h(Button, { style: UI.btnSmall, onClick: () => { void load() } }, '重试'))
        if (config === null) return h('p', { style: UI.sub }, '正在读取通知配置…')
        const targets = config.imTargets
        const bound = imBoundBotIds(targets)
        const draftUrl = urlDraft.trim()
        const draftInvalid = draftUrl.length > 0 && !isValidWebhookUrl(draftUrl)
        return h('div', { style: { display: 'grid', gap: 8 } },
          h('div', { role: 'group', 'aria-label': 'webhook 推送设置', style: { ...UI.controls, alignItems: 'flex-start' } },
            h('div', { style: { flex: '1 1 260px', minWidth: 0, display: 'grid', gap: 4 } },
              h('label', { style: UI.detail }, 'webhook 地址'),
              h('input', { type: 'url', 'aria-label': 'webhook 地址',
                style: { ...UI.search, flex: '1 1 auto', width: '100%' },
                placeholder: config.webhookConfigured ? '已配置（输入新地址可替换）' : '输入接收通知的 URL',
                value: urlDraft, disabled: busy,
                onChange: e => { setUrlDraft(e.target.value); setStatus(null) } })),
            h('div', { style: { ...UI.controls, alignSelf: 'flex-end' } },
              h(Button, { style: UI.btnSmall, disabled: busy || !isValidWebhookUrl(draftUrl),
                title: '保存当前地址后启用推送；清除请点「清除」', onClick: () => void saveWebhook(draftUrl) }, '保存地址'),
              h(Button, { style: UI.btnSmall, disabled: busy || !config.webhookConfigured,
                title: '向已保存地址发送测试请求；响应成功仅代表接收端接受请求', onClick: () => void testWebhook() }, '测试推送'),
              h(Button, { style: UI.btnSmall, disabled: busy || !config.webhookConfigured,
                title: '清除已保存地址并停止推送', onClick: () => void saveWebhook('') }, '清除'))),
          h('span', { style: UI.detail, role: 'status', 'aria-live': 'polite' },
            config.webhookConfigured ? 'webhook 已配置' : 'webhook 未配置',
            draftInvalid && h('span', { style: { color: WARN } }, ' · webhook 地址须为不含用户信息的 http(s) URL'),
            status && h('span', { style: { color: status.error ? WARN : TEXT_SUB } }, ` · ${status.text}`)),
          imAvailable
            ? h('div', { role: 'group', 'aria-label': '聊天推送（IM）设置', style: { display: 'grid', gap: 8 } },
              h('strong', { style: { fontSize: 12, fontWeight: 500, color: TEXT } }, '聊天推送（IM）'),
              targets.length === 0
                ? h('span', { style: UI.detail }, '尚未选择接收对象')
                : h('div', { style: { display: 'grid', gap: 4 } }, targets.map(item => h('div', {
                  key: imTargetKey(item), style: { ...UI.controls, justifyContent: 'space-between',
                    background: MODAL_BG, border: `0.5px solid ${CARD_BORDER}`, borderRadius: RADIUS_SM, padding: '4px 8px' },
                },
                h('span', { style: UI.detail }, `${item.targetId} · ${item.botId}`),
                h(Button, { style: UI.btnSmall, disabled: busy, 'aria-label': `移除接收对象 ${item.targetId}`,
                  onClick: () => void persistTargets(removeImTargetFromList(targets, item.botId, item.targetId), `已移除接收对象 ${item.targetId}`) }, '移除')))),
              h('div', { style: UI.controls },
                h(Button, { style: UI.btnSmall, disabled: busy || targets.length === 0,
                  title: '给所有已选对象各发送一条真实测试消息；成功仅代表平台接受', onClick: () => void testIm() }, '测试聊天推送')),
              h('details', { style: UI.detail },
                h('summary', { style: { cursor: 'pointer', color: TEXT } }, '添加接收对象'),
                h('div', { style: { display: 'grid', gap: 8, marginTop: 8 } },
                  h('div', { style: UI.controls },
                    h('input', { type: 'text', 'aria-label': 'Bot ID',
                      style: { ...UI.search, flex: '1 1 200px' },
                      placeholder: '从设置页「IM机器人」卡片复制 Bot ID', value: botId, disabled: busy,
                      onChange: e => setBotId(e.target.value) }),
                    h(Button, { style: UI.btnSmall, disabled: busy,
                      title: '列出这个机器人在聊天软件里保存的接收对象', onClick: () => void loadCatalog(botId.trim()) }, '获取接收对象')),
                  bound.length > 0 && h('div', { style: UI.controls, 'aria-label': '已使用机器人' },
                    bound.map(id => h('span', { key: id, style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
                      h(Button, { style: { ...UI.btnSmall, fontWeight: catalog?.botId === id ? 600 : 400 },
                        title: '查看这个机器人的接收对象', disabled: busy, onClick: () => void loadCatalog(id) }, id),
                      h(Button, { style: { ...UI.btnSmall, padding: '0 6px' }, disabled: busy,
                        'aria-label': `取消注册 ${id}`, title: '这个机器人的接收对象都不再推送',
                        onClick: () => void persistTargets(unregisterImBotList(targets, id), `已取消注册 ${id}`) }, '×')))),
                  catalog !== null && (catalog.targets.length === 0
                    ? h('span', { style: UI.detail }, '这个机器人还没有可选的接收对象；先到 dsh-im 设置页新建并测试')
                    : h('div', { style: { display: 'grid', gap: 4 } }, catalog.targets.map(target => {
                      const checked = targets.some(item => item.botId === catalog.botId && item.targetId === target.targetId)
                      return h(Toggle, { key: target.targetId, checked, disabled: busy,
                        onChange: value => void toggleTarget(catalog.botId, target.targetId, value) },
                      h('span', null, target.targetId + (target.name ? ` (${target.name})` : '')),
                      target.kind && h('span', { style: UI.detail }, target.kind))
                    }))))))
            : h('span', { style: UI.detail },
              '聊天推送依赖 IM 机器人插件（@xmanrui/dsh-im）。安装启用后在此选择其「IM机器人」设置页创建的接收对象。'))
      }
      // 外部推送配置入口:折叠时不读取配置,展开才挂载。
      function NotifySettingsDetails() {
        const h = React.createElement
        const [open, setOpen] = React.useState(false)
        return h('details', { style: { ...UI.resultCard, margin: '0 0 12px', padding: '8px 12px' },
          onToggle: e => setOpen(e.currentTarget.open) },
        h('summary', { style: { cursor: 'pointer', color: TEXT, fontSize: 13, lineHeight: '20px' } },
          '外部推送 · webhook / 聊天（IM）'),
        open && h('div', { style: { marginTop: 8 } }, h(NotifySettings)))
      }
      function ManageView({ monitor, providerId, state, showModels, byRoute, onRefresh, onIdentify, selection }) {
        const h = React.createElement
        const [status, setStatus] = React.useState('all')
        const [query, setQuery] = React.useState('')
        const [confirm, setConfirm] = React.useState(null)
        const { catalog } = selection
        const all = monitor.monitors ?? []
        const active = all.filter(item => item.enabled)
        const daily = active.reduce((sum, item) => sum + SECONDS_PER_DAY / item.intervalSeconds, 0)
        const needle = normalizeModelQuery(query)
        const fault = item => monitorFault(monitor, item, state.running)
        const rows = all.filter(item => statusFilters[status][1](item, fault) && routeKey(item).toLowerCase().includes(needle))
          .sort(currentFirst(providerId))
        const groups = new Map()
        for (const item of rows) {
          if (!groups.has(item.provider)) groups.set(item.provider, [])
          groups.get(item.provider).push(item)
        }
        const stop = rows.filter(item => item.enabled).map(({ provider, model }) => ({ provider, model }))
        const scope = JSON.stringify(stop)
        const disabled = Boolean(monitor.pending || monitor.error || !stop.length || stop.length > STOP_LIMIT)
        const unknown = state.loading ? '正在读取模型目录…' : !state.catalogReady ? '模型目录未就绪'
          : !monitor.monitors || monitor.error ? '巡检状态尚未确认' : !monitor.verified ? MISSING_VERIFICATION : null
        const ready = unknown ? [] : [...catalog].filter(key => monitor.verified.has(key) && !state.running?.includes(key) && !byRoute.has(key))
        if (!unknown && !all.length && !ready.length) return h('div', null,
          h('div', { style: UI.resultCard },
            h('strong', null, '还没有设置巡检'),
            h('p', { style: UI.notice }, '先识别一个模型。通过后，可在该模型旁设置定时检测。匹配结果变化时会通知你。'),
            h(Button, { style: { ...UI.btnSmall, marginTop: 12 }, onClick: showModels }, '去识别模型')),
          h(NotifySettingsDetails))
        return h('div', null,
          unknown && h('div', { style: UI.toolbar }, h('span', { style: UI.detail }, unknown),
            !state.loading && (!state.catalogReady || !monitor.verified) && h(Button, { style: UI.btnSmall, onClick: onRefresh }, '刷新路由')),
          h(NotifySettingsDetails),
          monitor.monitors && all.length > 0 && h('div', { style: UI.toolbar },
            h('strong', null, `全站运行中 ${active.length}`),
            h('span', null, `异常 ${active.filter(fault).length}`),
            h('span', null, `有变更 ${all.filter(item => item.changes.length).length}`),
            h('span', null, `已停用 ${all.length - active.length}`),
            h('span', { style: UI.detail }, `预计每天 ${Math.round(daily).toLocaleString('zh-CN')} 条计费请求`),
            active.length > 0 && h(Button, { style: UI.btnSmall,
              disabled: !monitor.floatHidden && Boolean(monitor.error || monitor.saveError || monitor.pending),
              onClick: () => monitorStore.hideFloat(!monitor.floatHidden) },
              monitor.floatHidden ? '显示悬浮窗' : '本页隐藏悬浮窗'),
            h(NotificationPermission, { state: monitor })),
          all.length > 0 && h('div', { style: UI.toolbar },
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
          status === 'error' && state.runs.map(run => {
            const item = byRoute.get(run.key)
            if (!item?.enabled || fault(item) || !run.key.toLowerCase().includes(needle)) return null
            return h('p', { key: run.key, role: 'status', style: UI.sub }, `${run.key} · `,
              run.result ? `手动识别：${summaryOf(run).verdict}` : `识别中 · ${run.slots.filter(slot => slot.done).length}/${CHALLENGE_COUNT}`)
          }),
          all.length > 0 && !rows.length && h('p', { style: UI.sub }, '没有符合筛选条件的巡检。'),
          [...groups].map(([provider, items]) => h(ProviderGroup, {
            key: provider, provider, providerId, expand: needle || status !== 'all', count: `${items.length} 项 · 异常 ${items.filter(fault).length}`,
          }, items.map(item => h('div', { key: routeKey(item), style: {
            ...UI.controls, padding: '8px 12px', borderTop: `0.5px solid ${CARD_BORDER}`,
          } },
          h('div', { style: { flex: '1 1 200px', overflowWrap: 'anywhere' } },
            h('strong', { style: UI.code }, item.model),
            h('div', { style: UI.detail }, state.catalogReady && !state.loading && !catalog.has(routeKey(item)) && '当前目录未列出 · ',
              !item.enabled ? '已停用' : fault(item) ? '运行中 · 异常' : '运行中',
              item.changes.length > 0 && ` · 最近变更 ${formatTime(item.changes[0].at)}`)),
          h(ManagedMonitor, { item, monitor, state, onIdentify }))))),
          ready.length > 0 && h('div', { style: { ...UI.toolbar, marginTop: 12 } },
            h('strong', { style: UI.detail }, '新增巡检'),
            h(ReadyMonitor, { ready, monitor, byRoute, reasoningEffort: state.reasoningEffort })))
      }

      function ManagedMonitor({ item, monitor, state, onIdentify }) {
        const h = React.createElement
        const key = routeKey(item)
        const busy = state.running.includes(key)
        const verified = !busy && !monitor.error && monitor.verified?.has(key)
        const retry = !item.enabled && !monitor.error && monitor.verified?.has(key) === false
        const run = state.runs.find(entry => entry.key === key)
        return h(React.Fragment, null,
          h('div', { style: { flex: '2 1 260px', minWidth: 0 } },
            item.enabled || verified
              ? h(MonitorControls, { state: monitor, item, provider: item.provider, model: item.model, verified, busy, separateStop: true })
              : h(ChangeLog, { item }),
            !busy && run && h('div', { role: 'status', style: UI.detail }, `手动识别 · ${summaryOf(run).verdict}`)),
          h('div', { role: 'group', 'aria-label': `巡检操作 ${key}`, style: { ...UI.controls, marginLeft: 'auto' } },
            (item.enabled || retry || busy) && h(Button, { style: UI.btnSmall,
              disabled: busy || Boolean(monitor.pending || monitor.error), title: '按请求计费，必要时会重试',
              onClick: () => onIdentify([key], item.reasoningEffort) }, busy ? '识别中…' : `${item.enabled ? '立即识别' : '重新识别'} · ${CHALLENGE_COUNT} 题计费`),
            item.enabled && h(StopMonitor, { state: monitor, item })))
      }

      function ReadyMonitor({ ready, monitor, byRoute, reasoningEffort }) {
        const h = React.createElement
        const [selection, setRoute] = React.useState(monitor.draft?.key)
        const route = ready.includes(selection) ? selection : ready[0]
        return h('div', { style: UI.controls },
          h('select', { style: { ...UI.selectControl, maxWidth: '100%' }, 'aria-label': '选择已通过识别的模型',
            value: route, onChange: e => { monitor.setDraft(null); setRoute(e.target.value) } },
          ready.map(key => h('option', { key, value: key }, key))),
          h(RouteMonitor, { route, monitor, item: byRoute.get(route), reasoningEffort }))
      }

      function ModelView({ state, monitor, byRoute, providers, narrow, providerId, onIdentify, onToggle, onToggleAll, onRefresh, onUpdateLibrary, onReasoningEffortChange, compare, showDetails, selection, query, setQuery }) {
        const h = React.createElement
        const selected = state.selected ?? new Set()
        const running = new Set(state.running ?? [])
        const visible = providers.map(group => ({ ...group, models: filterModels(group.models, query) })).filter(group => group.models.length)
        const count = visible.reduce((sum, group) => sum + group.models.length, 0)
        const { keys: pickedKeys, missing, unknown, working, catalog } = selection
        const canMeasure = !working && (!monitor || !unknown) && missing.length > 0
        const supplement = missing.length < pickedKeys.length
        const filtered = Boolean(normalizeModelQuery(query))
        const hidden = filtered ? pickedKeys.length - visible.flatMap(group => group.models).filter(row => selected.has(rowKey(row))).length : 0
        const batch = state.runs ?? []
        const completed = batch.filter(run => run.result).length
        const primary = { ...UI.btnSmall, background: TEXT, color: CARD_BG }
        const hoverBackground = `color-mix(in srgb, ${TEXT} 85%, ${CARD_BG})`
        return h('div', null,
          h('div', { style: UI.toolbar },
            h('input', {
              type: 'search', style: { ...UI.search, flexBasis: 120 }, value: query, placeholder: '搜索模型名称',
              'aria-label': '搜索模型', onChange: e => setQuery(e.target.value),
            }),
            h('span', { style: UI.detail }, !filtered ? `共 ${catalog.size} 个模型` : `${count}/${catalog.size} 个模型`),
            h('details', { style: { ...UI.detail, maxWidth: '100%' } },
              h('summary', { style: { cursor: 'pointer', color: TEXT } }, state.reasoningEffort === 'low' ? '检测设置 · 低思考' : '检测设置'),
              h('div', { style: { ...UI.controls, marginTop: 8 }, role: 'group', 'aria-label': '检测设置' },
                h(EffortSelect, { value: state.reasoningEffort, onChange: onReasoningEffortChange }),
                h(Button, { style: UI.btnSmall, onClick: onRefresh, disabled: state.busy || state.loading }, '刷新路由'),
                h('span', { title: state.builtAt ?? undefined }, `参考库：${state.builtAt?.split('T')[0] || '首次识别时加载'}`),
                h(Button, { style: UI.btnSmall, onClick: onUpdateLibrary, disabled: state.busy }, '更新参考库')))),
          state.notice && h('p', { style: UI.sub, role: 'status' }, state.notice),
          pickedKeys.length > 0 && h('div', { style: { ...UI.toolbar, position: 'sticky', top: 0, zIndex: 1, padding: 8,
            background: MODAL_BG, border: `0.5px solid ${BORDER}`, borderRadius: RADIUS_SM } },
            h('span', { style: { ...UI.detail, marginRight: 'auto' } }, `已选 ${pickedKeys.length} 项`,
               canMeasure && ` · ${missing.length * CHALLENGE_COUNT} 条挑战，按请求计费，可能重试`,
              monitor && unknown && ` · ${unknown}`,
              hidden > 0 && h('strong', { style: { color: TEXT } }, `（${hidden} 项不在当前搜索结果）`)),
            h(Button, { style: { ...UI.btnSmall, color: TEXT_SUB, border: 0 }, onClick: () => onToggleAll([...selected], false) }, '清空选择'),
            h(Button, { style: missing.length ? UI.btnSmall : primary, hoverBackground: missing.length ? HOVER : hoverBackground,
              onClick: compare }, `${missing.length ? '对比所选' : '查看对比'}（${pickedKeys.length}）`),
            canMeasure && h(Button, { style: primary, hoverBackground, onClick: () => onIdentify(new Set(missing), state.reasoningEffort) },
              supplement ? `补测 ${missing.length} 项 · ${missing.length * CHALLENGE_COUNT} 题` : `识别所选（${missing.length}）`)),
          catalog.size > 0 && !canMeasure && h('p', { style: UI.sub }, `每个模型 ${CHALLENGE_COUNT} 个测试问题，按请求计费，可能重试。`,
            completed || Object.keys(state.history ?? {}).length ? '匹配度仅供参考，不是身份证明。' : '查看对比不发问。'),
          completed < batch.length && h('p', { role: 'status', style: UI.sub }, `识别中，已完成 ${completed}/${batch.length} 项`),
          state.loading ? h('p', { style: UI.sub }, '正在读取模型目录…')
            : !catalog.size ? h('p', { style: UI.sub }, '未找到可检测的模型。请先在「设置 → 模型」保存供应商和模型，再到检测设置中刷新路由。')
            : !count ? h('div', { style: UI.controls }, `没有匹配「${query.trim()}」的模型。`, h(Button, { style: UI.btnSmall, onClick: () => setQuery('') }, '清空搜索'))
              : visible.map(({ provider, models }) => {
                const keys = models.map(rowKey).filter(key => !running.has(key))
                const picked = keys.filter(key => selected.has(key)).length
                const all = keys.length > 0 && picked === keys.length
                return h(ProviderGroup, {
                    key: provider, provider, providerId, expand: normalizeModelQuery(query), initiallySelected: models.some(row => selected.has(rowKey(row))),
                  count: picked ? `已选 ${picked}/${keys.length}` : `${models.length} 个模型`,
                  selection: h(ModelSelection, {
                    checked: all, mixed: picked > 0 && !all, disabled: !keys.length,
                    'aria-label': `全选 ${provider} ${filtered ? '匹配的模型' : '全部模型'}`,
                    onChange: () => onToggleAll?.(keys, !all),
                  }, filtered ? '全选匹配项' : '全选'),
                }, h(ModelTable, { visible: models, monitor, byRoute, narrow, selected, running, state, onToggle, onIdentify, showDetails }))
              }))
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

      function ModelTable({ visible, monitor, byRoute, narrow, selected, running, state, onToggle, onIdentify, showDetails }) {
        const h = React.createElement
        const runs = new Map(state.runs?.map(run => [run.key, run]))
        const withMonitor = monitor && visible.some(row => monitor.verified?.has(rowKey(row)) || byRoute.has(rowKey(row)) || state.history?.[rowKey(row)])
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
                const run = runs.get(key)
                const current = busy ? (run?.result ? null : run) : run?.finishedAt === summary?.at ? run : null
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
                  h(ModelOutcome, { summary, busy, verified, run: current, active: item?.enabled }),
                  current && h(Button, { style: { ...UI.btnSmall, padding: 0, border: 0, color: 'var(--dsw-alias-state-business-primary)' },
                    'aria-label': `查看详情 ${key}`, onClick: e => showDetails(current, e.currentTarget) }, '查看详情')),
                withMonitor && (!narrow || verified || item || summary) && h('td', { style: narrow ? full : { ...cell, width: '31%' } },
                  narrow && item?.enabled && h('span', { style: UI.detail }, '后台巡检'),
                  h(RouteMonitor, { route: key, monitor, item, busy, result: current?.result, reasoningEffort: state.reasoningEffort })),
                h('td', { style: narrow ? { ...cell, gridArea: '1 / 3' } : cell },
                  h(Button, {
                    style: { ...UI.btnSmall, whiteSpace: 'nowrap', color: busy || summary ? TEXT_SUB : TEXT },
                    'aria-label': `${label} ${key}`, disabled: busy,
                    onClick: () => onIdentify(new Set([key]), state.reasoningEffort),
                  }, label)))
              }))))
      }

      function ModelOutcome({ summary, run, busy, verified, active }) {
        const h = React.createElement
        if (busy) return h('span', { role: 'status', style: UI.detail }, run ? `已完成 ${run.slots.filter(slot => slot.done).length}/${CHALLENGE_COUNT} 项测试` : '其他窗口识别中')
        if (!summary) return h('span', { style: UI.detail }, verified || active ? '暂无手动识别记录' : '未识别')
        const reason = run?.result?.evidence?.reason
        return h('div', null,
          summary.failed ? h('details', { style: { ...UI.detail, color: verified ? TEXT_SUB : WARN } },
            h('summary', { style: { cursor: 'pointer' } }, verified ? '历史失败记录' : '识别未通过 · 查看原因'),
            summary.verdict, reason && `：${reason}`)
            : h('span', null, `${run ? '最像：' : '上次识别最像 '}${summary.verdict}`),
          h('div', { style: UI.detail },
            !summary.failed && run && `${DECISION_LABELS[run.result.decision]} · `,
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
          return { monitors: result.monitors, verified: Array.isArray(result.verified) ? new Set(result.verified) : null,
            identifying: Array.isArray(result.identifying) ? result.identifying : [] }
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
        if (command.action === 'interval') return monitors.some(item => routeKey(item) === routeKey(command)
          && item.enabled && item.intervalSeconds === command.intervalSeconds)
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
              const { monitors, verified, identifying } = await readMonitors(signal)
              if (signal.aborted || current !== revision) return
              if (intent && confirmsIntent(monitors, intent)) intent = null
              publish({ ...state, monitors, verified, identifying, error: null, saveError: intent ? state.saveError : null })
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
                identifying: submitted === revision ? result.identifying : state.identifying,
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
            if (typeof passed === 'boolean' && state.verified) {
              const verified = new Set(state.verified)
              if (passed) verified.add(key)
              else verified.delete(key)
              publish({ ...state, verified, identifying: state.identifying?.filter(route => route !== key) })
            }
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
        + percentLabel(match.probability)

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

      function ChangeLog({ item, showTime }) {
        const h = React.createElement
        const [open, setOpen] = React.useState(false)
        return h('div', null,
          h(Button, {
            style: { ...UI.btnSmall, border: 0, padding: '0 4px', color: TEXT_SUB },
            'aria-label': `${open ? '收起' : '查看'}变更日志 ${routeKey(item)}`,
            'aria-expanded': open, onClick: () => setOpen(!open),
          }, `${open ? '收起' : ''}变更日志（${item.changes.length}）`,
          showTime && !open && ` · ${formatTime(item.changes[0].at)}`),
          open && (item.changes.length === 0 ? '暂无变更' : h('ol', {
            'aria-label': `${routeKey(item)} 变更日志`,
            style: { margin: 0, padding: '0 8px', listStyle: 'none', maxHeight: '28dvh', overflow: 'auto', background: MODAL_BG, borderRadius: RADIUS_SM },
          }, item.changes.map(change => h(ChangeItem, { key: change.at, item: change })))))
      }

      function RouteMonitor({ route, monitor, item, busy, result, reasoningEffort, compact }) {
        const h = React.createElement
        const verified = !busy && monitor.verified?.has(route)
        if (item?.enabled || (verified && monitor.monitors && !monitor.error)) return h(React.Fragment, null,
          h(MonitorControls, { ...parseModelKey(route), state: monitor, verified, item, busy, reasoningEffort, compact }),
          !verified && result?.verificationError && h('span', { style: { ...UI.detail, color: WARN } }, result.verificationError))
        let hint = item ? '重新识别后可恢复巡检' : ''
        if (busy) hint = '等待识别完成'
        else if (monitor.error) hint = '巡检状态未知，请重试'
        else if (!monitor.monitors) hint = '正在读取巡检状态…'
        else if (!monitor.verified) hint = MISSING_VERIFICATION
        else if (result?.verificationError) hint = result.verificationError
        else if (result?.decision === 'partial') hint = '样本不足，需重新识别'
        else if (result?.decision === 'scored') hint = '巡检资格未确认，请刷新路由'
        return h('div', { style: UI.detail }, hint, !compact && item?.changes.length > 0 && h(ChangeLog, { item }))
      }

      function StopMonitor({ state, item }) {
        const h = React.createElement
        const key = routeKey(item)
        const [confirm, setConfirm] = React.useState(false)
        if (!confirm) return h(Button, { style: UI.btnSmall, disabled: Boolean(state.pending), 'aria-label': `停止巡检 ${key}`,
          onClick: () => setConfirm(true) }, '停止巡检')
        return h('div', { role: 'alertdialog', 'aria-label': `确认停止 ${key}`, style: UI.controls,
          onKeyDown: e => { if (e.key === 'Escape') { e.stopPropagation(); setConfirm(false) } } },
          h('span', { style: UI.detail }, `停止 ${key} 的巡检？`),
          h(Button, { style: UI.btnSmall, autoFocus: true, onClick: () => setConfirm(false) }, '取消'),
          h(Button, { style: { ...UI.btnSmall, color: WARN }, disabled: Boolean(state.pending), onClick: () => {
            setConfirm(false)
            void monitorStore.save({ provider: item.provider, model: item.model, enabled: false })
          } }, '确认停止'))
      }

      function RecoveryWarning({ state, item, busy }) {
        if (!lostEligibility(state, item, busy)) return null
        return React.createElement('div', { role: 'alert', style: { ...UI.detail, color: WARN } },
          '仍在计费。停止或重启后无法自动恢复，需重新识别。')
      }

      function MonitorControls({ state, item, provider, model, reasoningEffort, verified, busy, compact = false, separateStop }) {
        const h = React.createElement
        const key = routeKey({ provider, model })
        const running = item?.enabled
        const original = running ? item.intervalSeconds : null
        const draft = state.draft?.key === key && state.draft.original === original ? state.draft.value : null
        const setDraft = value => state.setDraft(value === null ? null : { key, value, compact, original })
        const seconds = draft ?? item?.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS
        const intervalSeconds = Number(seconds)
        const valid = Number.isInteger(intervalSeconds) && intervalSeconds >= MIN_INTERVAL_SECONDS && intervalSeconds <= MAX_INTERVAL_SECONDS
        const action = running ? '修改间隔' : item ? '恢复巡检' : '设置巡检'
        const submit = running ? '保存间隔' : item ? '确认恢复' : '确认开启'
        const effort = item?.reasoningEffort ?? reasoningEffort
        const errorId = React.useId()
        const saving = state.pending === key
        const locked = !state.monitors || Boolean(state.pending) || Boolean(state.error)
        return h('div', { style: UI.detail },
          h('div', { style: UI.controls },
            running && h('span', { style: { color: item.error ? WARN : TEXT } }, `巡检中 · 每 ${item.intervalSeconds} 秒`),
            verified && (!running || !compact) && (draft === null || state.draft.compact !== compact) && h(Button, {
              style: UI.btnSmall, disabled: locked, 'aria-label': `${action} ${key}`,
              onClick: () => setDraft(String(seconds)),
            }, draft === null ? action : '继续设置'),
            running && !compact && !separateStop && h(StopMonitor, { state, item })),
          verified && draft !== null && state.draft.compact === compact && h('div', { role: 'group', 'aria-label': `${action} ${key}`, style: { display: 'grid', gap: 8 } },
              h('label', { style: { ...UI.controls, gap: 4 } }, '每', h('input', {
                type: 'number', min: MIN_INTERVAL_SECONDS, max: MAX_INTERVAL_SECONDS, step: 1, value: seconds,
                'aria-label': `${key} 巡检间隔（秒）`, 'aria-invalid': !valid, 'aria-describedby': !valid ? errorId : undefined,
                style: { ...UI.selectControl, width: 68 }, disabled: saving, onChange: e => setDraft(e.target.value),
              }), '秒检测一次'),
              valid ? h('strong', { style: { color: TEXT } }, `预计每天 ${Math.round(SECONDS_PER_DAY / intervalSeconds).toLocaleString('zh-CN')} 条请求`)
                : h('div', { id: errorId, role: 'alert' }, `请输入 ${MIN_INTERVAL_SECONDS}–${MAX_INTERVAL_SECONDS} 的整数`),
              item && !running && h('span', null, `思考等级：${REASONING_EFFORT_OPTIONS.find(option => option.value === effort)?.label ?? effort}`),
              h('span', null, running ? '保留样本和匹配记录，按新间隔继续计费。' : '优先沿用识别样本，无样本时立即检测。关闭页面仍持续计费。'),
              h('div', { style: UI.controls },
                h(Button, { style: UI.btnSmall, disabled: locked || !valid || intervalSeconds === original, 'aria-label': `${submit} ${key}`,
                  onClick: () => void monitorStore.save(running ? { provider, model, action: 'interval', intervalSeconds }
                    : { provider, model, enabled: true, intervalSeconds, reasoningEffort: effort }) },
                saving ? '保存中…' : submit),
                h(Button, { style: UI.btnSmall, disabled: saving, onClick: () => setDraft(null) }, '取消'))),
          running && !compact && h('div', null, `样本 ${item.count}/${CHALLENGE_COUNT} · ${item.lastAt ? formatTime(item.lastAt) : '等待首轮'}`,
            item.match && ` · 上次匹配 ${matchLabel(item.match)}`),
          running && item.error && h('div', { role: 'alert' }, `本轮失败：${item.error}`),
          h(RecoveryWarning, { state, item, busy }),
          !compact && item?.changes.length > 0 && h(ChangeLog, { item }))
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
        const session = React.useMemo(sessionFor, [])
        // 收起期间保留本轮结果，不订阅逐字输出。
        const running = React.useSyncExternalStore(session.subscribe, () => session.read().running)
        const rail = React.useRef(null), trigger = React.useRef(null)
        const { left, y, dx, events } = useMonitorDock(rail, () => setOpen(value => !value))
        React.useEffect(() => {
          if (returning.current) { returning.current = false; trigger.current?.focus() }
        }, [returning])
        const side = left ? 'left' : 'right'
        const identifying = [...running, ...(state.identifying ?? [])]
        const faults = active.filter(item => monitorFault(state, item, identifying)).length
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
        open ? label : active.length || null,
        open && h('span', { 'aria-hidden': true, style: { color: TEXT_SUB } }, '收起')),
        open && h('div', { style: { ...surface, visibility: dx == null ? 'visible' : 'hidden',
          [above ? 'bottom' : 'top']: `calc(${100 - available}% + ${inset}px)`,
          width: `min(336px, calc(100vw - ${2 * DOCK_GAP}px - env(safe-area-inset-left) - env(safe-area-inset-right)))`,
          maxHeight: `min(460px, calc(${available}% - ${DOCK_GAP}px))`, overflowY: 'auto', overscrollBehavior: 'contain',
          overflowWrap: 'anywhere', fontSize: 12, lineHeight: '18px', borderRadius: RADIUS_MD, padding: '0 12px' } },
        h(MonitorOverview, { state, active, onManage, trigger, session })))
      }

      const MonitorOverview = React.memo(function MonitorOverview({ state, active, onManage, trigger, session }) {
        const h = React.createElement
        const live = React.useSyncExternalStore(session.subscribe, session.read)
        const identify = useIdentify(session)
        const [confirm, setConfirm] = React.useState(null)
        const finishConfirm = () => { setConfirm(null); trigger.current?.focus() }
        const line = { ...UI.controls, gap: 4, justifyContent: 'space-between' }
        const link = { ...UI.btnSmall, border: 0, color: TEXT_SUB, padding: '0 4px' }
        const hide = () => {
          monitorStore.hideFloat(true)
          tools.toast.show('已在本页隐藏。巡检仍在运行，可从「巡检管理」恢复显示。')
        }
        return h(React.Fragment, null,
          (state.error || state.saveError) && h('div', { style: { padding: '8px 0' } }, h(MonitorFeedback, { state })),
          live.saveError && h('div', { role: 'alert', style: UI.warn }, live.saveError),
          active.map(item => {
            const key = routeKey(item)
            const run = live.runs.find(run => run.key === key)
            const busy = live.running.includes(key) || state.identifying?.includes(key)
            const result = run?.result
            const manual = result && summaryOf(run)
            // 断流或拒绝请求时只有本机时间，不能用宿主采样时间过滤本轮错误。
            const applied = result?.verified === true && !manual.failed
            const current = manual && (!applied || !item.lastAt || manual.at >= item.lastAt)
            const stop = () => { finishConfirm(); void monitorStore.save({ provider: item.provider, model: item.model, enabled: false }) }
            return h('section', { key, 'aria-label': key, style: { padding: '10px 0', borderBottom: `1px solid ${CARD_BORDER}` } },
              h('div', { style: line },
                h('strong', { style: { ...UI.code, flex: '1 1 140px', fontSize: 13 } }, key),
                h('span', { style: UI.detail }, `每 ${item.intervalSeconds} 秒`)),
              h('div', { style: { ...UI.detail, margin: '2px 0' } },
                item.lastAt && `${formatTime(item.lastAt)} · `, `样本 ${item.count}/${CHALLENGE_COUNT}`),
              item.match && !(current && applied) && h('div', null, `巡检：${matchLabel(item.match)}`),
              item.error && h('div', { role: 'alert', style: UI.warn }, item.error),
              h(RecoveryWarning, { state, item, busy }),
              current && h('div', { role: 'status', style: manual.failed ? UI.warn : null },
                result.decision === 'partial' ? `仅部分排名：${manual.verdict}` : `手动识别${manual.failed ? '' : '：'}${manual.verdict}`,
                !applied && !manual.failed && ` · ${result.verificationError || '样本未更新'}`),
              item.changes.length > 0 && h(ChangeLog, { item, showTime: true }),
              confirm === key ? h('div', { role: 'alertdialog', 'aria-label': `确认停止 ${key}` },
                h('p', { style: UI.notice }, `停止 ${key} 的巡检？`),
                h('div', { style: UI.controls },
                  h(Button, { style: UI.btnSmall, autoFocus: true, onClick: finishConfirm }, '取消'),
                  h('button', { type: 'button', disabled: Boolean(state.pending), style: { ...UI.btnSmall, background: WARN, color: 'var(--dsw-alias-bg-base)' }, onClick: stop }, '确认停止')))
                : h('div', { style: { ...line, marginTop: 6 } },
                  h('span', { style: UI.detail, role: 'status' }, busy
                     ? live.running.includes(key) ? `已完成 ${run.slots.filter(s => s.done).length}/${CHALLENGE_COUNT}` : '其他窗口识别中'
                     : `${CHALLENGE_COUNT} 题 · 按请求计费`),
                  h(Button, { style: { ...UI.btnSmall, marginLeft: 'auto' }, disabled: busy || Boolean(state.pending) || Boolean(state.error),
                    'aria-label': `立即识别 ${key}，${CHALLENGE_COUNT} 题，按请求计费`,
                    onClick: () => void identify([key], item.reasoningEffort) }, busy ? '识别中…' : '立即识别'),
                  h(Button, { style: link,
                    disabled: Boolean(state.pending), 'aria-label': `停止巡检 ${key}`, onClick: () => setConfirm(key) },
                  state.pending === key ? '停止中…' : '停止巡检')))
          }),
          active.length > 0 && h('div', { style: { ...line, padding: '4px 0' } },
            h(Button, { style: link, onClick: onManage }, '巡检管理'),
            !state.error && !state.saveError && h(Button, { style: link, onClick: hide, disabled: Boolean(state.pending) }, '本页隐藏')))
      })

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

      function useIdentify(session, history, setState) {
        return React.useCallback(async (keys, reasoningEffort) => {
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
              const last = newer(history?.[run.key], current.history[run.key])
              const { state: next, summary } = finalizeRun(current, run, result, last)
              if (result.builtAt) setState?.(prev => prev.builtAt === result.builtAt ? prev : { ...prev, builtAt: result.builtAt })
              session.publish(next)
              monitorStore.verification(run.key, result.verified)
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
        }, [session, history, setState])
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
        const identify = useIdentify(session, state.history, setState)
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
              h(Button, { style: UI.btnSmall, onClick: onClose, autoFocus: true }, '关闭')),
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
              onSelect: keys => setState(prev => ({ ...prev, selected: new Set(keys) })),
              onToggleAll: toggleAll,
              onRefresh: () => { void load(); void monitorStore.refresh() },
              onUpdateLibrary: updateLibrary,
              onReasoningEffortChange: setReasoningEffort,
            })),
          state.updating ? h('div', { style: UI.overlay, role: 'status' }, '正在更新参考库…') : null)
      }

      function FingerprintSlot({ provider, configured }) {
        const h = React.createElement
        const [open, setOpen] = React.useState(false)
        const anchor = React.useRef(null)
        const trigger = React.useRef(null)
        const name = provider?.displayName ?? provider?.provider
        React.useLayoutEffect(() => {
          const slot = anchor.current
          if (!slot) return
          // 卡片插槽在标题下方，操作组没有独立插槽。仅在本卡内挂载和清理按钮。
          const actions = slot.closest('li')?.querySelector(':scope > [class*="rowHead"] > [class*="rowActions"]')
          const button = document.createElement('button')
          button.type = 'button'
          button.textContent = '指纹检测'
          button.title = '识别、对比模型或设置定时巡检'
          button.setAttribute('data-dsh-llm-pi-gateway-fingerprint', '')
          button.setAttribute('aria-haspopup', 'dialog')
          button.setAttribute('aria-label', `指纹检测 ${name}`)
          const edit = actions?.querySelector('button[class*="secondaryButton"]')
          if (edit) button.className = edit.className
          else Object.assign(button.style, { ...UI.btnSmall, height: `${UI.btnSmall.height}px`, fontSize: `${UI.btnSmall.fontSize}px` })
          const shrink = actions?.style.flexShrink
          const identity = actions?.previousElementSibling
          const wrap = identity?.style.overflowWrap
          if (identity) identity.style.overflowWrap = 'anywhere'
          if (actions) actions.style.flexShrink = '0'
          button.style.whiteSpace = 'nowrap'
          button.onclick = () => setOpen(true)
          trigger.current = button
          const target = actions ?? slot
          target.prepend(button)
          return () => {
            if (identity) identity.style.overflowWrap = wrap
            if (actions) actions.style.flexShrink = shrink
            button.remove()
            trigger.current = null
          }
        }, [configured, provider?.provider, name])
        if (!configured || !provider?.provider) return null
        return h(React.Fragment, null,
          h('span', { ref: anchor, style: { display: 'contents' } }),
          open && h(FingerprintModal, { provider, onClose: () => { setOpen(false); trigger.current?.focus() } }))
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
        },
      }
    },
  })
}
