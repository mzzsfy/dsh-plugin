// 列表区的 React 视图:隐藏配置开关、列表行(配置/记录/孤儿/其他工作区)、
// 其他工作区分组头、行右键菜单、删除与清理的二次确认。
//
// 视图只拿现成的模型与回调,不自己判可见性与按钮取值(那些在 visibility.js / menu.js);
// 也不发请求:请求由面板的 runAction 统一发,失败就回滚并给「本次操作已撤销」。

import { listText, otherWorkspaceNameOf, otherWorkspaceSuffixes } from './format.js'

const stop = (event) => {
  event?.stopPropagation?.()
}

export function createListView({ React }) {
  const h = React.createElement
  const { useEffect, useRef } = React

  // 更多菜单内的视图开关。
  // 开关的类名按插件 client 规约:<前缀>-switch > input + <前缀>-switch__track > <前缀>-switch__thumb
  function MenuToggle({ checked, onChange, label, role, disabled = false, title }) {
    return h(
      'label',
      { className: 'rd-switch rd-listbar__switch', title },
      h('input', {
        type: 'checkbox',
        'data-role': role,
        'aria-label': label,
        disabled,
        checked: checked === true,
        onChange: (event) => onChange(event.target.checked === true),
      }),
      h('span', { className: 'rd-switch__track' }, h('span', { className: 'rd-switch__thumb' })),
      h('span', { className: 'rd-switch__label' }, label),
    )
  }

  // 行的标识:记录行取 runId,配置行取 configId(没有记录的配置行不冒充 runId)
  const idOfRow = (row) => row.record?.runId ?? row.config?.configId ?? null

  // 一行:标签、徽章、辅助标记、可选失败标记、原始日志图标、右键菜单触发
  // onRowPointerDown:拖动排序的按下入口(可拖性由面板判,视图只转交);
  // suppressClick:拖动过的一次手势,浏览器松手后补发的 click 在这里被消费掉,不当成选中
  function Row({ row, onSelect, onAction, onMenu, onRowPointerDown, suppressClick }) {
    const [hovered, setHovered] = React.useState(false)
    const record = row.record
    const state = record?.state ?? (row.unknown ? 'unknown' : 'idle')
    const classes = ['rd-row']
    if (row.selected === true) classes.push('rd-row--selected')
    if (row.temp === true) classes.push('rd-row--temp')
    if (row.hidden === true) classes.push('rd-row--hidden')
    if (row.grouped === true) classes.push('rd-row--grouped')
    const title = row.title ?? row.label
    const label = h('span', { className: 'rd-row__label', title: row.labelTitle ?? title }, row.label)
    return h(
      'div',
      {
        className: classes.join(' '),
        // 键只用可序列化的标识:未运行的配置行用 configId,记录行用 runId
        'data-run-id': idOfRow(row),
        'data-config-id': row.config?.configId ?? null,
        'data-state': state,
        'data-kind': row.kind,
        role: 'option',
        'aria-selected': row.selected === true,
        tabIndex: 0,
        title,
        onMouseEnter: () => setHovered(true),
        onMouseLeave: () => setHovered(false),
        onPointerDown: onRowPointerDown === null || onRowPointerDown === undefined
          ? undefined
          : (event) => onRowPointerDown(row, event),
        onClick: (event) => {
          if (suppressClick?.(event) === true) {
            event?.stopPropagation?.()
            return
          }
          onSelect(row)
        },
        onDoubleClick: stop,
        // 键盘激活:行声明了 tabIndex 与 option 角色,Enter/Space 触发选中(VS Code/IDEA 通行做法)
        onKeyDown: (event) => {
          if (event.target !== event.currentTarget) return
          if (event?.key !== 'Enter' && event?.key !== ' ') return
          event.preventDefault()
          if (suppressClick?.(event) === true) return
          onSelect(row)
        },
        onContextMenu: (event) => {
          event.preventDefault()
          onMenu(event)
        },
      },
      row.unknown ? h('span', { className: 'rd-badge', title: '运行状态未知' }, '未知')
        : record ? h('span', { className: 'rd-badge ' + row.badgeClass, title: row.badgeText, 'aria-label': row.badgeText }, h('span', { className: 'rd-dot' }), h('span', { className: 'rd-badge__text' }, row.badgeText)) : h('span', { className: 'rd-badge rd-badge--idle', 'aria-hidden': 'true' }, h('span', { className: 'rd-dot' })),
      row.kind === 'other'
        ? h('span', { className: 'rd-row__origin' }, label,
          h('span', { className: 'rd-row__workspace', title: record.workspace }, row.workspaceName))
        : label,
      row.kind === 'orphan' && !row.inGroup && record?.group
        ? h('span', { className: 'rd-row__aux', title: `原分组：${record.group}` }, record.group) : null,
      row.aux === null || row.aux === undefined ? null : h('span', { className: 'rd-row__aux' }, row.aux),
      row.failureTitle === null || row.failureTitle === undefined
        ? null
        : h('span', { className: 'rd-row__failed', title: row.failureTitle }, '!'),
      row.queued === true ? h('span', { className: 'rd-muted' }, `排队 ${record?.queuePosition ?? ''}`) : null,
      row.logWriteFailed === true ? h('span', { className: 'rd-warn', title: `已丢弃 ${record?.droppedBytes ?? 0} 字节` }, '日志写失败') : null,
      h('span', { className: 'rd-row__spacer', 'aria-hidden': 'true' }),
      row.selected || hovered ? h(RowActions, { row, onAction }) : null,
      h('button', { type: 'button', className: 'rd-icon rd-row__more', 'data-role': 'row-more', 'aria-label': '更多操作', 'aria-haspopup': 'menu', title: '更多操作', onPointerDown: stop,
        onClick: event => { stop(event); onMenu(event) },
      }, '⋯'),
    )
  }

  function LogMenu({ row, onLogFile, onLogCopy }) {
    return h(
            'div',
            { className: 'rd-menu-log', onClick: stop },
            h(
              'button',
              {
                type: 'button',
                className: 'rd-menu__item', role: 'menuitem',
                'data-role': 'open-log-file',
                'data-open-state': row.logOpen?.armed === true ? 'armed' : 'idle',
                disabled: row.logOpen?.pending === true,
                title: row.logOpen?.title ?? '打开原始日志文件',
                'aria-label': row.logOpen?.aria ?? '打开原始日志文件',
                onClick: (event) => {
                  event.stopPropagation()
                  onLogFile(row)
                },
              },
              row.logOpen?.label ?? (row.logOpen?.copyOnly ? '复制远程日志路径' : row.logOpen?.armed ? '再次点击打开日志' : row.logOpen?.pending ? '正在打开' : '打开原始日志文件'),
            ),
            row.config?.ephemeral && row.record?.logPath && !row.logOpen?.failureTitle
              ? h('button', {
                  type: 'button', className: 'rd-menu__item', role: 'menuitem', 'data-role': 'copy-log-path',
                  onClick: () => onLogCopy(row),
                }, '复制原始日志文件路径')
              : null,
            row.logOpen?.failureTitle === null || row.logOpen?.failureTitle === undefined
              ? null
              : h(
                  'div',
                  {
                    className: 'rd-row__logfail',
                    role: 'status',
                    title: row.logOpen.failureTitle,
                  },
                  h('span', { className: 'rd-row__logfail-text', 'data-role': 'open-log-failure' }, row.logOpen.failureText),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'rd-button',
                      'data-role': 'copy-log-path',
                      title: row.logOpen.pathCopyTitle,
                      onClick: (event) => {
                        event.stopPropagation()
                        onLogCopy?.(row)
                      },
                    },
                    '复制路径',
                  ),
                ),
          )
  }

  // 详情区:列表区里选中那一行正下方展开的一块,带恰好三个运行按钮的工具栏(r24 §2 / L397)
  // 工具栏按钮按 IDEA 运行工具条取形态:纯图标、左侧排开,含义靠悬停提示(aria-label 保留文字)
  const RUN_ACTION_GLYPH = Object.freeze({
    run: '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M3 2L12 7L3 12Z" fill="currentColor"/></svg>',
    restart: '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M11.5 7A4.5 4.5 0 1 1 9.6 3.4"/><path d="M9.5 1.2L9.9 3.9L7.2 4.3" stroke-linecap="round"/></svg>',
    stop: '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><rect x="3" y="3" width="8" height="8" rx="1" fill="currentColor"/></svg>',
  })

  function RowActions({ row, onAction }) {
    const buttons = row.buttons ?? []
    const primary = buttons.some(b => b.id === 'restart' && b.enabled) || row.record?.state === 'running' ? 'restart' : 'run'
    return h('span', { className: 'rd-detail__actions', onClick: stop, onPointerDown: stop },
          ...buttons.filter(b => b.id === primary || b.id === 'stop').map((button) => {
            const glyph = RUN_ACTION_GLYPH[button.id] ?? null
            // 悬停提示:可用时是动作名,置灰时是那一句置灰原因(需求 §6 的 title 语义)
            const tip = button.title ?? button.text
            const props = {
              type: 'button',
              className: 'rd-button rd-icon-button',
              'data-action': button.id,
              'data-run-icon': button.id,
              disabled: button.enabled !== true,
              title: tip,
              'aria-label': button.text,
              onClick: (event) => {
                event.stopPropagation()
                onAction(row, button)
              },
            }
            if (glyph !== null) props.dangerouslySetInnerHTML = { __html: glyph }
            return h(
              'span',
              { key: button.id, className: 'rd-button__wrap' },
              glyph === null ? h('button', props, button.text) : h('button', props),
            )
          }))
  }

  function OtherTasks({ groups, counts, workspaces, rowNodeOf }) {
    const [expanded, setExpanded] = React.useState(false)
    const header = h(
      'button',
      {
        type: 'button',
        className: 'rd-group rd-group--other',
        'data-role': 'other-header',
        'aria-expanded': expanded,
        title: `${expanded ? '收起' : '展开'}其他工作区，${counts.running} 个运行中`,
        onClick: () => setExpanded(open => !open),
      },
      h('span', { className: 'rd-group__caret', 'aria-hidden': 'true' }, expanded ? '▾' : '▸'),
      h('span', { className: 'rd-group__title' }, `其他工作区(${counts.running})`),
      counts.pending > 0 ? h('span', { className: 'rd-warn' }, `${counts.pending} 个待确认`) : null,
    )
    if (!expanded) return header

    const byPath = new Map(workspaces.map(item => [item.path, item]))
    const named = groups.map(group => ({
      ...group,
      name: otherWorkspaceNameOf(byPath.get(group.path) ?? group),
    })).sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN') || a.path.localeCompare(b.path))
    const suffixes = otherWorkspaceSuffixes(named)
    const rows = named.flatMap(({ path, name, records }) => {
      const suffix = suffixes.get(path)
      const workspaceName = suffix ? `${name}（${suffix}）` : name
      return records.map(({ record, temp }) => rowNodeOf({
        kind: 'other', record, temp, workspaceName, grouped: true,
        label: record.configLabel ?? record.configId,
      }))
    })
    return h(React.Fragment, null, header,
      h('div', { className: 'rd-list rd-list--other', role: 'listbox', 'aria-label': '其他工作区' }, rows))
  }

  // 右键菜单:按六种行取值;「打开菜单那一下」不换选择,点菜单项才换。
  // 点击别处(捕获阶段)、Esc 都关闭;Esc 归菜单自己处理,不让它再传给面板。
  // 键盘导航对齐 IDEA 菜单:打开即焦点在第一个可用项,↑↓/Home/End 在可用项间移动,Enter/Space 选中。
  // 项按操作类别分组,组间画分隔线:只比较相邻两项自身的 group,组内相邻项之间不插线
  function menuAnchor(event) {
    const button = event.currentTarget
    // 键盘激活的 click 不携带指针位置；折叠的更多菜单只能回焦到入口。
    const rect = event.type === 'click' && event.detail === 0 ? button.getBoundingClientRect() : null
    return {
      x: rect?.left ?? event.clientX,
      y: rect?.bottom ?? event.clientY,
      trigger: button.closest('.rd-more')?.querySelector('summary') ?? button,
    }
  }
  const focusItemsOf = (root) => [...(root?.querySelectorAll?.('.rd-menu__item:not(:disabled)') ?? [])]
  function groupChoices(menu, inline) {
    const current = menu.target.inGroup
    const items = inline ? [{ id: 'back', text: listText.menu.manageGroup, group: 'back', enabled: true }] : []
    for (const { name, title } of menu.groups ?? []) {
      items.push({ id: 'moveToGroup', name, text: title || name, group: 'groups', enabled: name !== current })
    }
    if (current) items.push({ id: 'moveOutGroup', text: listText.menu.moveOutGroup, group: 'actions', enabled: true })
    items.push({ id: 'moveToNewGroup', text: listText.menu.moveToNewGroup, group: 'actions', enabled: true })
    return items
  }
  const menuInset = 4
  function flyoutSide(root) {
    const rect = root.getBoundingClientRect()
    const width = rect.width || root.offsetWidth || 196
    const viewport = root.ownerDocument.defaultView.innerWidth
    if (2 * (width + menuInset) > viewport) return 'inline'
    if (rect.right + width + menuInset <= viewport) return 'right'
    if (rect.left >= width + menuInset) return 'left'
    return 'inline'
  }
  function Menu({ menu, onPick, onClose, logRow, onLogFile, onLogCopy, editBusy = false }) {
    const rootRef = useRef(null)
    const subRef = useRef(null)
    const mainHeight = useRef(0)
    const [groupMenu, setGroupMenu] = React.useState(null)
    const inGroups = menu !== null && menu === groupMenu?.menu


    const inline = inGroups && groupMenu.side === 'inline'
    const restoreGroup = useRef(false)
    const showChoices = (hover = false) => {
      if (inGroups) {
        if (!hover) focusItemsOf(subRef.current)[0]?.focus()
        return
      }
      const side = flyoutSide(rootRef.current)
      if (hover && side === 'inline') return
      restoreGroup.current = false
      setGroupMenu({ menu, side, hover })
    }
    const back = () => {
      restoreGroup.current = true
      setGroupMenu(null)
    }
    useEffect(() => {
      if (menu === null) return undefined
      const doc = globalThis.document
      // 菜单内的按下不算「点击别处」:真实浏览器的点击先派发 mousedown,
      // 按菜单里那一下也关掉的话,紧随的 click 落在已卸载节点上,菜单项永远点不了
      const onDocDown = (event) => {
        if (rootRef.current?.contains(event.target) || subRef.current?.contains(event.target)) return
        onClose()
      }
      const onKeyDown = (event) => {
        if (event?.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
        event.preventDefault()
        event.stopPropagation?.()
        if (inGroups) back()
        else {
          menu.trigger?.focus({ preventScroll: true })
          onClose()
        }
      }
      doc?.addEventListener?.('mousedown', onDocDown, true)
      doc?.addEventListener?.('keydown', onKeyDown, true)
      return () => {
        doc?.removeEventListener?.('mousedown', onDocDown, true)
        doc?.removeEventListener?.('keydown', onKeyDown, true)
      }
    }, [menu, onClose, inGroups])
    React.useLayoutEffect(() => {
      const root = rootRef.current
      if (!root) {
        setGroupMenu(null)
        return
      }
      const position = () => {
        const view = root.ownerDocument.defaultView
        const clamp = (n, max) => Math.max(menuInset, Math.min(n, max - menuInset))
        root.style.left = `${clamp(menu.x, view.innerWidth - root.offsetWidth)}px`
        // 子菜单较短时沿用主菜单的上沿，不让新动作突然移到指针下。
        if (!inline) mainHeight.current = root.offsetHeight
        const height = Math.max(mainHeight.current, root.offsetHeight)
        root.style.top = `${clamp(menu.y, view.innerHeight - height)}px`
        if (!inGroups) return
        // 内联时没有独立子菜单，仍需在回宽时重新判断方向。
        const side = flyoutSide(root)
        if (side !== groupMenu.side) {
          setGroupMenu(value => value?.menu === menu ? { ...value, side } : value)
          return
        }
        const sub = subRef.current
        if (!sub) return
        const parent = root.getBoundingClientRect()
        const trigger = root.querySelector('[data-menu-item="manageGroup"]').getBoundingClientRect()
        sub.style.left = `${side === 'right' ? parent.right - 1 : parent.left - sub.offsetWidth + 1}px`
        sub.style.top = `${clamp(trigger.top - menuInset, view.innerHeight - sub.offsetHeight)}px`
      }
      position()
      window.addEventListener('resize', position)
      root.addEventListener('scroll', position)
      return () => {
        window.removeEventListener('resize', position)
        root.removeEventListener('scroll', position)
      }
    })
    // 日志确认和实时状态会重绘菜单，只有打开或切换层级才应移动焦点。
    useEffect(() => {
      const root = rootRef.current
      if (!root || !menu) return
      if (restoreGroup.current) {
        root.querySelector('[data-menu-item="manageGroup"]')?.focus()
        restoreGroup.current = false
      } else if (!inGroups || !groupMenu.hover) {
        const list = inGroups && !inline ? subRef.current : root
        if (list) list.scrollTop = 0
        focusItemsOf(list)[0]?.focus()
      }
    }, [menu, groupMenu, inGroups, inline])
    if (menu === null) return null
    const pick = item => {
      if (item.id === 'manageGroup') return showChoices()
      if (item.id === 'back') return back()
      // 菜单项即将卸载，让后续对话框记住真正的入口。
      menu.trigger?.focus({ preventScroll: true })
      onPick(item)
    }
    const drawItems = (items, main) => {
      const children = []
      for (const original of items) {
        const item = original.id === 'manageGroup' && !menu.groups?.length && !menu.target?.inGroup
          ? { ...original, id: 'moveToNewGroup', text: listText.menu.moveToNewGroup } : original
        if (children.length > 0 && item.group !== undefined && children.at(-1).props['data-group'] !== item.group) {
          children.push(h('div', { key: `sep-${item.id}`, className: 'rd-menu__sep', role: 'separator' }))
        }
        children.push(h('button', {
          key: item.name ? `${item.id}:${item.name}` : item.id,
          type: 'button',
          role: item.name ? 'menuitemradio' : 'menuitem',
          'aria-checked': item.name ? !item.enabled : undefined,
          'aria-label': item.id === 'back' ? '返回主菜单' : undefined,
          'aria-haspopup': item.id === 'manageGroup' ? 'menu' : item.id === 'moveToNewGroup' || item.id === 'editConfig' ? 'dialog' : undefined,
          'aria-expanded': item.id === 'manageGroup' ? inGroups : undefined,
          'data-group-side': item.id === 'manageGroup' && inGroups ? groupMenu.side : undefined,
          className: 'rd-menu__item',
          'data-menu-item': item.id,
          'data-group': item.group,
          disabled: item.enabled !== true || (item.id === 'editConfig' && editBusy),
          title: item.name ?? item.title ?? undefined,
          onMouseEnter: main ? () => {
            if (item.id === 'manageGroup' && item.enabled) showChoices(true)
            else if (inGroups) setGroupMenu(null)
          } : undefined,
          onClick: () => pick(item),
        }, item.name ? h('span', { className: 'rd-menu__name' }, item.text) : item.text))
      }
      return children
    }
    const onKeyDown = (event) => {
      const key = event.key
      if (key === 'ArrowRight' && event.target.dataset.menuItem === 'manageGroup') {
        event.preventDefault()
        return showChoices()
      }
      if (key === 'ArrowLeft' && inGroups) {
        event.preventDefault()
        return back()
      }
      const items = focusItemsOf(event.currentTarget)
      const at = items.indexOf(event.target)
      if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End') {
        event.preventDefault()
        if (items.length === 0) return
        const next = key === 'Home' ? 0 : key === 'End' ? items.length - 1
          : (Math.max(at, 0) + (key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
        items[next].focus()
        return
      }
      if ((key === 'Enter' || key === ' ') && at >= 0) {
        event.preventDefault()
        event.stopPropagation()
        event.target.click()
      }
    }
    const common = { className: 'rd-menu', role: 'menu', onClick: stop, onContextMenu: event => event.preventDefault(), onKeyDown }
    return h(React.Fragment, null,
      h('div', { ...common, ref: rootRef, 'aria-label': inline ? listText.menu.manageGroup : '操作', 'data-role': 'row-menu' },
        ...drawItems(inline ? groupChoices(menu, true) : menu.items, !inline),
        !inline && logRow?.hasRecord ? h(LogMenu, { row: logRow, onLogFile, onLogCopy }) : null),
      inGroups && !inline ? h('div', { ...common, ref: subRef, 'data-role': 'group-menu', 'data-side': groupMenu.side, 'aria-label': listText.menu.manageGroup },
        ...drawItems(groupChoices(menu, false), false)) : null)
  }

  // 二次确认:清理记录、移除空分组。
  // 新建分组需要输入名称，非破坏性动作不使用删除样式。
  // 焦点:打开即落在输入框(有)或「取消」按钮(无)——回车是最容易误触的路径,
  // 破坏性动作(删除/清理)不吃默认回车,用户必须显式 Tab 或点击确认
  function Confirm({ prompt, onCancel, onConfirm, onInput, onChoice, onChoiceAll }) {
    const dialogRef = useRef(null)
    const focusRef = useRef(null)
    React.useLayoutEffect(() => {
      const dialog = dialogRef.current
      if (!dialog) return
      const panel = dialog.closest('.rd-float-panel')
      const trigger = dialog.ownerDocument.activeElement
      // 原生模态隔离整页；看板自己的程序化点击也不得在确认期间切换目标。
      const guard = event => {
        if (dialog.contains(event.target)) return
        event.preventDefault()
        event.stopPropagation()
        if (event.type === 'focusin') focusRef.current.focus()
      }
      const events = ['click', 'contextmenu', 'focusin']
      for (const type of events) panel?.addEventListener(type, guard, true)
      focusRef.current.autofocus = true
      dialog.showModal?.()
      focusRef.current.focus()
      return () => {
        for (const type of events) panel?.removeEventListener(type, guard, true)
        if (dialog.open) dialog.close()
        if (trigger?.isConnected && !trigger.disabled) trigger.focus({ preventScroll: true })
        else panel?.focus({ preventScroll: true })
      }
    }, [prompt !== null])
    if (prompt === null) return null
    const choices = prompt.choices
    const selected = prompt.selected instanceof Set ? prompt.selected : new Set()
    const chosenCount = choices === undefined ? 0 : choices.filter(choice => selected.has(choice.id)).length
    const allChosen = choices !== undefined && choices.length > 0 && chosenCount === choices.length
    const okDisabled = choices !== undefined && choices.length > 0 && chosenCount === 0
    const cancel = event => {
      event.preventDefault()
      event.stopPropagation()
      onCancel()
    }
    const onKeyDown = event => {
      if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape') return cancel(event)
      if (event.key !== 'Tab') return
      const controls = event.currentTarget.querySelectorAll('input:enabled, button:enabled')
      const first = controls[0]
      const last = controls[controls.length - 1]
      if (event.target !== (event.shiftKey ? first : last) && event.target !== event.currentTarget) return
      event.preventDefault()
      ;(event.shiftKey ? last : first).focus()
    }
    return h(
      'dialog',
      {
        ref: dialogRef, className: 'rd-confirm', role: 'alertdialog', 'data-role': 'confirm',
        'aria-modal': true, 'aria-labelledby': 'rd-confirm-title',
        'aria-describedby': prompt.notes?.map((_, index) => `rd-confirm-note-${index}`).join(' ') || undefined,
        onKeyDown, onCancel: cancel,
      },
      h('div', { className: 'rd-confirm__text', id: 'rd-confirm-title' }, prompt.text),
      prompt.input === undefined
        ? null
        : h('input', {
          ref: focusRef,
          type: 'text',
          className: 'rd-input',
          'data-role': 'confirm-input',
          'aria-label': prompt.input.placeholder,
          placeholder: prompt.input.placeholder ?? undefined,
          value: prompt.input.value,
          onChange: (event) => onInput(event.target.value),
          onKeyDown: (event) => {
            if (event.key !== 'Enter' || event.nativeEvent?.isComposing || event.keyCode === 229) return
            event.preventDefault()
            onConfirm()
          },
        }),
      choices === undefined
        ? null
        : h('div', { className: 'rd-confirm__choices', role: 'group', 'aria-label': '选择要放弃的任务' },
          h('label', { className: 'rd-confirm__choice rd-confirm__choice--all' },
            h('input', {
              type: 'checkbox',
              'data-role': 'confirm-select-all',
              checked: allChosen,
              disabled: choices.length === 0,
              onChange: (event) => onChoiceAll?.(event.target.checked),
            }),
            h('span', { className: 'rd-confirm__choice-text' }, `全选（已选 ${chosenCount}/${choices.length}）`),
          ),
          choices.map(choice => h('label', { key: choice.id, className: 'rd-confirm__choice' },
            h('input', {
              type: 'checkbox',
              'data-role': 'confirm-choice',
              'data-choice-id': choice.id,
              checked: selected.has(choice.id),
              onChange: (event) => onChoice?.(choice.id, event.target.checked),
            }),
            h('span', { className: 'rd-confirm__choice-text' },
              h('span', { className: 'rd-confirm__choice-label' }, choice.label),
              choice.detail === undefined || choice.detail === null
                ? null
                : h('span', { className: 'rd-confirm__choice-detail' }, choice.detail),
            ),
          )),
        ),
      ...(prompt.notes ?? []).map((note, index) => h('div', { key: `note-${index}`, id: `rd-confirm-note-${index}`, className: 'rd-confirm__note' }, note)),
      h(
        'div',
        { className: 'rd-confirm__actions' },
        h('button', { type: 'button', className: prompt.input ? 'rd-button' : 'rd-button rd-button--danger', 'data-role': 'confirm-ok', disabled: okDisabled, onClick: onConfirm }, prompt.okText),
        h('button', { type: 'button', ref: prompt.input === undefined ? focusRef : null, className: 'rd-button', 'data-role': 'confirm-cancel', onClick: onCancel }, '取消'),
      ),
    )
  }

  return { MenuToggle, Row, OtherTasks, Menu, Confirm, menuAnchor }
}
