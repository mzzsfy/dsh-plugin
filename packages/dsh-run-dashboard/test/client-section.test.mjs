// T5 设置分区接线:宿主设置页里的「运行看板」分区,以及双 React 根的同步契约。
//
// 这里守四件事:
//   1. 分区条目:name / id / order / label 由常量给,order 排在 maintain(45)与 session-manager(46)之后;
//   2. 缺插槽的降级:宿主没这个插槽时只打一条 console.warn,不注册、不抛错,悬浮层与代码详情页按钮照常;
//   3. 悬浮窗里没有任何设置入口(入口按钮、模态外壳、设置开关全部删除),它只管运行与查看;
//   4. 双根同步:配置名单是两棵树外面的一份实体,实例列表是两棵树共用的一个数据源。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { bootClient, panelOf } from './support/client-harness.mjs'

const SETTINGS_SLOT = 'settings.section'
const OVERLAY_SLOT = 'shell.overlay'
const DOCUMENT_SLOT = 'sidebar.right.tab.document.actions'
const MODULE_ID = '@mzzsfy/dsh-run-dashboard'

// apply 的可观测面:每个 effect 立即执行,slots 的 inject/register 记下条目
function applyHarness(module) {
  const registered = []
  const unmounted = []
  const injected = []
  const thrown = []
  const ctx = {
    effect: (factory, label) => {
      try {
        return factory()
      } catch (error) {
        thrown.push({ label, error })
        return () => {}
      }
    },
    slots: {
      inject(name, factory) { injected.push(name); return factory() },
      register(entry, component) {
        registered.push({ entry, component })
        return () => { unmounted.push(entry.name) }
      },
    },
  }
  module.apply(ctx)
  return { registered, unmounted, injected, thrown }
}

const HEADS = ['--rd-accent', '--rd-card', '--rd-text', '--rd-border', '--rd-radius-md']

test('分区条目:name=settings.section, id 是完整包名, order 47 排在既有两个分区之后, label 运行看板', () => {
  const { module } = bootClient()
  const { registered, injected, thrown } = applyHarness(module)
  assert.equal(thrown.length, 0, '全都成功时不应有任何异常被吞掉')
  assert.ok(injected.includes(SETTINGS_SLOT), '必须向 settings.section 注入')
  const found = registered.find((item) => item.entry.name === SETTINGS_SLOT)
  assert.ok(found !== undefined, '必须注册一个设置分区条目')
  assert.equal(found.entry.id, MODULE_ID, 'id 用完整包名,宿主按它排序与去重')
  assert.equal(found.entry.order, 47, 'order 排在 maintain 45 与 session-manager 46 之后')
  assert.equal(found.entry.label, '运行看板')
  assert.equal(typeof found.component, 'function', '分区渲染函数')
  // 三个插槽各注册一份,彼此并列
  const names = registered.map((item) => item.entry.name)
  for (const slot of [OVERLAY_SLOT, SETTINGS_SLOT, DOCUMENT_SLOT]) assert.ok(names.includes(slot), '缺少 ' + slot)
})

test('缺插槽降级:宿主不认识 settings.section 时分区不注册,悬浮层照常', () => {
  const { module } = bootClient()
  const registered = []
  const injected = []
  const thrown = []
  const ctx = {
    effect: (factory) => {
      try { return factory() } catch (error) { thrown.push(error); return () => {} }
    },
    slots: {
      // 宿主同一口径:没有这个插槽就不执行 inject 回调(分区因此缺席,其余两项照常)
      inject(name, factory) { injected.push(name); if (name === SETTINGS_SLOT) return () => {}; return factory() },
      register(entry) { registered.push(entry.name); return () => {} },
    },
  }
  module.apply(ctx)
  assert.equal(thrown.length, 0, '缺插槽不得抛错')
  assert.ok(!registered.includes(SETTINGS_SLOT), '不得注册分区')
  assert.ok(registered.includes(OVERLAY_SLOT), '悬浮层照常注册')
  assert.ok(registered.includes(DOCUMENT_SLOT), '代码详情页按钮照常注册')
})

test('槽服务形状不对:打一条带 LOG_TAG 的 warn 并禁用,不抛错', () => {
  const warnings = []
  const original = console.warn
  console.warn = (...args) => { warnings.push(args.map(String).join(' ')) }
  try {
    const { module } = bootClient()
    const { registered, thrown } = applyHarness({
      ...module,
      apply(ctx) {
        return module.apply({ effect: ctx.effect })
      },
    })
    assert.equal(thrown.length, 0, '缺 slots 服务不得抛错')
    assert.equal(registered.length, 0)
  } finally {
    console.warn = original
  }
  // 公共 client 缺依赖与总线降级各一条,与本节无关;插槽那条只看带槽名的那类
  const slotWarnings = warnings.filter((line) => line.includes('宿主槽服务形状不匹配'))
  assert.equal(slotWarnings.length, 3, '三个插槽各打一条告警:' + slotWarnings.join('|'))
  for (const line of slotWarnings) assert.match(line, /\[dsh-run-dashboard\]/u, '降级告警必须带 LOG_TAG')
  assert.ok(slotWarnings.some((line) => line.includes('设置分区停用')), '分区停用的告警文案要能认出是哪一块')
})

test('分区渲染:根节点自带一整套 --rd-* 令牌,不带遮罩与 dialog 语义', () => {
  // 宿主设置页不在浮层作用域里:浮层根上的 token 到不了这棵树,分区必须自己重挂一份
  const { module, fake } = bootClient()
  const { registered } = applyHarness(module)
  const component = registered.find((item) => item.entry.name === SETTINGS_SLOT).component
  // 注册进插槽的是分区组件:外层 h(RunDashboardSettings) 只是 createElement 的包装,
  // 分区组件再把共享实体与实例列表递给面板入口,面板入口直接就是实现本体(不经 Context
  // ——分区跑在宿主设置页的 React 根里,那份 React 未必是同一次注入的副本)
  const element = fake.render(component, {})
  assert.equal(typeof element.type, 'function', '注册项渲染出分区组件')
  const panel = fake.render(element.type, element.props)
  assert.equal(panel.type, panelOf(fake), '分区组件渲染出面板入口')
  const tree = panel.type(panel.props)
  assert.equal(tree.type, 'div', '分区根自己就是一整个分区')
  assert.equal(tree.props.className, 'rd-set', '根节点类名要在 CSS 里挂令牌')
  assert.equal(tree.props['data-slot'], 'run-dashboard-settings')
  assert.equal(tree.props['aria-modal'], undefined, '分区不是模态')
  // 镜像段把样式表按行拼接后随模块导出(ESM 原始文件里是字符串数组),这里统一按字符串核对
  const css = String(module.__testing.SETTINGS_CSS)
  const rootRule = css.split(String.fromCharCode(10)).find((line) => line.startsWith('.rd-set{'))
  assert.ok(rootRule !== undefined, '必须有 .rd-set 根规则')
  for (const token of HEADS) assert.ok(rootRule.includes(token), '分区根必须重挂 ' + token)
  assert.ok(!css.includes('position:fixed'), '分区不得自带遮罩')
})

test('双根同步:配置名单一份实体,实例列表一个数据源', () => {
  const { module } = bootClient()
  const testing = module.__testing
  assert.equal(typeof testing.configsStore.refresh, 'function', '配置名单实体必须暴露 refresh')
  assert.equal(typeof testing.configsStore.subscribe, 'function')
  assert.equal(typeof testing.configsStore.getSnapshot, 'function')
  // 悬浮球的候选列表与设置分区读的是同一个实体实例:同一份快照,不存在两套名单
  const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  assert.equal(source.split('settingsModule.createConfigsStore(').length - 1, 1, '名单实体在 factory 里只建一份')
  assert.equal(source.split('settingsModule.createConfigsStore(').length - 1, 1, '名单实体在 factory 里只建一份')
  // 实例列表:分区与悬浮球共用 factory 里的那一个 feed
  assert.match(source, /const feed = sharedRuns/, '两个根都读 sharedRuns')
  assert.equal(source.split('const feed = sharedRuns').length - 1, 2, '悬浮球与分区各一处引用,指向同一个实例')
  assert.equal(source.split('createFeed()').length - 1, 2, 'createFeed 只在定义处与 factory 里各出现一次')
  // 设置分区挂了就订阅、卸载就退订:不常驻轮询
  assert.match(source, /function RunDashboardSettings\(props = \{\}\)[\s\S]{0,400}useSyncExternalStore\(feed\.subscribe/u, '分区用订阅拿实例列表')
})

test('设置改动让悬浮球候选看到新配置:两棵树都经 refresh 刷新同一份实体', () => {
  const settings = readFileSync(new URL('../src/client-settings.js', import.meta.url), 'utf8')
  // 保存 / 复制 / 删除 / 批量导入之后统一走 loadConfigs -> store.refresh
  const saves = settings.split('await loadConfigs()').length - 1
  assert.ok(saves >= 4, '保存 / 复制 / 删除 / 扫描导入都必须在写入后刷新名单,实测只有 ' + saves)
  // 打开候选列表前先刷新一次,再把同一份快照给列表
  const client = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  assert.match(client, /configsStore\.refresh\(\)[\s\S]{0,200}setCandidates\(configsStore\.getSnapshot\(\)\.configurations\)/u, '候选列表读的是刷新后的同一份名单')
})
