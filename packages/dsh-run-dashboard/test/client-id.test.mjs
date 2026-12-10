// client.js 守卫:注册 id 与 data-plugin 都必须是完整 npm 名,样式注入点必须自带标记。
// loader 按 graph row id(完整包名)匹配注册, 短名即加载失败;
// 样式注入缺 data-plugin 会被宿主 claimStyles 误归属给后续材质化插件, 其 HMR 重建即整批误删。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import assert from 'node:assert/strict'

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const { name } = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'))
const CLIENT = join(PKG_ROOT, 'src', 'client.js')
// 包名只有一个事实源:顶层 MODULE_ID 常量。注册点、样式标记、list 槽条目 id 全部引用它,
// 三处不再各自写字面量(宿主 claimStyles/removeOwnedStyles 按值比对,常量求值后的值仍逐字相等)
const MODULE_ID_DECL = new RegExp(`^const MODULE_ID = '${name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}'$`, 'mu')

test('client.js 注册 id 为完整包名', () => {
  const source = readFileSync(CLIENT, 'utf8')
  const match = source.match(/__ModuleLoader__\.load\(\{\s*id:\s*([A-Za-z_$][\w$]*|'([^']+)')/)
  assert.ok(match, 'client.js 缺少 __ModuleLoader__.load 注册')
  if (match[2] !== undefined) assert.equal(match[2], name)
  else assert.match(source, MODULE_ID_DECL, '注册 id 经常量时,常量声明必须逐字等于包名')
})

test('client.js 样式注入自带 data-plugin', () => {
  const source = readFileSync(CLIENT, 'utf8')
  // 两个样式表:浮层样式(顶层 MODULE_ID)与设置分区样式(镜像段内,与独立模块同源)
  const injections = source.split("createElement('style')").length - 1
  assert.ok(injections > 0, 'client.js 无样式注入点')
  // 标记按各自的包名常量补:浮层用 MODULE_ID,分区用 SETTINGS_MODULE_ID,复用与新建两条路径各一次
  const marked = source.split("setAttribute('data-plugin', MODULE_ID)").length - 1
    + source.split("setAttribute('data-plugin', SETTINGS_MODULE_ID)").length - 1
  assert.ok(marked >= injections, '每个样式注入点都必须自带 data-plugin(值=注册包名), 防宿主 claimStyles 误归属后随他插件 HMR 整批误删')
})

// 包名以逐字字面量出现的地方只有两处:MODULE_ID 的声明(唯一事实源)与测试可读的注释之外没有第三处
test('client.js 包名只有一个字面量事实源', () => {
  const source = readFileSync(CLIENT, 'utf8')
  const literals = source.split(`'${name}'`).length - 1
  assert.equal(literals, 1, '包名字面量只能出现在 MODULE_ID 声明里,注册点与标记一律引用它')
  assert.match(source, MODULE_ID_DECL)
})

test('client.js 导航图标声明走 __navicIcons/__navicIconQueue 样板', () => {
  const source = readFileSync(CLIENT, 'utf8')
  assert.match(source, /__navicIcons\s*!==\s*undefined[^]*?__navicIcons\.register\(/)
  assert.match(source, /Array\.isArray\(window\.__navicIconQueue\)/)
  assert.match(source, /__navicIconQueue\s*=\s*\[/)
})

// CSS 只引宿主 --dsw-alias-* / --dsw-radius-* 槽位,var() 内禁字面 fallback,规则内禁裸 hex/rgb
test('client.js 样式只用宿主色彩槽位,无字面 fallback 与裸色值', () => {
  const source = readFileSync(CLIENT, 'utf8')
  const css = source.slice(source.indexOf('const CSS = `'), source.indexOf('/* SBUILD-END */'))
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, '规则内禁止裸 hex')
  assert.doesNotMatch(css, /\brgba?\(/, '规则内禁止裸 rgb')
  assert.doesNotMatch(css, /var\([^)]*,[^)]*\)/, 'var() 内禁止字面 fallback')
})
