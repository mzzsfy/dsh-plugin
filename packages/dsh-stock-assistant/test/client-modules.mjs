import * as React from 'react'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

// client.js 在 vm 里装载时按名字 require 内置模块。判定器已内联进 client.js 的 factory
// (宿主装载器不认包内相对 .mjs, 拆成独立文件会让整包装载失败), 所以这里只余平台种子。
export const MODULES = { react: React }

// 宿主装载契约的最小模拟: 只给平台种子, 其余一律抛「missed the module table」。
// 用它装载 client.js 并取回 __testing, 测试拿到的就是线上真正跑的那一份实现。
const SEED = { react: React, 'react-dom/client': { createRoot: () => ({ render() {}, unmount() {} }) }, '@mzzsfy/dsh-common-tools/client': {} }
const stubNode = () => ({ style: {}, setAttribute() {}, appendChild() {}, append() {}, remove() {}, addEventListener() {}, querySelectorAll: () => [], classList: { add() {}, remove() {}, toggle() {} } })
export function loadClient() {
  const missed = []
  const require = spec => {
    if (spec in SEED) return SEED[spec]
    missed.push(spec)
    throw new Error(`client-modules: require("${spec}") missed the module table`)
  }
  const document = { head: { appendChild() {} }, body: stubNode(), createElement: stubNode, querySelectorAll: () => [], querySelector: () => null, getElementById: () => null, addEventListener() {}, documentElement: stubNode() }
  const win = { document, localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }), performance: { now: () => 0 } }
  win.window = win
  win.document = document
  let exported = null, failure = null
  win.__ModuleLoader__ = { load(entry) { try { exported = entry.factory(require) } catch (error) { failure = error } } }
  const ctx = vm.createContext({ window: win, document, localStorage: win.localStorage, console, setTimeout, clearTimeout, setInterval, clearInterval, performance: win.performance, requestAnimationFrame: () => 0, cancelAnimationFrame() {}, fetch: async () => ({ ok: false, status: 0, json: async () => ({}) }), MutationObserver: class { observe() {} disconnect() {} }, IntersectionObserver: class { observe() {} disconnect() {} } })
  vm.runInContext(readFileSync(new URL('../src/client.js', import.meta.url), 'utf8'), ctx)
  if (failure) throw failure
  if (!exported?.__testing) throw new Error('client.js 未导出 __testing')
  return { testing: exported.__testing, missed }
}

export const CLIENT = loadClient()
// vm 里造出来的对象与纯量分属不同 realm, deepEqual 会因原型不同而判不等:
// 判定器的返回值/配置一律按纯数据转成本 realm 的形态再交给断言
export const plain = value => value === null || typeof value !== 'object' ? value : JSON.parse(JSON.stringify(value))
export const jump = CLIENT.testing
