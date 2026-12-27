// 只在已加载工作区的行矩形内命中；末行以下的空白不是末端落点。
import { reduceSequence } from '../model/list.js'
import { dragEnteredOf, dragTravelOf } from '../model/drag-motion.js'
import { dropPlanOf } from './drop.js'

function hitOf(list, source, dragId, units, event) {
  const { clientX: x, clientY: y } = event
  const hit = list.ownerDocument.elementFromPoint?.(x, y) ?? event.target
  if (hit?.nodeType === 1 && !list.contains(hit)) return null
  for (const node of list.querySelectorAll('.rd-row[data-config-id], .rd-group[data-group-name]')) {
    if (node === source || node.classList.contains('rd-row--temp')) continue
    const rect = node.getBoundingClientRect()
    if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) continue
    const side = y < (rect.top + rect.bottom) / 2 ? 'before' : 'after'
    const { groupName, configId } = node.dataset
    const line = { node, style: `rd-row--drop-${side}` }
    if (groupName !== undefined && dragId.kind === 'group') {
      return { ...line, target: { zone: 'series', [side]: { kind: 'group', name: groupName } } }
    }
    const group = units.find(unit => unit.kind === 'group' && (groupName !== undefined
      ? unit.group === groupName : unit.members.some(item => item.configId === configId)))
    if (!group) {
      if (!units.some(unit => unit.kind === 'config' && unit.configId === configId)) return null
      return { ...line, target: { zone: 'series', [side]: { kind: 'config', configId } } }
    }
    if (dragId.kind === 'group') return null
    const members = group.members.filter(item => item.configId !== dragId.configId)
    const position = groupName !== undefined ? (side === 'before' ? 0 : members.length)
      : members.findIndex(item => item.configId === configId) + (side === 'after' ? 1 : 0)
    const head = [...list.querySelectorAll('.rd-group[data-group-name]')].find(item => item.dataset.groupName === group.group)
    return { ...line, head, target: { zone: 'group', group: group.group, position } }
  }
  return null
}

// 一次手势共享同一个落点算法，实际松手时重新测量。取消、失焦与卸载都不提交。
export function beginListDrag(event, dragId, state, finish) {
  const source = event.currentTarget
  const list = source.closest('.rd-list')
  const view = source.ownerDocument.defaultView
  const pointerId = event.pointerId
  const units = reduceSequence(state)
  const forbidden = dragId.kind === 'group' ? 'rd-group--drop-forbidden' : 'rd-row--drop-forbidden'
  let last = { x: event.clientX, y: event.clientY }
  let distance = 0
  let dragging = false
  let marker = null
  const clear = () => {
    marker?.node.classList.remove(marker.style)
    marker?.head?.classList.remove('rd-group--drop-inside')
    marker = null
    source.classList.remove(forbidden)
  }
  const locate = e => {
    const hit = hitOf(list, source, dragId, units, e)
    if (!hit) return null
    const plan = dropPlanOf({ configs: state.configs, groups: state.groups, dragId, target: hit.target })
    if (plan.reason === 'no-change') return { plan: null }
    return plan.ok ? { ...hit, plan } : null
  }
  const move = e => {
    if (e.pointerId !== pointerId) return
    const current = { x: e.clientX, y: e.clientY }
    distance = dragTravelOf({ last, current, distance })
    last = current
    dragging = dragEnteredOf({ distance, dragging })
    if (!dragging) return
    source.classList.add('rd-row--dragging')
    clear()
    marker = locate(e)
    if (!marker) return source.classList.add(forbidden)
    if (!marker.plan) { marker = null; return }
    marker.node.classList.add(marker.style)
    if (marker.plan.configs.length || marker.head === marker.node) marker.head?.classList.add('rd-group--drop-inside')
  }
  const end = e => {
    if (e && e.type !== 'blur' && e.pointerId !== pointerId) return
    view.removeEventListener('pointermove', move)
    view.removeEventListener('pointerup', end)
    view.removeEventListener('pointercancel', end)
    view.removeEventListener('blur', end)
    clear()
    source.classList.remove('rd-row--dragging')
    const released = e?.type === 'pointerup'
    const plan = released && dragging && source.isConnected ? locate(e)?.plan : null
    if (!plan) return finish(released && (dragging || (dragId.kind === 'config' && distance > 0)), null)
    const moved = plan.configs[0]
    const orders = plan.orders.map(item => item.configId === moved?.configId ? { ...item, group: moved.group } : item)
    finish(true, { orders, ...(plan.groups.length ? { groupOrders: plan.groups } : {}) })
  }
  view.addEventListener('pointermove', move)
  view.addEventListener('pointerup', end)
  view.addEventListener('pointercancel', end)
  view.addEventListener('blur', end)
  return { cancel: () => end() }
}
