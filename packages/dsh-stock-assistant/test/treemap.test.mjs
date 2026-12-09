// treemap 是云图的全部意义所在: 面积必须真的等于权重比例, 否则画出来就是一堆等大方块
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
function React() {}
React.createElement = () => null
React.Fragment = 'Fragment'
Object.assign(React, { useState: v => [v, () => {}], useEffect() {}, useRef: v => ({ current: v }), useMemo: f => f(), useCallback: f => f(), useSyncExternalStore: (s, g) => g() })
function load() {
  const source = fs.readFileSync(path.join(here, '../src/client.js'), 'utf8')
  let plugin
  const win = { __ModuleLoader__: { load: entry => { plugin = entry.factory(name => (name === 'react' ? React : {})) } } }
  vm.runInNewContext(source, { window: win, React, Date, Math, JSON, setTimeout, clearTimeout, setInterval, clearInterval, AbortController, crypto, URLSearchParams, Blob: globalThis.Blob, URL: globalThis.URL, TextDecoder, console })
  return plugin.__testing
}

test('TM01 每块面积与权重成正比', () => {
  const { treemapLayout } = load()
  const weights = [50, 30, 15, 5]
  const rects = treemapLayout(weights, 100, 100)
  const total = weights.reduce((a, b) => a + b, 0)
  rects.forEach((r, i) => {
    const expected = weights[i] / total * 100 * 100
    // 浮点误差下允许极小偏差, 但比例必须对
    assert.ok(Math.abs(r.w * r.h - expected) < 1e-6, `第 ${i} 块面积 ${r.w * r.h} 应约等于 ${expected}`)
  })
})

test('TM02 铺满容器且不重叠', () => {
  const { treemapLayout } = load()
  const weights = [7, 5, 4, 3, 3, 2, 1, 1, 1, 1]
  const rects = treemapLayout(weights, 200, 120)
  const covered = rects.reduce((sum, r) => sum + r.w * r.h, 0)
  assert.ok(Math.abs(covered - 200 * 120) < 1e-6, '总面积等于容器')
  for (const r of rects) {
    assert.ok(r.x >= -1e-9 && r.y >= -1e-9, '不越出左上')
    assert.ok(r.x + r.w <= 200 + 1e-9 && r.y + r.h <= 120 + 1e-9, '不越出右下')
  }
  // 两两不相交: 云图块重叠会让面积读错
  for (let i = 0; i < rects.length; i += 1) for (let j = i + 1; j < rects.length; j += 1) {
    const a = rects[i], b = rects[j]
    const overlapW = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
    const overlapH = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
    assert.ok(overlapW <= 1e-9 || overlapH <= 1e-9, `第 ${i} 与第 ${j} 块重叠`)
  }
})

test('TM03 权重悬殊时大块真的占大块', () => {
  const { treemapLayout } = load()
  const rects = treemapLayout([999, 1], 100, 100)
  assert.ok(rects[0].w * rects[0].h > 9900, '99.9% 的块占掉几乎全部面积')
  assert.ok(rects[1].w * rects[1].h < 20, '0.1% 的块很小')
})

test('TM04 零权重与退化输入不产生 NaN', () => {
  const { treemapLayout } = load()
  for (const rect of treemapLayout([0, 0], 100, 100)) assert.ok(Number.isFinite(rect.w) && Number.isFinite(rect.h))
  for (const rect of treemapLayout([], 100, 100)) assert.ok(true)
  for (const rect of treemapLayout([1, 2], 0, 0)) assert.ok(Number.isFinite(rect.w))
})

// 真云图是双层嵌套: 行业占一块, 块内再按个股市值切分。
// 单层平铺看不出"行业涨但只有一只涨", 那正是云图的价值所在
test('TM05 双层嵌套: 行业内的个股铺满该行业块', () => {
  const { treemapLayout } = load()
  const outer = treemapLayout([2, 1], 300, 100)
  // 第一个行业块 200x100, 内部两只票市值 3:1
  const inner = treemapLayout([3, 1], outer[0].w, outer[0].h)
  const areas = inner.map(r => r.w * r.h)
  assert.ok(Math.abs(areas[0] / areas[1] - 3) < 1e-6, '内部面积比等于市值比')
  assert.ok(Math.abs(areas[0] + areas[1] - outer[0].w * outer[0].h) < 1e-6, '内部铺满行业块')
})

// 权重高度倾斜时(真实数据里最大与最小差 265 倍), 逐块切会得到一堆看不见的碎条,
// 还把大块切出锯齿。太小的块要并起来, 而不是画成 1px 的线
test('TM06 极小权重合并, 不留碎条', () => {
  const { treemapLayout } = load()
  // 一个巨块加 40 个极小块: 按原样切, 极小块边长不足 1px
  const weights = [10000, ...Array.from({ length: 40 }, () => 1)]
  const merged = load().mergeTinyWeights(weights, 1000, 600)
  assert.ok(merged.length < weights.length, '小块被合并')
  const rects = treemapLayout(merged, 1000, 600)
  for (const r of rects) assert.ok(Math.min(r.w, r.h) > 0.5, `没有碎条: ${r.w.toFixed(2)}x${r.h.toFixed(2)}`)
})

test('TM07 权重均匀时不合并', () => {
  const { mergeTinyWeights } = load()
  const weights = [5, 4, 3, 2, 1]
  assert.deepEqual(mergeTinyWeights(weights, 1000, 600), weights, '均匀分布不需要合并')
})
