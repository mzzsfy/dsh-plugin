window.__ModuleLoader__.load({
  id: '@mzzsfy/dsh-shared-terminal',
  factory(require) {
    const React = require('react')
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    const h = React.createElement
    const parse = (text) => { try { return JSON.parse(text) } catch { return undefined } }

    const NS = 'dsh-shared-terminal'
    const zh = {
      'title': '终端',
      'preparing': '准备终端操作',
      'running': '执行中',
      'error': '失败',
      'action.open': '打开终端',
      'action.close': '关闭终端',
      'action.read': '读取屏幕',
      'action.write': '写入终端',
      'action.list': '列出终端',
      'action.wait': '等待屏幕文本',
      'unit.lines': '行',
      'unit.terminals': '个终端',
      'badge.truncated': '已截断',
      'badge.submitted': '已提交',
      'badge.attached': '已连接',
      'badge.detached': '未连接',
      'badge.found': '已出现',
      'badge.timeout': '超时',
      'badge.exited': '已退出',
      'badge.skipped': '已跳过',
      'action.skipWait': '跳过等待',
      'label.terminal': '终端 ID',
      'label.screen': '屏幕',
      'label.input': '输入',
      'label.result': '结果',
      'label.size': '尺寸',
      'label.shell': 'Shell',
      'hint.blankScreen': '（屏幕底部为空白行）',
    }
    const en = {
      'title': 'Terminal',
      'preparing': 'Preparing terminal action',
      'running': 'Running',
      'error': 'Failed',
      'action.open': 'Open terminal',
      'action.close': 'Close terminal',
      'action.read': 'Read screen',
      'action.write': 'Write terminal',
      'action.list': 'List terminals',
      'action.wait': 'Wait for screen text',
      'unit.lines': 'lines',
      'unit.terminals': 'terminal(s)',
      'badge.truncated': 'truncated',
      'badge.submitted': 'submitted',
      'badge.attached': 'attached',
      'badge.detached': 'not attached',
      'badge.found': 'found',
      'badge.timeout': 'timeout',
      'badge.exited': 'exited',
      'badge.skipped': 'skipped',
      'action.skipWait': 'Skip wait',
      'label.terminal': 'Terminal ID',
      'label.screen': 'Screen',
      'label.input': 'Input',
      'label.result': 'Result',
      'label.size': 'Size',
      'label.shell': 'Shell',
      'hint.blankScreen': '(blank lines at bottom of screen)',
    }

    // 视觉令牌层(L3 注入类):色、边框、圆角、阴影一律经 --stv-* 引宿主语义别名,规则内不写裸色
    // 与 var() fallback;令牌在行根与侧栏终端容器两处声明,后者承载宿主状态条的覆盖规则。
    // 行壳与官方 BashRow 同尺(13/24),徽标/标签 11,IO 卡正文按宿主代码块小号(11/16),
    // 因工具行与官方工具行在同一列表混排,尺度必须逐像素对齐而不是按紧凑档。
    const CSS = [
      '.stv,[data-sidebar-terminal]{',
      '  --stv-text:var(--dsw-alias-label-primary); --stv-text-sub:var(--dsw-alias-label-secondary);',
      '  --stv-text-dim:var(--dsw-alias-label-tertiary); --stv-sep:var(--dsw-alias-label-caption);',
      '  --stv-danger:var(--dsw-alias-state-error-primary);',
      '  --stv-bg:var(--dsw-alias-bg-layer-1); --stv-bg-muted:var(--dsw-alias-bg-module-platform);',
      '  --stv-code-bg:var(--dsw-alias-markdown-code-block);',
      '  --stv-border:var(--dsw-alias-border-l2); --stv-border-soft:var(--dsw-alias-border-l1); --stv-border-strong:var(--dsw-alias-border-l3);',
      '  --stv-hover:var(--dsw-alias-interactive-bg-hover); --stv-focus:var(--dsw-alias-state-business-primary);',
      '  --stv-shadow:var(--dsw-shadow-lv3);',
      '  --stv-radius-sm:var(--dsw-radius-sm); --stv-radius-md:var(--dsw-radius-md);',
      '  --stv-font-sm:11px; --stv-line-code:16px;',
      '  --stv-font-row:13px; --stv-line-row:24px;',
      '  --stv-font-pill:12px; --stv-line-pill:18px; }',
      '.stv{font-size:var(--stv-font-row);line-height:var(--stv-line-row);color:var(--stv-text-sub)}',
      '.stv-row{display:flex;align-items:center;min-height:24px}',
      '.stv-row[data-expandable]{cursor:pointer;user-select:none}',
      '.stv-row:focus-visible{outline:2px solid var(--stv-focus);outline-offset:2px;border-radius:var(--stv-radius-sm)}',
      '.stv-leading{display:flex;align-items:center;gap:4px;flex:none;margin-right:8px;color:var(--stv-text-dim)}',
      '.stv-iconIdle{display:inline-flex}',
      '.stv-chevron{opacity:.55}',
      '.stv-row[data-expandable]:hover .stv-chevron{opacity:1}',
      '.stv-visuallyHidden{clip:rect(0 0 0 0);white-space:nowrap;width:1px;height:1px;position:absolute;overflow:hidden}',
      '.stv-title{font-weight:400}',
      '.stv-sep{background:var(--stv-sep);border-radius:50%;flex:none;width:2px;height:2px;margin:0 8px}',
      '.stv-summary{text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:auto;overflow:hidden}',
      '.stv-summary[data-error]{color:var(--stv-danger)}',
      '.stv-badge{display:inline-flex;align-items:center;flex:none;white-space:nowrap;margin-left:8px;padding:0 8px;min-height:20px;',
      '  border-radius:999px;background:var(--stv-bg-muted);color:var(--stv-text-sub);font-size:var(--stv-font-sm);line-height:var(--stv-line-code)}',
      '.stv-badge[role="alert"]{background:color-mix(in srgb,var(--stv-danger) 10%,transparent);color:var(--stv-danger)}',
      '.stv-openBtn{flex:none;display:inline-flex;align-items:center;margin-left:8px;min-height:24px;padding:0 8px;',
      '  border:1px solid var(--stv-border-strong);border-radius:var(--stv-radius-sm);background:transparent;color:var(--stv-text-sub);',
      '  cursor:pointer;font-family:inherit;font-size:var(--stv-font-sm);line-height:var(--stv-line-code);',
      '  transition:background .15s,color .15s,border-color .15s}',
      '.stv-openBtn:hover{background:var(--stv-hover);color:var(--stv-text)}',
      '.stv-openBtn:focus-visible{outline:2px solid var(--stv-focus);outline-offset:2px}',
      '.stv-bodyWrap{display:flex;flex-direction:column}',
      '.stv-ioCard{border:.5px solid var(--stv-border-soft);border-radius:var(--stv-radius-md);background:var(--stv-code-bg);',
      '  display:flex;flex-direction:column;margin:4px 0 4px 4px;overflow:hidden}',
      '.stv-ioSection{display:flex;flex-direction:column;gap:4px;padding:12px 16px;max-height:224px;overflow-y:auto}',
      '.stv-ioLabel{color:var(--stv-text-dim);align-self:start;font-size:var(--stv-font-sm);line-height:var(--stv-line-code)}',
      '.stv-ioText{white-space:pre-wrap;word-break:break-word;min-width:0;margin:0;color:var(--stv-text-sub);',
      '  font-family:var(--ds-font-family-code);font-size:var(--stv-font-sm);line-height:var(--stv-line-code)}',
      '.stv-ioDivider{background:var(--stv-border);flex:none;height:.5px}',
      '.stv-termRow{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.stv-termRow > .stv-badge{margin-left:0}',
      '.stv-termTitle{font-weight:500;color:var(--stv-text)}',
      '.stv-termState{color:var(--stv-text-sub)}',
      '.stv-termId{font-family:var(--ds-font-family-code);font-size:var(--stv-font-sm);color:var(--stv-text-dim)}',
      // 只读/退出提示浮在终端上:它若占布局高度,只读态会把终端压矮一行,底部随之外裁。
      // 只在终端已渲染时浮起,空态(新建终端/不存在)没有 .xterm 撑高,绝对定位会让容器塌陷
      '[data-sidebar-terminal]{position:relative}',
      '[data-sidebar-terminal]:has(.xterm) > [role="status"]{position:absolute;top:8px;right:8px;z-index:5;width:auto;max-width:calc(100% - 16px);max-height:50%;margin:0;padding:2px 8px;border-radius:999px;display:flex;align-items:center;gap:8px;overflow:auto;background:color-mix(in srgb,var(--stv-bg) 92%,transparent);box-shadow:var(--stv-shadow);font-size:var(--stv-font-pill);line-height:var(--stv-line-pill)}',
    ].join('\n')

    // ── 模型派生:argsRaw + content JSON → 行模型 ────────────────────────
    function shortId(id) {
      const text = String(id ?? '')
      return text.length <= 8 ? text : text.slice(0, 8)
    }

    function firstLine(text) {
      const line = String(text ?? '').split('\n').find((line) => line.trim() !== '')
      return line ?? ''
    }

    function actionKey(action) {
      return ['open', 'close', 'read', 'write', 'list', 'wait'].includes(action) ? `action.${action}` : undefined
    }

    const WAIT_KINDS = ['found', 'timeout', 'exited', 'skipped']

    function cardModel(block, phase, t) {
      const settled = phase === 'result'
      if (!settled) {
        const args = parse(block.argsRaw)
        const waiting = actionKey(args?.action) === 'action.wait' && typeof args?.text === 'string' && args.text !== ''
        return {
          state: 'running',
          title: t(actionKey(args?.action) ?? 'title'),
          summary: waiting ? args.text : undefined,
          waiting: waiting && typeof args?.terminal_id === 'string' && args.terminal_id !== '',
          sections: [],
          badges: [],
        }
      }
      const raw = (block.content ?? []).filter((item) => item.type === 'text').map((item) => item.text).join('')
      const args = parse(block.call?.argsRaw)
      const result = parse(raw)
      if (block.isError === true || result?.ok === false) {
        const code = result?.error?.code ?? block.error?.code ?? block.error?.name
        const message = result?.error?.message ?? firstLine(raw)
        return {
          state: 'error',
          title: t(actionKey(args?.action) ?? 'title'),
          summary: [code, message].filter(Boolean).join(' '),
          sections: raw === '' ? [] : [{ label: t('label.result'), text: raw }],
          badges: [],
          waiting: false,
        }
      }
      if (args === undefined || result === undefined || typeof actionKey(args.action) !== 'string' || result.ok !== true) {
        return { state: 'done', title: t('title'), summary: firstLine(raw), sections: raw === '' ? [] : [{ label: t('label.result'), text: raw }], badges: [], waiting: false }
      }
      const action = args.action
      const badges = []
      const sections = []
      // 折叠行 = title · summary;summary 只放参数/结果新信息,不重复动作名
      let summary = ''
      if (action === 'read') {
        summary = `${result.lines} ${t('unit.lines')}`
        if (result.truncated === true) badges.push(t('badge.truncated'))
        const screen = result.text ?? ''
        sections.push({ label: t('label.screen'), text: screen.trim() === '' ? t('hint.blankScreen') : screen })
      } else if (action === 'list') {
        const terminals = Array.isArray(result.terminals) ? result.terminals : []
        summary = `${terminals.length} ${t('unit.terminals')}`
        sections.push({
          label: t('action.list'),
          list: terminals.map((item) => ({
            title: item.title ?? '',
            state: item.state ?? '',
            attached: item.attached === true,
            id: shortId(item.id),
          })),
        })
      } else if (action === 'write') {
        if (args.submit === true) badges.push(t('badge.submitted'))
        if (typeof args.text === 'string' && args.text !== '') sections.push({ label: t('label.input'), text: args.text })
      } else if (action === 'wait') {
        if (typeof args.text === 'string' && args.text !== '') summary = args.text
        if (WAIT_KINDS.includes(result.kind)) badges.push(t(`badge.${result.kind}`))
        const screen = result.text ?? ''
        sections.push({ label: t('label.screen'), text: screen.trim() === '' ? t('hint.blankScreen') : screen })
      } else if (action === 'open') {
        summary = shortId(result.terminal_id)
        sections.push({ label: t('label.terminal'), text: shortId(result.terminal_id) })
        if (typeof args.cols === 'number' && typeof args.rows === 'number') sections.push({ label: t('label.size'), text: `${args.cols}×${args.rows}` })
        if (typeof args.shell_path === 'string' && args.shell_path !== '') sections.push({ label: t('label.shell'), text: args.shell_path })
      } else if (action === 'close') {
        summary = shortId(args.terminal_id)
        sections.push({ label: t('label.terminal'), text: shortId(args.terminal_id) })
      }
      return { state: 'done', title: t(`action.${action}`), summary, sections, badges, waiting: false }
    }

    // ── 行组件(官方 BashRow 同构) ───────────────────────────────────────
    // hooks 恒序:所有 hooks 先于分支渲染执行
    function TerminalToolRow(props) {
      const block = props.block
      const settled = props.phase === 'result'
      const model = cardModel(block, props.phase, props.t ?? (() => ''))
      const [open, setOpen] = React.useState(false)
      const [error, setError] = React.useState('')
      const lifetime = React.useRef(null)
      const args = parse(settled ? block.call?.argsRaw : block.argsRaw)
      const raw = settled ? (block.content ?? []).filter((item) => item.type === 'text').map((item) => item.text).join('') : ''
      const result = parse(raw)
      const terminalId = settled && !block.isError && result?.ok === true && typeof result.terminal_id === 'string' ? result.terminal_id : undefined
      const canOpen = args?.action === 'open' && terminalId !== undefined && typeof props.sessionId === 'string'
      // 自动打开面板是工具结果的副作用,不是用户操作:宿主终端面板的 view 在可见且可写时
      // 会自己 focus() 抢走聊天输入焦点;打开前挂守卫,等它晚到的 focusin 再还回原焦点。
      const navigate = (signal = lifetime.current?.signal, restore = false) => {
        const previous = restore && typeof document !== 'undefined' ? document.activeElement : undefined
        const stopGuard = restore ? restoreFocus(previous) : () => {}
        const open = () => props.openTerminal(sessionIdOf(props), terminalId, () => signal !== undefined && !signal.aborted)
        return open()
          .then((opened) => { if (!opened) stopGuard(); return opened })
          .catch((cause) => {
            stopGuard()
            if (signal && !signal.aborted) setError(String(cause?.message ?? cause))
          })
      }
      // wait 手动打断:POST 宿主 skip 路由,abort 同键全部 pending wait(结果以 skipped 落卡)
      const canSkip = model.waiting === true && typeof props.sessionId === 'string' && typeof args?.terminal_id === 'string'
      const skipWait = async () => {
        try {
          const response = await fetch('/api/shared-terminal/wait/skip', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: props.sessionId, terminalId: args.terminal_id }),
          })
          if (!response.ok) throw new Error('HTTP ' + response.status)
        } catch (cause) {
          const signal = lifetime.current?.signal
          if (signal && !signal.aborted) setError(String(cause?.message ?? cause))
        }
      }
      React.useEffect(() => {
        const controller = new AbortController()
        lifetime.current = controller
        const key = `${props.sessionId}:${terminalId}`
        if (canOpen && !openedTerminals.has(key)) {
          void navigate(controller.signal, true).then((opened) => { if (opened) rememberOpened(key) })
        }
        return () => controller.abort()
      }, [canOpen, terminalId, props.sessionId, props.callId])

      if (props.phase === 'preparing') {
        return h('div', { className: 'stv', 'data-tool': 'terminal', 'data-state': 'preparing' },
          h('div', { className: 'stv-row' },
            h('span', { className: 'stv-leading' }, h(primitives.IconCodeOutlineRegular, { size: 14 })),
            h(primitives.TextShimmer, { active: true }, h('span', { className: 'stv-title' }, props.t ? props.t('preparing') : '')),
          ),
        )
      }

      const expandable = model.sections.length > 0
      const expanded = open && expandable
      const statusText = model.state === 'running' ? props.t?.('running') : model.state === 'error' ? props.t?.('error') : null
      // 官方 BashRow leading 同构:icon + chevron(展开 Up/折叠 Down),不可展开仅 icon
      const leading = expandable
        ? [
            h('span', { key: 'icon', className: 'stv-iconIdle' }, h(primitives.IconCodeOutlineRegular, { size: 14 })),
            h(expanded ? primitives.IconChevronUpOutlineRegular : primitives.IconChevronDownOutlineRegular, { key: 'chevron', className: 'stv-chevron' }),
          ]
        : h('span', { className: 'stv-iconIdle' }, h(primitives.IconCodeOutlineRegular, { size: 14 }))
      const toggleFromKeyboard = (event) => {
        if (!expandable || (event.key !== 'Enter' && event.key !== ' ')) return
        event.preventDefault()
        setOpen((value) => !value)
      }
      return h('div', { className: 'stv', 'data-tool': 'terminal' },
        h('div', {
          className: 'stv-row',
          'data-state': model.state,
          'data-expandable': expandable || undefined,
          role: expandable ? 'button' : undefined,
          tabIndex: expandable ? 0 : undefined,
          'aria-expanded': expandable ? expanded : undefined,
          onClick: expandable ? () => setOpen((value) => !value) : undefined,
          onKeyDown: expandable ? toggleFromKeyboard : undefined,
        },
          h('span', { className: 'stv-leading' }, leading),
          statusText !== null && statusText !== undefined ? h('span', { className: 'stv-visuallyHidden' }, statusText) : null,
          h(primitives.TextShimmer, { active: model.state === 'running' },
            h('span', { className: 'stv-title' }, model.title),
            (model.state === 'running' || model.summary !== '') && h('span', { className: 'stv-sep', 'data-shimmer-decoration': true, 'aria-hidden': true }),
            h('span', { className: 'stv-summary', 'data-error': model.state === 'error' || undefined }, model.waiting ? model.summary : model.state === 'running' ? props.t?.('running') : model.summary),
          ),
          model.badges.map((badge) => h('span', { key: badge, className: 'stv-badge' }, badge)),
          canSkip ? h('button', { type: 'button', className: 'stv-openBtn', onClick: () => { void skipWait() } }, props.t?.('action.skipWait') ?? '') : null,
          canOpen ? h('button', { type: 'button', className: 'stv-openBtn', onClick: () => navigate() }, props.t?.('action.open') ?? '') : null,
          error !== '' ? h('span', { className: 'stv-badge', role: 'alert' }, error) : null,
        ),
        expanded ? h('div', { className: 'stv-bodyWrap' },
          h('div', { className: 'stv-ioCard' },
            model.sections.map((section, index) => [
              index > 0 ? h('span', { key: `d${index}`, className: 'stv-ioDivider', 'aria-hidden': true }) : null,
              h('section', { key: section.label, className: 'stv-ioSection', 'aria-label': section.label },
                h('span', { className: 'stv-ioLabel' }, section.label),
                section.list !== undefined
                  ? section.list.map((item) => h('div', { key: item.id, className: 'stv-termRow' },
                      h('span', { className: 'stv-termTitle' }, item.title),
                      h('span', { className: 'stv-termState' }, item.state),
                      h('span', { className: 'stv-badge' }, item.attached ? props.t?.('badge.attached') : props.t?.('badge.detached')),
                      h('span', { className: 'stv-termId' }, item.id),
                    ))
                  : h('pre', { className: 'stv-ioText' }, section.text),
              ),
            ]),
          ),
        ) : null,
      )
    }

    function sessionIdOf(props) {
      return typeof props.sessionId === 'string' ? props.sessionId : undefined
    }

    // 按 terminal 去重:同一次对话里 open 结果会被多次渲染(刷新、切会话、重挂载),
    // 只在页面生命周期内记会随刷新清零,重复导航在宿主侧就会叠出多个面板。
    // sessionStorage 跟随标签页存活:刷新后布局自行恢复面板,不再逐卡导航。
    const OPENED_STORAGE_KEY = 'dsh-shared-terminal.opened.v1'
    const readOpened = () => {
      try { return new Set(JSON.parse(sessionStorage.getItem(OPENED_STORAGE_KEY) ?? '[]')) } catch { return new Set() }
    }
    const openedTerminals = readOpened()
    const rememberOpened = (key) => {
      openedTerminals.add(key)
      try { sessionStorage.setItem(OPENED_STORAGE_KEY, JSON.stringify([...openedTerminals].slice(-256))) } catch { }
    }

    // 终端面板地址按 terminalId 固定:宿主 terminal 类型是多实例,openTabIn 每次新建随机
    // contentId;固定地址才能让 openResourceIn 按 contentId 复用到同一面板。
    // 一个终端一个面板:改导航参数不会重建 xterm 实例,复用别人的面板会看错终端。
    const panelAddress = (terminalId) => `dsh-resource://dsh-shared-terminal/panel/${terminalId}`

    // ── 只读终端自愈 ─────────────────────────────────────────────────────
    // 宿主在附着结束时只清 controller,不把 writable 交还 UI(宿主按 controller===follower 判定);
    // UI 只读时跳过 fitScreen,窗口或侧栏变矮后底部被 overflow:hidden 裁掉且不可滚。
    // 无控制者时点宿主「接管输入」,UI 重新附着后由宿主自己按容器重算几何。
    const HEAL_INTERVAL_MS = 2 * 1000
    const HEAL_COOLDOWN_MS = 5 * 1000
    const HEAL_OVERFLOW_PX = 2
    const HEAL_SESSIONS_MAX = 64
    const RECLAIM_RETRY_MS = 2 * 1000
    const FOCUS_RESTORE_WINDOW_MS = 10 * 1000
    const FOCUS_GESTURE_MS = 500
    // 查询不能拖住巡检:挂起的请求会让后续轮次被 running 守卫全部跳过
    const HEAL_QUERY_TIMEOUT_MS = 3 * 1000

    // 只读状态栏会把 .xterm 挤矮,那部分不算内容溢出:否则每次 AI 写完都会白抢一次控制权
    // 内容仍可滚动时也不算被裁:裁掉的只是视口外的 scrollback,用户能滚回去
    // overflow:hidden 的视口只能编程滚动,用户滚不动,仍按被裁处理
    const overflowScrollable = (viewport) => {
      if (typeof getComputedStyle !== 'function') return true
      try { return getComputedStyle(viewport).overflowY !== 'hidden' } catch { return true }
    }
    const clipped = (root) => {
      const content = root.querySelector('.xterm-screen')?.getBoundingClientRect()
      const box = root.querySelector('.xterm')?.getBoundingClientRect()
      if (content === undefined || box === undefined) return false
      const viewport = root.querySelector('.xterm-viewport')
      const scrollable = viewport !== null && viewport !== undefined
        && viewport.clientHeight > 0
        && viewport.scrollHeight > viewport.clientHeight + HEAL_OVERFLOW_PX
        && overflowScrollable(viewport)
      if (scrollable) return false
      const status = root.querySelector('[role="status"]')?.getBoundingClientRect().height ?? 0
      return content.height - box.height - status > HEAL_OVERFLOW_PX || content.width - box.width > HEAL_OVERFLOW_PX
    }

    // Better Sidebar 的底部终端也渲染 xterm,但不带宿主的 data-sidebar-terminal 标记
    const inTerminal = (el) => typeof el?.closest === 'function'
      && el.closest('[data-sidebar-terminal], [data-dsh-bottom-terminal], .xterm') !== null

    // 接管的副作用是宿主把焦点拉到终端;用户原本在别处时,下一帧把焦点还回去
    const restoreFocus = (previous) => {
      if (previous === null || previous === undefined || previous.isConnected === false || inTerminal(previous)) return () => {}
      if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return () => {}
      let stopped = false
      let lastOutside = previous
      let timer
      const stop = () => {
        if (stopped) return
        stopped = true
        document.removeEventListener('focusin', onFocus, true)
        document.removeEventListener('pointerdown', onPointer, true)
        document.removeEventListener('keydown', onKeyDown, true)
        clearTimeout(timer)
      }
      const restore = () => {
        if (stopped) return
        if (!inTerminal(document.activeElement)) return
        if (lastOutside.isConnected === false) return stop()
        lastOutside.focus?.({ preventScroll: true })
        // 原焦点是 body 这类不可聚焦元素时 focus() 无效,至少把焦点从终端移开
        if (inTerminal(document.activeElement)) document.activeElement.blur?.()
        stop()
      }
      const onFocus = (event) => {
        if (inTerminal(event.target)) return restore()
        if (event.target?.isConnected !== false) lastOutside = event.target
      }
      const onPointer = (event) => { if (inTerminal(event.target)) stop() }
      const onKeyDown = (event) => {
        if (inTerminal(event.target)) stop()
        else if (event.target?.isConnected !== false) lastOutside = event.target
      }
      document.addEventListener('focusin', onFocus, true)
      document.addEventListener('pointerdown', onPointer, true)
      document.addEventListener('keydown', onKeyDown, true)
      timer = setTimeout(stop, FOCUS_RESTORE_WINDOW_MS)
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore)
      else restore()
      return stop
    }

    // 宿主/Terminal 在状态变化后会用 useEffect 调 xterm 隐藏 textarea 的 focus(),焦点会被抢走。
    // 除用户自己点/敲终端(pointerdown/keydown 命中终端,短窗口内放行)外,一律吞掉这次程序化聚焦;
    // 焦点不再先被抢走再还回来,而是从一开始就不移动。
    const installTerminalFocusGuard = () => {
      const proto = typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement.prototype : undefined
      const canPatch = proto !== undefined && typeof proto.focus === 'function'
        && typeof document !== 'undefined' && typeof document.addEventListener === 'function'
      if (!canPatch) return () => {}
      const original = proto.focus
      let allowedUntil = 0
      const now = () => (typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : Date.now()
      const onGesture = (event) => { if (inTerminal(event.target)) allowedUntil = now() + FOCUS_GESTURE_MS }
      const patched = function (...args) {
        if (typeof this?.classList?.contains === 'function' && this.classList.contains('xterm-helper-textarea')
          && !inTerminal(document.activeElement) && now() > allowedUntil) return
        return original.apply(this, args)
      }
      proto.focus = patched
      document.addEventListener('pointerdown', onGesture, true)
      document.addEventListener('keydown', onGesture, true)
      return () => {
        document.removeEventListener('pointerdown', onGesture, true)
        document.removeEventListener('keydown', onGesture, true)
        if (proto.focus === patched) proto.focus = original
      }
    }

    // 状态栏按钮随终端状态变化:退出态是「新建终端」,按位置取会误建终端
    const TAKEOVER_LABELS = ['接管输入', 'take control']

    const takeoverButton = (root) => {
      const button = root.querySelector('[role="status"]')?.querySelector('button')
      const label = (button?.textContent ?? '').trim().toLowerCase()
      return TAKEOVER_LABELS.some((text) => label.includes(text)) ? button : undefined
    }

    // 隐藏 tab 没有几何;屏上 Session 才渲染终端面板,附着力按 mounted 判断即可
    const visibleRoot = (root) => {
      const rect = root.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }

    // 查询失败按"仍在附着"处理:宁可不自愈,也不抢走 AI 的写入
    const pumpAttached = async (sessionId, lifecycle) => {
      const timeout = AbortSignal.timeout(HEAL_QUERY_TIMEOUT_MS)
      const signal = lifecycle === undefined
        ? timeout
        : (typeof AbortSignal.any === 'function' ? AbortSignal.any([lifecycle, timeout]) : lifecycle)
      const response = await fetch('/api/shared-terminal/pump', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
        signal,
      })
      if (!response.ok) return true
      const state = await response.json()
      return state?.attached !== false
    }

    // 宿主只读态不会因为泵释放自动归还 writable:UI 的 view 会一直停在只读,
    // 几何不重算、底部被裁,且 Better Sidebar 底部终端根本没有「接管输入」按钮。
    // 记录每个终端 view 的 writable 转换,确认是被插件泵挤掉后在泵释放时直接 connect() 抢回。
    function createViewTracker() {
      const tracked = new Map()
      const lifecycle = new AbortController()
      let stopped = false
      const keyOf = (sessionId, key) => `${sessionId}\u0000${String(key)}`
      const note = (sessionId, key, view) => {
        if (stopped || view === null || typeof view !== 'object' || typeof view.state?.getSnapshot !== 'function') return view
        const id = keyOf(sessionId, key)
        const existing = tracked.get(id)
        if (existing?.view === view) return view
        existing?.unsubscribe?.()
        const entry = {
          sessionId,
          view,
          displaced: false,
          verifyToken: undefined,
          checking: false,
          attemptedAt: 0,
          previousWritable: view.state.getSnapshot()?.writable === true,
          unsubscribe: undefined,
        }
        if (typeof view.state.subscribe === 'function') {
          entry.unsubscribe = view.state.subscribe(() => {
            if (stopped) return
            const state = view.state.getSnapshot()
            const writable = state?.writable === true
            if (entry.previousWritable === true && !writable && state?.phase === 'connected' && state?.info?.state === 'running') {
              // 先确认是插件的泵拿走了控制权,而不是另一个窗口接管;确认前不抢回
              const token = {}
              entry.verifyToken = token
              pumpAttached(sessionId, lifecycle.signal).then((attached) => {
                if (stopped || entry.verifyToken !== token) return
                entry.displaced = attached === true
              }).catch(() => { if (entry.verifyToken === token) entry.displaced = false })
            }
            if (writable) { entry.displaced = false; entry.verifyToken = undefined }
            entry.previousWritable = writable
          })
        }
        tracked.set(id, entry)
        return view
      }
      const reclaim = async () => {
        if (stopped) return
        for (const entry of tracked.values()) {
          if (!entry.displaced || entry.checking) continue
          const state = entry.view.state.getSnapshot()
          if (state?.writable === true) { entry.displaced = false; continue }
          if (state?.phase !== 'connected' || state?.info?.state !== 'running') continue
          if (typeof entry.view.connect !== 'function') continue
          if (Date.now() - entry.attemptedAt < RECLAIM_RETRY_MS) continue
          entry.checking = true
          try {
            if (await pumpAttached(entry.sessionId, lifecycle.signal)) continue
            if (stopped) return
            const current = entry.view.state.getSnapshot()
            if (!entry.displaced || current?.writable === true || current?.phase !== 'connected' || current?.info?.state !== 'running') continue
            entry.attemptedAt = Date.now()
            const previous = typeof document === 'undefined' ? undefined : document.activeElement
            entry.view.connect()
            restoreFocus(previous)
          } catch {
            // 重附着失败留给下一个 tick 重试
          } finally {
            entry.checking = false
          }
        }
      }
      const dispose = () => {
        stopped = true
        lifecycle.abort()
        for (const entry of tracked.values()) entry.unsubscribe?.()
        tracked.clear()
      }
      // 同一页面里已有可写视图时,DOM 自愈不得再点击接管,否则两个视图会互抢控制权
      const hasWritable = () => {
        for (const entry of tracked.values()) {
          if (entry.view.state.getSnapshot()?.writable === true) return true
        }
        return false
      }
      return { note, reclaim, hasWritable, dispose }
    }

    function healReadOnly(ctx, tracker) {
      if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function' || typeof setInterval !== 'function') return () => {}
      const healed = new Map()
      const lifecycle = typeof AbortController === 'function' ? new AbortController() : undefined
      let stopped = false
      let running = false
      // 只保留最近的上限条:重新插入以刷新顺序,超限时淘汰最旧的一条
      const remember = (sessionId, at) => {
        healed.delete(sessionId)
        healed.set(sessionId, at)
        while (healed.size > HEAL_SESSIONS_MAX) healed.delete(healed.keys().next().value)
      }
      // 每轮重扫 DOM:宿主 tab 可随时增删,缓存 root 会拿到已卸载的节点
      const tick = async () => {
        if (stopped || running || document.hidden === true) return
        // 多窗口同时打开同一终端时,只有前台窗口可以自动接管:否则两个可写视图会互相
        // 点击「接管输入」/connect() 反复抢控制权,几何和焦点跟着来回跳
        if (typeof document.hasFocus === 'function' && document.hasFocus() === false) return
        running = true
        try {
          const someoneWritable = tracker?.hasWritable?.() === true
          for (const root of document.querySelectorAll('[data-sidebar-terminal]')) {
            if (someoneWritable) break
            const button = takeoverButton(root)
            if (button === undefined || !visibleRoot(root) || !clipped(root)) continue
            const sessionId = ctx.sidebarRight.mounted?.getSnapshot()
            if (typeof sessionId !== 'string' || healed.get(sessionId) > Date.now() - HEAL_COOLDOWN_MS) continue
            // 泵附着中不抢控制权:那会让 AI 的下一次写入落空
            if (await pumpAttached(sessionId, lifecycle?.signal)) continue
            // 卸载/换代后迟到的查询结果不得再点宿主按钮
            if (stopped) return
            // 等待期间 tab 可能被卸载、状态栏按钮可能被替换、几何可能已恢复
            if (root.isConnected === false || !clipped(root)) continue
            const fresh = takeoverButton(root)
            if (fresh === undefined) continue
            remember(sessionId, Date.now())
            const previous = document.activeElement
            fresh.click()
            restoreFocus(previous)
          }
          await tracker.reclaim()
        } catch {
          // 自愈是宿主行为的兜底,失败不得影响渲染
        } finally {
          running = false
        }
      }
      const timer = setInterval(tick, HEAL_INTERVAL_MS)
      return () => {
        stopped = true
        lifecycle?.abort()
        clearInterval(timer)
      }
    }

    return {
      inject: ['remote', 'remote.terminal', 'slots', 'sidebarRight', 'webTerminals', 'locale'],
      apply(ctx) {
        const viewTracker = createViewTracker()
        ctx.effect(() => installTerminalFocusGuard(), 'shared-terminal terminal focus guard')
        // Session terminal 复用:同一官方 sidebar xterm,用户可输入并查看当前屏幕。
        // 宿主的 terminal tab 是 multiple 类型:openTabIn 每次生成新随机 contentId 并新建 tab,
        // 于是每次重渲染(刷新、切会话)都多出一个指向同一终端的窗口,越用越卡。
        // 按 terminalId 固定地址走 openResourceIn,同一终端永远命中同一面板。
        const PANEL_PREFIX = 'dsh-resource://dsh-shared-terminal/panel/'
        const settlePanel = (sessionId, address, terminalId) => {
          const tab = ctx.sidebarRight.openTabs?.getSnapshot().find((item) => item.sessionId === sessionId && item.contentId === address)
          if (tab !== undefined) ctx.sidebarRight.tabDomain?.navigate(sessionId, tab.tabId, { address, params: { terminalId } })
        }
        // 面板首帧从导航记录取 contentId/terminalId,而记录由 openContent 回执写入,回执晚于首帧。
        // 首帧拿空值就会按「新终端」把 xterm 建死,之后一直显示「此终端已不存在」。
        // 面板的内容身份在 layout 里本就确定,首帧缺参时用 layout 的 contentId 补齐即可。
        // 包装只活在安装它的那一代 fiber 里:cleanup 在仍持有本次包装时归还宿主实现,
        // 别的代已经换掉的实现不去覆盖(HMR 换代后每代都能装上自己的逻辑,禁用后不留残留)。
        ctx.effect(() => {
          const holder = ctx.webTerminals
          const original = holder?.view
          if (typeof original !== 'function') return () => {}
          const view = original.bind(holder)
          const patched = (sessionId, key, contentId, terminalId, shellPath) => {
            let result
            if (contentId !== undefined) result = view(sessionId, key, contentId, terminalId, shellPath)
            else {
              const tab = ctx.sidebarRight.openTabs?.getSnapshot().find((item) => item.sessionId === sessionId && item.tabId === key)
              if (tab === undefined || tab.kind !== 'terminal') result = view(sessionId, key, contentId, terminalId, shellPath)
              else {
                const fill = terminalId ?? (tab.contentId.startsWith(PANEL_PREFIX) ? tab.contentId.slice(PANEL_PREFIX.length) : undefined)
                result = view(sessionId, key, tab.contentId, fill, shellPath)
              }
            }
            return viewTracker.note(sessionId, key, result)
          }
          holder.view = patched
          return () => {
            if (holder.view === patched) holder.view = original
          }
        }, 'shared-terminal terminal view')
        // 宿主的 contentId→终端绑定是首帧的另一条兜底来源,建面板前经公开接口写入;
        // 宿主自己的 view 首帧也会落绑定,绑定接口缺失的代际只剩导航参数一条来源。
        // 绑定只是兜底:宿主实现抛错不得阻断打开面板的主路径。
        const seedBinding = (sessionId, contentId, terminalId) => {
          try {
            ctx.webTerminals?.bind?.(sessionId, contentId, terminalId)
          } catch {
            // 绑定失败仍可经导航参数打开
          }
        }
        // 面板建好后宿主的终端清单可能还没刷新到新终端,view 首轮校验会判定「终端不存在」并就此定格;
        // 隔一帧再让它自己重查一次即可恢复(清单此时已经到岸)。待发定时器随本代卸载一并清掉。
        const NUDGE_DELAYS_MS = [400, 2000]
        const nudges = new Set()
        ctx.effect(() => () => {
          for (const timer of nudges) clearTimeout(timer)
          nudges.clear()
        }, 'shared-terminal panel nudges')
        const nudgePanel = (sessionId, address, terminalId) => {
          const tab = ctx.sidebarRight.openTabs?.getSnapshot().find((item) => item.sessionId === sessionId && item.contentId === address)
          if (tab === undefined) return
          try {
            ctx.webTerminals?.view?.(sessionId, tab.tabId, address, terminalId)?.refresh?.()
          } catch {
            // view 未建或已销毁时无需补救
          }
        }
        const scheduleNudge = (sessionId, address, terminalId) => {
          for (const delay of NUDGE_DELAYS_MS) {
            const timer = setTimeout(() => {
              nudges.delete(timer)
              nudgePanel(sessionId, address, terminalId)
            }, delay)
            nudges.add(timer)
          }
        }
        async function openExisting(sessionId, terminalId, alive) {
          const listed = await ctx.remote.terminal.list(sessionId)
          if (!alive() || !listed.ok || !listed.value.some((item) => item.id === terminalId)) return false
          const address = panelAddress(terminalId)
          seedBinding(sessionId, address, terminalId)
          ctx.sidebarRight.openResourceIn(sessionId, address, { kind: 'terminal', params: { terminalId } })
          settlePanel(sessionId, address, terminalId)
          scheduleNudge(sessionId, address, terminalId)
          return alive()
        }
        ctx.slots.inject('tool.call.toolview', () => ctx.slots.register(
          { name: 'tool.call.toolview', key: 'terminal', locale: NS },
          (props) => h(TerminalToolRow, { ...props, openTerminal: (sessionId, terminalId, alive) => openExisting(sessionId, terminalId, alive) }),
        ))
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'shared-terminal dictionaries')
        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-plugin', '@mzzsfy/dsh-shared-terminal')
          style.textContent = CSS
          document.head.appendChild(style)
          return () => style.remove()
        }, 'shared-terminal styles')
        ctx.effect(() => {
          const stop = healReadOnly(ctx, viewTracker)
          return () => { stop(); viewTracker.dispose() }
        }, 'shared-terminal read-only healing')
      },
    }
  },
})
