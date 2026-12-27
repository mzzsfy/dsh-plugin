// 巡检外部通知纯逻辑:配置校验/归一、IM 目标操作、变更 payload 与直发。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  IM_TARGETS_MAX, buildChangePayload, buildTestPayload, changeBody, imBoundBotIds, imTargetKey,
  isValidImBotId, normalizeImTargets, normalizeNotify, publicNotify, removeImTargetFromList,
  sendImTargets, sendWebhook, toggleImTargetList, unregisterImBotList, validateNotifyPatch,
} from '../src/notify.mjs'

const TARGET_A = { botId: 'wx_aaa', targetId: 'tgt_1' }
const TARGET_B = { botId: 'wx_aaa', targetId: 'tgt_2' }
const TARGET_C = { botId: 'wx_bbb', targetId: 'tgt_1' }

test('配置写侧:webhook 仅接受不含用户信息的 http(s) 地址或空串', () => {
  assert.deepEqual(validateNotifyPatch({ webhookUrl: '  https://hook.example/notify  ' }),
    { ok: true, patch: { webhookUrl: 'https://hook.example/notify' } })
  assert.deepEqual(validateNotifyPatch({ webhookUrl: '' }), { ok: true, patch: { webhookUrl: '' } })
  assert.deepEqual(validateNotifyPatch({ webhookUrl: 'http://127.0.0.1:8080/x' }), { ok: true, patch: { webhookUrl: 'http://127.0.0.1:8080/x' } })
  for (const bad of [1, 'ftp://hook.example/x', 'not a url', 'https://user:pass@hook.example/x', 'https://token:@hook.example/x']) {
    assert.equal(validateNotifyPatch({ webhookUrl: bad }).ok, false, String(bad))
  }
})

test('配置写侧:未知键、非对象、非法 IM 目标与重复项一律拒绝', () => {
  for (const bad of [null, [], 'x', { other: true }]) {
    assert.equal(validateNotifyPatch(bad).ok, false)
  }
  assert.deepEqual(validateNotifyPatch({ imTargets: [TARGET_A, TARGET_C] }),
    { ok: true, patch: { imTargets: [TARGET_A, TARGET_C] } })
  const tooMany = Array.from({ length: IM_TARGETS_MAX + 1 }, (_, index) => ({ botId: 'wx_bot', targetId: 't' + index }))
  for (const bad of [
    { imTargets: 'x' }, { imTargets: tooMany },
    { imTargets: [{ botId: 'wx_aaa' }] },
    { imTargets: [{ botId: 'wx_aaa', targetId: 'tgt_1', extra: 1 }] },
    { imTargets: [{ botId: 'bad id', targetId: 'tgt_1' }] },
    { imTargets: [{ botId: 'wx_aaa', targetId: 'bad/id' }] },
    { imTargets: [TARGET_A, { ...TARGET_A }] },
    { imTargets: [null] }, { imTargets: [[TARGET_A]] },
  ]) {
    assert.equal(validateNotifyPatch(bad).ok, false, JSON.stringify(bad))
  }
  assert.equal(isValidImBotId('wx_aaa'), true)
  assert.equal(isValidImBotId(''), false)
  assert.equal(isValidImBotId('a/b'), false)
})

test('配置读侧:归一化过滤非法目标并去重,面板可见配置不回传 webhook 地址', () => {
  assert.deepEqual(normalizeNotify(null), { webhookUrl: '', imTargets: [] })
  const raw = {
    webhookUrl: '  https://hook.example/x  ',
    imTargets: [TARGET_A, { botId: 'wx_aaa' }, null, TARGET_A, { botId: '', targetId: 'x' }, TARGET_C],
    secret: 'drop',
  }
  assert.deepEqual(normalizeNotify(raw), {
    webhookUrl: 'https://hook.example/x',
    imTargets: [TARGET_A, TARGET_C],
  })
  assert.deepEqual(normalizeImTargets('x'), [])
  const visible = publicNotify(raw)
  assert.deepEqual(visible, { webhookConfigured: true, imTargets: [TARGET_A, TARGET_C] })
  assert.equal('webhookUrl' in visible, false)
  assert.deepEqual(publicNotify({ webhookUrl: '' }), { webhookConfigured: false, imTargets: [] })
})

test('IM 目标列表操作:勾选幂等、移除保序、取消注册清该 bot', () => {
  assert.equal(imTargetKey(TARGET_A), 'wx_aaa/tgt_1')
  assert.deepEqual(toggleImTargetList([], 'wx_aaa', 'tgt_1', true), [TARGET_A])
  const once = toggleImTargetList([], 'wx_aaa', 'tgt_1', true)
  assert.deepEqual(toggleImTargetList(once, 'wx_aaa', 'tgt_1', true), [TARGET_A])
  assert.deepEqual(toggleImTargetList([TARGET_A, TARGET_C], 'wx_aaa', 'tgt_2', true), [TARGET_A, TARGET_C, TARGET_B])
  assert.deepEqual(toggleImTargetList([TARGET_A, TARGET_C], 'wx_bbb', 'tgt_1', false), [TARGET_A])
  assert.deepEqual(removeImTargetFromList([TARGET_A, TARGET_B, TARGET_C], 'wx_aaa', 'tgt_2'), [TARGET_A, TARGET_C])
  assert.deepEqual(unregisterImBotList([TARGET_A, TARGET_B, TARGET_C], 'wx_aaa'), [TARGET_C])
  assert.deepEqual(imBoundBotIds([TARGET_A, TARGET_C, TARGET_B]), ['wx_aaa', 'wx_bbb'])
  const list = [TARGET_A]
  toggleImTargetList(list, 'wx_bbb', 'tgt_1', true)
  assert.deepEqual(list, [TARGET_A], '入参不被修改')
})

test('变更与测试 payload:字段稳定、换行压平、不含额外数据', () => {
  const change = {
    provider: 'echo', model: 'm\n/x', at: 1700000000000,
    from: { id: 'a', name: '旧模型', probability: null },
    to: { id: 'b', name: '新模型', probability: 0.55 },
  }
  assert.equal(changeBody(change), 'echo/m /x：旧模型 → 新模型')
  assert.deepEqual(buildChangePayload(change), {
    text: '模型指纹匹配变更：echo/m /x：旧模型 → 新模型',
    event: 'change', provider: 'echo', model: 'm\n/x', at: 1700000000000,
    from: { id: 'a', name: '旧模型', probability: null },
    to: { id: 'b', name: '新模型', probability: 0.55 },
  })
  assert.equal(changeBody({ ...change, from: { id: 'x', name: '同名' }, to: { id: 'y', name: '同名' } }),
    'echo/m /x：x → y')
  assert.deepEqual(buildTestPayload(), { text: '模型指纹匹配变更：测试通知', event: 'test' })
})

test('sendWebhook:未配置跳过、成功按响应状态、失败脱敏 userinfo', async () => {
  const calls = []
  assert.deepEqual(await sendWebhook({ url: '', payload: {} }), { ok: false, detail: '未配置 webhook' })
  const ok = await sendWebhook({
    url: 'https://hook.example/notify', payload: { text: 'x' },
    fetchImpl: async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200 } },
  })
  assert.deepEqual(ok, { ok: true, detail: 'HTTP 200' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(calls[0].init.body), { text: 'x' })
  const failed = await sendWebhook({
    url: 'https://user:pass@hook.example/notify', payload: {},
    fetchImpl: async (url) => { throw new Error(`connect failed ${url}`) },
  })
  assert.deepEqual(failed, { ok: false, detail: 'connect failed https://***@hook.example/notify' })
  const status = await sendWebhook({
    url: 'https://hook.example/notify', payload: {},
    fetchImpl: async () => ({ ok: false, status: 502 }),
  })
  assert.deepEqual(status, { ok: false, detail: 'HTTP 502' })
})

test('sendImTargets:逐目标结算,成功与错误码各自返回', async () => {
  const sent = []
  const results = await sendImTargets({
    dshIm: {
      async send(botId, targetId, text) {
        sent.push([botId, targetId, text])
        if (targetId === 'tgt_2') throw Object.assign(new Error('offline'), { code: 'bot-not-connected' })
      },
    },
    targets: [TARGET_A, TARGET_B],
    text: 'hello',
  })
  assert.deepEqual(sent, [['wx_aaa', 'tgt_1', 'hello'], ['wx_aaa', 'tgt_2', 'hello']])
  assert.deepEqual(results, [
    { botId: 'wx_aaa', targetId: 'tgt_1', ok: true, detail: 'sent' },
    { botId: 'wx_aaa', targetId: 'tgt_2', ok: false, detail: 'bot-not-connected' },
  ])
  const generic = await sendImTargets({
    dshIm: { async send() { throw new Error('boom') } },
    targets: [TARGET_A], text: 'x',
  })
  assert.deepEqual(generic, [{ botId: 'wx_aaa', targetId: 'tgt_1', ok: false, detail: 'delivery-failed' }])
})
