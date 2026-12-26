import assert from './dom-assert.mjs'

export const handles = host => [...host.querySelectorAll('button[aria-label^="拖动排序"]')]

// jsdom 不做排版，补行矩形和可视区命中；指针、按键、草稿和重渲染走真实组件。
export async function drag(React, host, from, to, side, end = 'pointerup') {
  const grips = handles(host)
  const grip = grips[from]
  assert.ok(grip, '存在可操作的排序手柄')
  const win = host.ownerDocument.defaultView
  const height = 40
  const top = () => end === 'offscreen' ? -height : -host.scrollTop
  if (end === 'edge') {
    host.style.overflowY = 'auto'
    Object.defineProperty(host, 'scrollHeight', { value: height * grips.length })
    Object.defineProperty(host, 'clientHeight', { value: height * (to + 1) })
    host.getBoundingClientRect = () => new win.DOMRect(0, 0, 240, host.clientHeight)
  }
  grip.focus()
  grips.forEach((node, index) => {
    node.parentElement.getBoundingClientRect = () => new win.DOMRect(0, top() + index * height, 240, height)
  })
  const pointer = (type, y) => grip.dispatchEvent(Object.assign(new win.MouseEvent(type, {
    bubbles: true, cancelable: true, clientX: 12, clientY: y,
  }), { pointerId: 1, isPrimary: true }))
  const y = end === 'edge' ? height * (to + 0.5) - 1 : top() + height * (to + (side === 'before' ? 0.25 : 0.75))
  const doc = host.ownerDocument
  doc.elementFromPoint = (x, y) => y < 0 || y >= win.innerHeight ? null : grips[Math.floor((y - top()) / height)] ?? host
  try {
    await React.act(async () => pointer('pointerdown', top() + height * (from + 0.5)))
    await React.act(async () => pointer('pointermove', y))
    if (end === 'edge') {
      await new Promise(resolve => win.requestAnimationFrame(resolve))
      assert.ok(host.scrollTop > 0)
      assert.ok(grips[to].parentElement.classList.contains('rd-row--drop-after'), '自动滚动跨过行中线后，同一帧内更新插入位置')
    }
    if (end === 'scroll') {
      host.scrollTop += height
      host.dispatchEvent(new win.Event('scroll'))
      assert.ok(grips[to + 1].parentElement.classList.contains(`rd-row--drop-${side}`), '滚动后插入线跟随指针实际命中的行')
    }
    if (end === 'pointerup' && Math.abs(from - to) > 1) {
      assert.ok(grips[to].parentElement.classList.contains(`rd-row--drop-${side}`), '松手前标记实际插入位置')
    }
    await React.act(async () => {
      if (end === 'Escape') grip.dispatchEvent(new win.KeyboardEvent('keydown', { key: end, bubbles: true, cancelable: true }))
      if (end === 'blur') win.dispatchEvent(new win.Event('blur'))
      if (end === 'pointercancel') pointer(end, y)
      pointer('pointerup', end === 'outside' ? height * grips.length : y)
    })
  } finally {
    delete doc.elementFromPoint
  }
  assert.equal(host.querySelector('.rd-row--dragging, .rd-row--drop-before, .rd-row--drop-after'), null)
}

export async function press(React, node, key) {
  const win = node.ownerDocument.defaultView
  node.focus()
  await React.act(async () => {
    node.dispatchEvent(new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
}
