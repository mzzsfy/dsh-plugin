import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')

function loadClient(navIcons) {
  let factory
  const window = { __ModuleLoader__: { load: (entry) => { factory = entry.factory } }, ...navIcons }
  new Function('window', source)(window)
  factory(() => ({}))
  return window
}

test('运行看板向设置导航声明可独立绘制的运行图标', () => {
  const declarations = []
  loadClient({ __navicIcons: { register: (entry) => declarations.push(entry) } })
  assert.equal(declarations.length, 1)
  assert.deepEqual(Object.keys(declarations[0]), ['运行看板'])
  const svg = declarations[0]['运行看板']
  const artwork = svg.replace(/^<svg[^>]*>|<\/svg>$/g, '')
  assert.match(svg, /\bviewBox="0 0 16 16"/)
  assert.match(artwork, /stroke="currentColor"/)
  assert.match(artwork, /fill="none"/)
  assert.match(artwork, /stroke-linejoin="round"/)
  assert.match(artwork, /M[\d.]+ [\d.]+L[\d.]+ [\d.]+L[\d.]+ [\d.]+Z/)
  assert.match(artwork, /M[\d.]+ [\d.]+H[\d.]+/)
})

test('设置导航尚未就绪时保留既有声明并将运行看板追加到队列', () => {
  const existing = { 通用设置: 'tune' }
  const { __navicIconQueue: queue } = loadClient({ __navicIconQueue: [existing] })
  assert.equal(queue.length, 2)
  assert.equal(queue[0], existing)
  assert.equal(typeof queue[1]['运行看板'], 'string')
  assert.deepEqual(loadClient().__navicIconQueue, [queue[1]])
})
