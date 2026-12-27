import test from 'node:test'
import assert from 'node:assert/strict'
import { renderToolGateCard } from './client-render.mjs'

const STATE = {
  enabled: true,
  collapse: true,
  allowlist: ['read'],
  unknownAllowlisted: [],
  tools: [
    {
      name: 'read_image',
      layers: 1,
      deferredLayers: 1,
      layerLabels: ['global'],
      inAllowlist: false,
      implicit: false,
      description: '读取图片。',
      params: [{ name: 'file_path', type: 'string', required: true, description: '图片路径' }],
    },
    {
      name: 'read',
      layers: 2,
      deferredLayers: 0,
      layerLabels: ['global', 'agent#1'],
      inAllowlist: true,
      implicit: false,
      description: '读取文件内容。\n支持按行偏移与行数限制。',
      params: [
        { name: 'file_path', type: 'string', required: true, description: '目标文件路径' },
        { name: 'offset', type: 'number', required: false, description: '起始行' },
      ],
    },
    {
      name: 'tool_search',
      layers: 1,
      deferredLayers: 0,
      layerLabels: ['global'],
      inAllowlist: false,
      implicit: true,
      description: '按正则检索工具定义。',
      params: [{ name: 'pattern', type: 'string', required: true, description: '检索正则' }],
    },
    {
      name: 'web_fetch',
      layers: 1,
      deferredLayers: 1,
      layerLabels: ['global'],
      inAllowlist: false,
      implicit: false,
      description: '抓取网页内容。',
      params: [{ name: 'url', type: 'string', required: true, description: '目标地址' }],
    },
  ],
}

const inputOf = (ui, name) => ui.all()
  .find((node) => node.tag === 'input' && node.props['aria-label'] === `预载说明 ${name}`)

test('TOOL-01 取消预载不改权限，写失败恢复上次确认的开关', async () => {
  const writes = []
  const ui = await renderToolGateCard(STATE, async (_, init) => {
    if (!init) return { ok: true, json: async () => STATE }
    writes.push(JSON.parse(init.body))
    return { ok: false, json: async () => ({ error: '写入被拒绝' }) }
  })
  assert.match(ui.text(ui.tree), /预载.*按需查.*宿主禁用.*不能调用/)
  inputOf(ui, 'read').props.onChange({ target: { checked: false } })
  await new Promise(setImmediate)
  assert.deepEqual(writes, [{ allowlist: [] }])
  assert.equal(inputOf(ui, 'read').props.checked, true)
  assert.match(ui.text(ui.byClass('tg-error')[0]), /写入被拒绝.*重试/)
})

test('TOOL-01 读取拒绝后停止加载，不展示可操作的默认开关', async () => {
  const ui = await renderToolGateCard(STATE, async () => ({ ok: false, status: 401, json: async () => ({}) }))
  assert.match(ui.text(ui.tree), /重试.*401/)
  assert.equal(ui.byClass('tg-skeleton').length, 0)
  assert.equal(ui.byClass('tg-switch').length, 0)
})

test('TOOL-03 成功码但状态不完整时提供重新读取入口', async () => {
  let calls = 0
  const ui = await renderToolGateCard(STATE, async () => ({ ok: true, json: async () => ++calls === 1 ? {} : STATE }))
  assert.match(ui.text(ui.tree), /读取失败/)
  ui.click(ui.all().find(node => node.tag === 'button' && ui.text(node).includes('重试')))
  await new Promise(setImmediate)
  assert.equal(inputOf(ui, 'read').props.checked, true)
  assert.equal(ui.byClass('tg-error').length, 0)
})

test('TOOL-05 工具行和详情字段异常时拒绝整份列表，重试才展示完整开关', async (t) => {
  const tool = STATE.tools[0]
  const param = tool.params[0]
  const badRow = fields => ({ tools: [STATE.tools[1], { ...tool, ...fields }] })
  const cases = {
    空行: { tools: [null] }, 无名行: { tools: [{}] }, 空白名: badRow({ name: ' ' }),
    层标签非数组: badRow({ layerLabels: 'global' }), 非法标签: badRow({ layerLabels: [{}] }),
    层数非整数: badRow({ layers: '1' }), 超出层数: badRow({ deferredLayers: 2 }),
    工具描述非文本: badRow({ description: {} }), 非法勾选: badRow({ inAllowlist: 'false' }),
    非法常驻标记: badRow({ implicit: 0 }), 参数非列表: badRow({ params: {} }),
    参数空行: badRow({ params: [null] }), 缺参数名: badRow({ params: [{}] }),
    参数类型非文本: badRow({ params: [{ ...param, type: [] }] }),
    参数说明非文本: badRow({ params: [{ ...param, description: {} }] }),
    必填标志非布尔: badRow({ params: [{ ...param, required: 1 }] }),
    非法名单: { allowlist: ['read', null] }, 非法未知名单: { unknownAllowlisted: [{}] },
  }
  for (const [label, invalid] of Object.entries(cases)) await t.test(label, async () => {
    const requests = []
    const ui = await renderToolGateCard(STATE, async (_, init) => {
      requests.push(init?.method ?? 'GET')
      return { ok: true, json: async () => requests.length === 1 ? { ...STATE, ...invalid } : STATE }
    })
    assert.match(ui.text(ui.tree), /状态读取失败/)
    assert.equal(ui.byClass('tg-switch').length, 0)
    ui.click(ui.all().find(node => node.tag === 'button' && ui.text(node) === '重试'))
    await new Promise(setImmediate)
    assert.deepEqual(requests, ['GET', 'GET'])
    assert.equal(inputOf(ui, 'read').props.checked, true)
    assert.equal(ui.byClass('tg-error').length, 0)
  })
})

test('TOOL-05 合法空列表保留空态；写回详情异常不替换已确认的选择', async () => {
  const empty = await renderToolGateCard({ ...STATE, allowlist: [], tools: [] })
  assert.match(empty.text(empty.tree), /已选 0 项.*可选 0 项/)
  const ui = await renderToolGateCard(STATE, async (_, init) => ({ ok: true,
    json: async () => init ? { ...STATE, allowlist: [], tools: [{}] } : STATE,
  }))
  inputOf(ui, 'read').props.onChange({ target: { checked: false } })
  await new Promise(setImmediate)
  assert.match(ui.text(ui.byClass('tg-error')[0]), /未能确认保存/)
  assert.equal(inputOf(ui, 'read').props.checked, true)
})

test('TOOL-02 区分可选、常驻与未注册预载项；切换不丢旧配置', async () => {
  const state = { ...STATE, allowlist: ['read', 'missing', 'tool_search'], unknownAllowlisted: ['missing'],
    tools: STATE.tools.map(tool => tool.implicit ? { ...tool, inAllowlist: true } : tool) }
  let saved
  const ui = await renderToolGateCard(state, async (_, init) => {
    if (init) saved = JSON.parse(init.body)
    return { ok: true, json: async () => state }
  })
  assert.match(ui.text(ui.tree), /已选 1 项.*可选 3 项/)
  assert.match(ui.text(ui.tree), /未注册.*missing/)
  inputOf(ui, 'read_image').props.onChange({ target: { checked: true } })
  assert.deepEqual(saved.allowlist, ['read', 'missing', 'tool_search', 'read_image'])
})

test('卡片渲染:行头带描述悬停与展开状态,点击后才出现详情(SC-15)', async () => {
  const ui = await renderToolGateCard(STATE)
  assert.equal(ui.byClass('tg-tool__head').length, STATE.tools.length)

  const head = ui.findHead('web_fetch')
  assert.equal(head.props.title, '抓取网页内容。')
  // 名称按完整匹配定位:read 与 read_image 前缀不串行
  assert.equal(ui.findHead('read').props.title, '读取文件内容。\n支持按行偏移与行数限制。')
  assert.equal(ui.findHead('read_image').props.title, '读取图片。')
  assert.equal(head.props['aria-expanded'], false)
  assert.equal(ui.byClass('tg-tool__detail').length, 0)

  ui.click(head)
  const opened = ui.findHead('web_fetch')
  assert.equal(opened.props['aria-expanded'], true)
  const details = ui.byClass('tg-tool__detail')
  assert.equal(details.length, 1)
  assert.match(ui.text(details[0]), /抓取网页内容。/)
  assert.match(ui.text(details[0]), /defer 1\/1/)
  assert.match(ui.text(details[0]), /global/)
  assert.match(ui.text(details[0]), /未选预载/)

  ui.click(opened)
  assert.equal(ui.byClass('tg-tool__detail').length, 0)
})

test('卡片渲染:详情含参数名/类型/必填/参数说明(SC-15)', async () => {
  const ui = await renderToolGateCard(STATE)
  ui.click(ui.findHead('read'))
  const detailText = ui.text(ui.byClass('tg-tool__detail')[0])
  assert.match(detailText, /file_path/)
  assert.match(detailText, /string/)
  assert.match(detailText, /必填/)
  assert.match(detailText, /目标文件路径/)
  assert.match(detailText, /读取文件内容。/)
  assert.match(detailText, /global \/ agent#1/)
})

test('卡片渲染:开关回显白名单,隐式折叠入口锁定(SC-15/SC-22)', async () => {
  const ui = await renderToolGateCard(STATE)
  assert.equal(inputOf(ui, 'read').props.checked, true)
  assert.equal(inputOf(ui, 'read').props.disabled, false)
  assert.equal(inputOf(ui, 'web_fetch').props.checked, false)
  assert.equal(inputOf(ui, 'tool_search').props.disabled, true)
  assert.equal(inputOf(ui, 'tool_search').props.checked, true)
  assert.match(ui.text(ui.findHead('tool_search')), /折叠入口 · 常驻/)
})

test('卡片渲染:无描述工具给出占位文案,不渲染空 title', async () => {
  const state = {
    ...STATE,
    tools: [{ name: 'ghost', layers: 1, deferredLayers: 1, layerLabels: ['global'], inAllowlist: false, implicit: false, description: '', params: [] }],
  }
  const ui = await renderToolGateCard(state)
  const head = ui.findHead('ghost')
  assert.equal(head.props.title, undefined)
  ui.click(head)
  assert.match(ui.text(ui.byClass('tg-tool__detail')[0]), /该工具未提供描述/)
  assert.match(ui.text(ui.byClass('tg-tool__detail')[0]), /无参数/)
})
