// 表单排序只改草稿；插入位置以松手时的行矩形为准，允许字段行高度不同。
import { dragEnteredOf, dragTravelOf } from './model/drag-motion.js'

const SCROLL_EDGE = 40
const SCROLL_STEP = 8

function scrollParent(node, view) {
  for (let el = node.parentElement; el; el = el.parentElement) {
    if (el.scrollHeight > el.clientHeight && /auto|scroll/.test(view.getComputedStyle(el).overflowY)) return el
  }
  return node.ownerDocument.scrollingElement
}

function beginDrag(event, session, commit) {
  const grip = event.currentTarget
  const source = grip.parentElement
  const list = source.parentElement
  const doc = grip.ownerDocument
  const view = doc.defaultView
  const { pointerId } = event
  const rows = [...list.querySelectorAll(':scope > .rd-sort-item')]
  const from = rows.indexOf(source)
  const scroll = scrollParent(list, view)
  const style = scroll && view.getComputedStyle(scroll)
  const insetTop = parseFloat(style?.scrollPaddingTop) || 0
  const insetBottom = parseFloat(style?.scrollPaddingBottom) || 0
  const controller = new view.AbortController()
  const { signal } = controller
  let marker = null
  let frame = null
  let dragging = false
  let last = { x: event.clientX, y: event.clientY }
  let distance = 0

  function locate(x, y) {
    // 捕获指针后事件目标始终是手柄，按屏幕实际命中排除遮挡和窗口外的行。
    const row = doc.elementFromPoint(x, y)?.closest('.rd-sort-item')
    const index = rows.indexOf(row)
    if (index < 0) return null
    const rect = row.getBoundingClientRect()
    const after = y >= (rect.top + rect.bottom) / 2
    const insert = index + (after ? 1 : 0)
    const to = insert > from ? insert - 1 : insert
    return to === from ? null : { row, to, line: after ? 'rd-row--drop-after' : 'rd-row--drop-before' }
  }
  function markTarget() {
    const target = locate(last.x, last.y)
    if (marker?.row === target?.row && marker?.line === target?.line) return
    marker?.row.classList.remove(marker.line)
    marker = target
    marker?.row.classList.add(marker.line)
  }
  function preview() {
    if (frame !== null) view.cancelAnimationFrame(frame)
    frame = null
    markTarget()
    if (!scroll) return
    const { x, y } = last
    const rect = scroll.getBoundingClientRect()
    const top = Math.max(0, rect.top)
    const bottom = Math.min(view.innerHeight, rect.bottom)
    if (x < rect.left || x > rect.right || y < top || y > bottom) return
    const step = y < top + insetTop + SCROLL_EDGE ? -SCROLL_STEP : y > bottom - insetBottom - SCROLL_EDGE ? SCROLL_STEP : 0
    if (step) frame = view.requestAnimationFrame(() => {
      frame = null
      scroll.scrollTop += step
      // 同一帧跨过行中线时，不能等下一次 scroll 事件才更新插入线。
      markTarget()
    })
  }
  function cancel() {
    session.cancel = null
    controller.abort()
    if (frame !== null) view.cancelAnimationFrame(frame)
    marker?.row.classList.remove(marker.line)
    source.classList.remove('rd-row--dragging')
    if (grip.hasPointerCapture?.(pointerId)) grip.releasePointerCapture(pointerId)
  }
  function end(e) {
    if (e.pointerId !== pointerId) return
    const target = e.type === 'pointerup' && dragging && grip.isConnected ? locate(e.clientX, e.clientY) : null
    cancel()
    if (target) commit(grip, from, target.to)
  }
  grip.setPointerCapture?.(pointerId)
  grip.addEventListener('lostpointercapture', end, { signal })
  view.addEventListener('pointermove', e => {
    if (e.pointerId !== pointerId) return
    const current = { x: e.clientX, y: e.clientY }
    distance = dragTravelOf({ last, current, distance })
    last = current
    dragging = dragEnteredOf({ distance, dragging })
    if (!dragging) return
    source.classList.add('rd-row--dragging')
    preview()
  }, { signal })
  // 滚轮和边缘自动滚动都会改变指针下的行；滚动到边界后没有事件，自然停止。
  doc.addEventListener('scroll', e => {
    if (dragging && e.target.contains(list)) preview()
  }, { capture: true, signal })
  view.addEventListener('pointerup', end, { signal })
  view.addEventListener('pointercancel', end, { signal })
  view.addEventListener('blur', cancel, { signal })
  // 在编辑器的文档级 Esc 关闭处理之前截住当前手势。
  view.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return
    e.preventDefault()
    e.stopPropagation()
    cancel()
  }, { capture: true, signal })
  session.cancel = cancel
}

export function useDraftSort({ h, hooks, draft, items, disabled, onSort }) {
  const [session] = hooks.useState(() => ({ cancel: null, focus: null }))
  hooks.useEffect(() => {
    if (session.focus) {
      const { list, to, keyboard } = session.focus
      session.focus = null
      const grip = list.querySelectorAll('.rd-sort-grip')[to]
      grip?.focus({ preventScroll: true })
      if (keyboard) grip?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    }
    return () => session.cancel?.()
  }, [draft, disabled, session])

  function commit(grip, from, to, keyboard = false) {
    if (grip === grip.ownerDocument.activeElement) {
      session.focus = { list: grip.parentElement.parentElement, to, keyboard }
    }
    const next = items.slice()
    const [moved] = next.splice(from, 1)
    next.splice(to, 0, moved)
    onSort(next, from, to)
  }
  return (index, label) => disabled || items.length < 2 ? null : h('button', {
    key: 'grip', type: 'button', className: 'rd-sort-grip',
    'aria-label': `拖动排序：${label}，第 ${index + 1} 项，共 ${items.length} 项`,
    'aria-keyshortcuts': 'ArrowUp ArrowDown', title: '拖动排序，或聚焦后按上下方向键移动',
    onPointerDown: event => {
      if (event.button !== 0 || event.isPrimary === false) return
      session.cancel?.()
      beginDrag(event, session, commit)
    },
    onKeyDown: event => {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
      event.preventDefault()
      event.stopPropagation()
      const to = index + (event.key === 'ArrowUp' ? -1 : 1)
      if (to < 0 || to >= items.length) return
      session.cancel?.()
      commit(event.currentTarget, index, to, true)
    },
  })
}
