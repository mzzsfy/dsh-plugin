// 列表与表单共用同一拖动阈值。只认位移，越过阈值后不再退回点击。
export const DRAG_THRESHOLD_PX = 4

export function dragTravelOf({ last, current, distance = 0 }) {
  return distance + Math.hypot((current?.x ?? 0) - (last?.x ?? 0), (current?.y ?? 0) - (last?.y ?? 0))
}

export function dragEnteredOf({ distance = 0, dragging = false, threshold = DRAG_THRESHOLD_PX }) {
  return dragging === true || distance > threshold
}
