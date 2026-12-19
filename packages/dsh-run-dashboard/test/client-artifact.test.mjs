// 入口 gate:两条独立的断言。
//   1 构建可用:源码经 build-client 能得出产物(内存构建,不落盘);
//   2 已跟踪的产物与源码同步:仓库里那一份 lib/client.js 就是源码的产物,包发布后宿主加载到的也是它。
// 这两件事必须分开:能构建不代表仓库里那份是新的,而面板在宿主里跑的是仓库里那份。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import vm from 'node:vm'

import { DEFAULT_OUT, PACKAGE_ROOT, buildText, checkClient, loadCallCount } from '../scripts/build-client.mjs'

test('入口:源码能构建出产物(内存构建,不写盘)', async () => {
  const text = await buildText()
  assert.ok(text.length > 0)
  assert.equal(loadCallCount(text), 1, '产物只能自注册一次')
})

test('入口:仓库里的 lib/client.js 与源码同步', async () => {
  const result = await checkClient()
  assert.equal(result.ok, true, `产物不同步(${result.reason}): 先运行 npm run build:client 并提交`)
  assert.equal(result.outFile, DEFAULT_OUT)
})

test('入口:产物作为普通脚本可执行,自注册 id 等于包名', async () => {
  const source = await readFile(join(PACKAGE_ROOT, 'lib', 'client.js'), 'utf8')
  let entry = null
  const context = { window: { __ModuleLoader__: { load: (value) => (entry = value) } } }
  context.globalThis = context
  vm.runInNewContext(source, context)
  assert.equal(entry?.id, '@mzzsfy/dsh-run-dashboard')
  assert.equal(typeof entry.factory, 'function')
})

test('入口:面板与配置编辑器在同一次自注册里交出', async () => {
  const { materialize } = await import('./helpers/client-host.mjs')
  const { exports } = await materialize()
  assert.deepEqual(exports.inject, ['slots', 'sessions', 'workspaces'])
  assert.equal(typeof exports.apply, 'function')
  // 编辑器走同一次自注册,不再有第二个 exports 子路径
  assert.equal(typeof exports.editor.openConfigEditor, 'function')
  assert.equal(typeof exports.editor.mountOverlay, 'function')
})
