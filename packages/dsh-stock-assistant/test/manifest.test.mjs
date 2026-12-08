import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
const read = path => readFile(new URL(path, import.meta.url), 'utf8')
test('装配守卫：生产client无打包依赖/React副本，公共依赖external，独立数据域不写settings', async () => {
  const manifest = JSON.parse(await read('../package.json'))
  const client = await read('../src/client.js'), host = await read('../src/index.js')
  assert.match(client, /id: '@mzzsfy\/dsh-stock-assistant'/)
  assert.ok(manifest.dsh.client.external.includes('@mzzsfy/dsh-common-tools/client'))
  assert.equal(manifest.dependencies.react, undefined)
  assert.equal(manifest.dependencies.esbuild, undefined)
  assert.equal((client.match(/createElement\('style', \{/g) || []).length, (client.match(/createElement\('style', \{ 'data-plugin': '@mzzsfy\/dsh-stock-assistant'/g) || []).length)
  assert.doesNotMatch(host, /export const Config|configEditor|settings\.register|settings\.update/)
  // 显示偏好(悬浮窗位置、辅助线开关)允许放 localStorage: 放宿主 schema 每加一个开关都要重启宿主。
  // 但只能经 readPref/writePref 这两个封装读写, 且 key 必须是 ssb- 前缀, 别把业务数据也塞进浏览器本地
  const prefKeys = [...client.matchAll(/const (FLOAT_KEY|GUIDE_KEY|ALERT_PREF_KEY) = '([^']+)'/g)].map(m => m[2])
  assert.deepEqual(prefKeys.sort(), ['ssb-float-alert', 'ssb-floating', 'ssb-guides'], '本地显示偏好的 key 集合固定')
  // 连属性访问一起数: 只盯 get/setItem 的话, clear()/removeItem/key 属性/sessionStorage 都能绕过去
  const storageHits = [...client.matchAll(/(?:local|session)Storage\b(\.[A-Za-z]+|\[[^\]]*\])?/g)].map(m => m[0])
  assert.deepEqual(storageHits.filter(hit => hit.startsWith('localStorage')).sort(), ['localStorage.getItem', 'localStorage.setItem'], '持久本地存储只允许显示偏好')
  const receipts = client.slice(client.indexOf('const writeStorageKey'), client.indexOf('function forgetWrite'))
  assert.ok(receipts.includes('window.sessionStorage'))
  assert.doesNotMatch(client.replace(receipts, ''), /sessionStorage\b/, '页签存储只用于未决写入编号')
  assert.doesNotMatch(client, /indexedDB/, '业务数据只存宿主')
  // 光固定两个常量的值不够: 再来一个 key 只要复用 readPref 就能绕过 key 集合的约束
  const literalCalls = [...client.matchAll(/(?:readPref|writePref)\(\s*['"]/g)]
  assert.deepEqual(literalCalls, [], 'readPref/writePref 只接受常量 key, 不接受就地写的字面量')
  assert.doesNotMatch(client, /sidebarRight|sessionId|new WebSocket/)
  assert.match(client, /\.ssb-switch input\[type="checkbox"\]:checked/)
  assert.match(client, /\.ssb-switch input\[type="checkbox"\]:focus-visible/)
  assert.match(client, /\.ssb-switch input\[type="checkbox"\]:disabled/)
})

test('vendor lightweight-charts 落地防漂移', async () => {
  const manifest = JSON.parse(await read('../package.json'))
  assert.equal(manifest.dependencies['lightweight-charts'], '^5.2.1')
  const vendorPath = new URL('../vendor/lightweight-charts.standalone.production.js', import.meta.url)
  const bytes = (await stat(vendorPath)).size
  assert.ok(bytes > 150 * 1024 && bytes < 300 * 1024, '体积 150-300KB 区间防误替换')
  // standalone UMD 必须暴露全局 LWC 工厂(设计: window.LightweightCharts 或 createChart 挂全局)
  const head = await read('../vendor/lightweight-charts.standalone.production.js')
  assert.ok(head.includes('createChart'), 'UMD 必须含 createChart 工厂')
})

// 行情工具面是宿主侧能力: defineTool 是版本脆弱的模块级导出, 按 dsh-api-alignment 规约
// 必须声明 peer 并对齐最低引入版本, 且用 ctx.inject 门控而不是静态假设 tools 服务在场
test('行情工具面：peer 声明与注入门控齐全', async () => {
  const manifest = JSON.parse(await read('../package.json'))
  const host = await read('../src/index.js')
  assert.ok(manifest.peerDependencies?.['@deepseek-ai/dsh-tools'], '需声明 @deepseek-ai/dsh-tools peer')
  assert.match(host, /ctx\.inject\(\[?'tools'\]?/, 'tools 服务必须经注入门控')
  assert.match(host, /createMarketTools/)
  // 注入的工具最多两个: 逐个注册并整体开关
  assert.match(host, /definitions\.map\(definition => tctx\.tools\.register\(definition\)\)/)
  // 默认不注入: 注册与否必须由设置开关决定, 且订阅控制变更让拨动立即生效
  assert.match(host, /preferences\.toolEnabled/, '注册前必须读设置开关')
  assert.match(host, /onChange\.add/, '开关拨动要立即生效')
})
