// 装载契约:宿主按 exports["./client"] 读构建产物,当普通脚本执行。
//
// 静态断言只证明产物长什么样;这里还会真跑一遍宿主那一层:
// 把产物交给 Node 的 vm,给它一份只带 __ModuleLoader__ 的 window,
// 确认恰好注册一次、id 与包名一致、材质化拿到的 factory 交出的导出面就是面板要的那几个成员。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

import { checkClient, loadCallCount, PACKAGE_NAME, PACKAGE_ROOT } from '../scripts/build-client.mjs'
import { clientBundle } from './helpers/client-host.mjs'

const manifest = JSON.parse(await readFile(join(PACKAGE_ROOT, 'package.json'), 'utf8'))

test('装载:exports["./client"] 指向已构建产物,产物目录随包发布', () => {
  assert.equal(manifest.exports['./client'], './lib/client.js')
  assert.ok(manifest.files.includes('lib'), 'npm 包必须带 lib')
  assert.equal(manifest.scripts['build:client'], 'node scripts/build-client.mjs')
  // 产物由仓库既有 esbuild 生成,不在本包 dependencies 里再装一份
  assert.equal(manifest.dependencies?.esbuild, undefined)
})

test('分发：构建和专项测试命令引用的脚本全部随包交付', async () => {
  for (const [name, command] of Object.entries(manifest.scripts)) {
    const script = command.match(/^node (scripts\/\S+\.mjs)(?: |$)/)?.[1]
    if (!script) continue
    assert.ok(manifest.files.includes(script) || manifest.files.includes(dirname(script)), `${name} 缺少 ${script}`)
    await readFile(join(PACKAGE_ROOT, script))
  }
})

test('装载:产物与源码同步,重复构建结果一致', async () => {
  const result = await checkClient()
  assert.equal(result.ok, true, `产物不同步: ${result.reason}`)
  const first = await readFile(join(PACKAGE_ROOT, 'lib', 'client.js'), 'utf8')
  const bundle = await clientBundle()
  assert.ok(bundle.text === first, '重复构建产物必须逐字相同')
})

test('装载:产物恰好一次自注册,id 等于包名', async () => {
  const bundle = await clientBundle()
  assert.equal(loadCallCount(bundle.text), 1)
  assert.ok(bundle.text.includes(`id: '@mzzsfy/dsh-run-dashboard'`) || bundle.text.includes(`id: "@mzzsfy/dsh-run-dashboard"`))
})

test('装载:产物里没有 ESM 语句,也不引用 Node 内建', async () => {
  const bundle = await clientBundle()
  assert.equal(/^\s*(import|export)\s/m.test(bundle.text), false, '产物不能残留静态 import/export')
  assert.equal(/\bimport\s*\(/.test(bundle.text), false, '产物不能有动态 import')
  assert.equal(/from\s+["']node:/.test(bundle.text), false, '产物不能引用 Node 内建')
})

test('装载:宿主用 <script> 方式执行产物后能自注册', async () => {
  const bundle = await clientBundle()
  const clientPath = join(PACKAGE_ROOT, dirname(manifest.exports['./client']), 'client.js')
  let entry = null
  const context = { window: { __ModuleLoader__: { load: (value) => (entry = value) } } }
  context.globalThis = context
  vm.runInNewContext(await readFile(clientPath, 'utf8'), context, { filename: clientPath })
  assert.ok(entry !== null, '执行后必须自注册')
  assert.equal(entry.id, PACKAGE_NAME)
  assert.equal(typeof entry.factory, 'function')
  void bundle
})

test('装载:材质化交出的导出面带 inject 与 apply,测试面完整导出', async () => {
  const { exports } = await import('./helpers/client-host.mjs').then((helper) => helper.materialize())
  assert.deepEqual(exports.inject, ['slots', 'sessions', 'workspaces'])
  assert.equal(typeof exports.apply, 'function')
  // 产物里保留 __testing:它导出几何与日志显示判定等纯函数,几何测试跑的就是这一份
  assert.equal(typeof exports.__testing, 'object')
  for (const name of ['fitPanelRect', 'clampBall', 'badgeTextOf', 'displayModeOf', 'visibleLogLinesOf', 'logActionsVisibleOf']) {
    assert.equal(typeof exports.__testing[name], 'function', `__testing 缺 ${name}`)
  }
})
