// Client 半区守卫:样式注入必须自带 data-plugin,且注册协议符合宿主约定。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const CLIENT_PATH = new URL('../src/client.js', import.meta.url)
const PACKAGE_NAME = '@mzzsfy/dsh-run-dashboard'

test('样式注入:每个 createElement("style") 都带 data-plugin 标记', async () => {
  const source = await readFile(CLIENT_PATH, 'utf8')
  const created = source.match(/createElement\('style'\)/g) ?? []
  const marked = source.match(/setAttribute\('data-plugin'/g) ?? []
  assert.ok(created.length > 0, '必须存在样式注入点')
  assert.equal(marked.length >= created.length, true, `样式注入点 ${created.length} 个,标记 ${marked.length} 处`)
})

test('样式注入:标记值等于包名', async () => {
  const source = await readFile(CLIENT_PATH, 'utf8')
  assert.ok(source.includes(`const PACKAGE_NAME = '${PACKAGE_NAME}'`), '包名常量必须是本包 npm 名')
})

test('样式注入:原位复用路径也补标记', async () => {
  const source = await readFile(CLIENT_PATH, 'utf8')
  // 找到 ensureStyle 里的 existing 分支,确认它调用了 setAttribute
  const index = source.indexOf('const existing = doc.getElementById(STYLE_ID)')
  assert.ok(index > 0, '必须存在原位复用分支')
  const branch = source.slice(index, index + 200)
  assert.ok(branch.includes("setAttribute('data-plugin'"), '复用旧节点时必须补打标记')
})

test('注册协议:交出 inject 与 apply', async () => {
  const source = await readFile(CLIENT_PATH, 'utf8')
  assert.ok(source.includes("inject: ['slots', 'sessions', 'workspaces']"), '必须声明 slots 与 sessions 注入')
  assert.ok(source.includes('apply(ctx)'), '必须提供 apply')
})

test('入口形态:不注册主页导航入口,只有悬浮球与设置分区', async () => {
  const source = await readFile(CLIENT_PATH, 'utf8')
  // 第 1 节:不提供运行看板主页、主页导航入口
  assert.equal(source.includes("ctx.slots.inject('main'"), false, '不能注册中央主面板')
  assert.equal(source.includes("'sidebar.panellist'"), false, '不能注册侧栏入口')
  // 主入口是悬浮球
  assert.ok(source.includes('rd-ball'), '必须有悬浮球')
  assert.ok(source.includes('document.body.appendChild') || source.includes('body.appendChild'), '悬浮球挂在 body 上')
  // 管理入口是设置分区:宿主声明的是 settings.section
  assert.ok(source.includes("ctx.slots.inject('settings.section'"), '必须注册设置分区')
  assert.equal(source.includes("ctx.slots.inject('plugins.bundle.config'"), false, '不能在插件侧重复注册设置卡')
})

test('注册协议:effect 工厂交付清理函数', async () => {
  const source = await readFile(CLIENT_PATH, 'utf8')
  assert.ok(source.includes('return () => {'), 'effect 必须返回清理函数')
  assert.ok(source.includes('disposeRoot?.()'), '清理时必须卸载悬浮根')
  assert.ok(source.includes('getElementById(STYLE_ID)?.remove()'), '清理时必须移除样式节点')
})

test('会话:请求带上宿主当前会话头', async () => {
  const source = await readFile(CLIENT_PATH, 'utf8')
  // 不带这个头,服务端只能回落到装配期目录,「跟随宿主当前会话」就断了
  assert.ok(source.includes("const SESSION_HEADER = 'x-dsh-session-id'"), '必须定义会话头')
  assert.ok(source.includes('headers[SESSION_HEADER] = currentSessionId'), '请求必须带上会话头')
  assert.ok(source.includes('mainView'), '会话按 mainView 引用判定')
})

test('模块格式:用 __ModuleLoader__ 自注册', async () => {
  const source = await readFile(CLIENT_PATH, 'utf8')
  assert.ok(source.includes('window.__ModuleLoader__.load({'), '必须走自注册格式')
  assert.ok(source.includes(`id: '${PACKAGE_NAME}'`), '注册 id 必须是包名')
  assert.ok(source.includes("require('react')"), 'React 从模块表解析')
})
