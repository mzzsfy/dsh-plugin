// 总览工具条布局:主区不按 max-content 撑满溢出,侧区不靠 auto 外边距甩到右下角,日期输入引用定宽常量防同行两框不等宽,pill 组不可被压缩。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CLIENT_SOURCE } from './client-eval.mjs'

// 模板串 ${...} 含右花括号,规则体需允许嵌套一层花括号
const rule = (selector) => CLIENT_SOURCE.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\{((?:[^{}]|\\$\\{[^}]*\\})*)\\}`))?.[1] ?? ''
const overviewRule = (selector) => rule(`.ud-overview-toolbar ${selector}`)
const constant = (name) => Number(CLIENT_SOURCE.match(new RegExp(`^const ${name} = (\\d+)$`, 'm'))?.[1])

test('Given 总览工具条主区 When 读取 flex 基准 Then 不以 max-content 撑满导致溢出', () => {
  const declaration = overviewRule('.ud-toolbar-main')
  assert.ok(declaration, '缺少 .ud-overview-toolbar .ud-toolbar-main 规则')
  assert.ok(!/flex-basis:max-content/.test(declaration), '主区 flex-basis 不应为 max-content(比容器宽即溢出)')
  assert.match(declaration, /flex:(?:\d+ ){2}0(?:;|$)/, '主区应按 flex:<grow> <shrink> 0 可收缩到容器宽')
})

test('Given 总览工具条侧区 When 读取外边距 Then 不用 margin-left:auto 贴右', () => {
  const base = rule('.ud-toolbar-side')
  const override = overviewRule('.ud-toolbar-side')
  assert.ok(base && override, '缺少 .ud-toolbar-side 规则')
  assert.doesNotMatch(`${base}${override}`, /margin-left:auto/, '侧区不应以 auto 外边距推到行尾(换行后孤悬右下)')
})

test('Given 总览工具条主区换行 When 读取侧区对齐 Then 固定贴首行顶而非随整条居中漂移', () => {
  const override = overviewRule('.ud-toolbar-side')
  assert.match(override, /align-self:flex-start/, '侧区应顶对齐首行(align-self:center 会随主区换行下移)')
  assert.match(override, /margin-top:\$\{SIDE_TOP_OFFSET\}px/, '侧区下移量应引用 SIDE_TOP_OFFSET 常量')
  assert.match(rule('.ud-toolbar .ud-group'), new RegExp(`padding:\\$\\{SEG_GROUP_PADDING\\}px`), 'pill 组内边距应引用常量')
  assert.match(rule('.ud-toolbar .ud-seg-item'), new RegExp(`height:\\$\\{SEG_ITEM_HEIGHT\\}px`), 'pill 按钮高度应引用常量')
  assert.match(overviewRule('.ud-toolbar-side .ud-btn--text'), new RegExp(`height:\\$\\{SIDE_BUTTON_HEIGHT\\}px`), '侧区按钮高度应引用常量')
  const names = ['SEG_ITEM_HEIGHT', 'SEG_GROUP_PADDING', 'SIDE_BUTTON_HEIGHT', 'SEG_GROUP_HEIGHT', 'SIDE_TOP_OFFSET']
  const declarations = names.map((name) => {
    const expr = CLIENT_SOURCE.match(new RegExp(`^const ${name} = (.+)$`, 'm'))?.[1]
    assert.ok(expr, `缺少常量 ${name}`)
    return `const ${name} = ${expr};`
  })
  const evaluated = new Function(`${declarations.join('\n')}return { ${names.join(', ')} }`)()
  assert.equal(evaluated.SEG_GROUP_HEIGHT, evaluated.SEG_ITEM_HEIGHT + evaluated.SEG_GROUP_PADDING * 2, 'pill 组高应为按钮高加双侧内边距')
  assert.equal(evaluated.SIDE_TOP_OFFSET, (evaluated.SEG_GROUP_HEIGHT - evaluated.SIDE_BUTTON_HEIGHT) / 2, '侧区偏移应为 pill 组与侧区按钮的中心差')
  assert.ok(Number.isInteger(evaluated.SIDE_TOP_OFFSET) && evaluated.SIDE_TOP_OFFSET >= 0, '偏移应为非负整数,否则落不到整像素')
})

test('Given 自定义范围输入 When 读取尺寸 Then 两个日期框引用定宽常量且不参与 flex 伸缩', () => {
  const input = rule('.ud-date-input')
  const dateTimeInput = rule('.ud-date-input[type=datetime-local]')
  assert.ok(input && dateTimeInput, '缺少 .ud-date-input 规则')
  assert.match(input, /width:\$\{DATE_INPUT_WIDTH\}px/, '日期输入宽度应引用 DATE_INPUT_WIDTH 常量(空值下带 max/min 属性的两框原生宽度不等)')
  assert.match(dateTimeInput, /width:\$\{DATE_TIME_INPUT_WIDTH\}px/, '日期时间输入应引用更长的 DATE_TIME_INPUT_WIDTH 常量')
  const dateWidth = constant('DATE_INPUT_WIDTH')
  const dateTimeWidth = constant('DATE_TIME_INPUT_WIDTH')
  assert.ok(dateWidth > 0 && dateTimeWidth > dateWidth, '日期时间输入含时分,宽度必须大于纯日期输入')
  assert.match(input, /flex:none/, '日期输入不应作为 flex item 被拉伸')
  const range = rule('.ud-custom-range')
  assert.match(range, /flex:none/, '范围容器应按内容宽,不被主区拉伸')
})

test('Given 工具条 pill 组 When 读取伸缩 Then 不被压缩且保留内部换行', () => {
  const base = rule('.ud-group')
  const override = overviewRule(':is(.ud-group,.ud-custom-range)')
  assert.ok(base && override, '缺少 .ud-group 规则')
  assert.match(base, /flex:none/, 'pill 组应按内容宽,不被压缩到按钮换行')
  assert.match(override, /flex-wrap:wrap/, '窄容器下 pill 组整组换行')
})
