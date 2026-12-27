import { test } from 'node:test'
import assert from 'node:assert/strict'

const change = {
  provider: 'echo', model: 'a/$(x)\'"', at: 123,
  from: { id: 'a', name: '旧模型', probability: null },
  to: { id: 'b', name: '新模型', probability: 0.55 },
}

test('宿主机桌面和在线推送各触发一次，外部文本不进入平台脚本', async () => {
  const { notifyChange } = await import('../src/monitor-notify.mjs')
  for (const [platform, executable] of [['win32', 'powershell.exe'], ['darwin', 'osascript'], ['linux', 'notify-send']]) {
    const events = [], commands = []
    await notifyChange(change, { platform, publish: event => events.push(event),
      execute: async (...args) => { commands.push(args) } })
    assert.equal(events.length, 1)
    assert.equal(events[0].at, 123)
    assert.equal(events[0].type, 'change')
    assert.ok(events[0].body.includes(change.model))
    assert.match(events[0].body, /旧模型.*新模型/)
    assert.equal(commands.length, 1)
    const [[file, args, options]] = commands
    assert.equal(file, executable)
    assert.ok(options.timeout > 0)
    assert.ok(!options.shell)
    if (platform === 'win32') {
      assert.equal(options.env.DSH_FP_BODY, events[0].body)
      assert.ok(!args.join(' ').includes(change.model))
    } else {
      assert.equal(args.at(-1), events[0].body)
      assert.ok(args.includes('--'))
    }
  }
})

test('桌面不可用或推送断线均不阻断另一渠道', async () => {
  const { notifyChange } = await import('../src/monitor-notify.mjs')
  const seen = []
  for (const fail of ['browser', 'desktop']) {
    await notifyChange(change, { platform: 'linux', warn() {},
      publish() { if (fail === 'browser') throw new Error('offline'); seen.push('page') },
      async execute() { if (fail === 'desktop') throw new Error('no display'); seen.push('host') },
    })
  }
  assert.deepEqual(seen, ['host', 'page'])
})

const settle = () => new Promise((resolve) => setImmediate(resolve))

test('变更同时推送 webhook 与已选 IM 目标，文本与结构化字段同源', async () => {
  const { notifyChange } = await import('../src/monitor-notify.mjs')
  const events = [], hooks = [], sends = []
  await notifyChange(change, {
    platform: 'linux', publish: event => events.push(event), warn() {},
    execute: async () => { hooks.push('desktop') },
    notifyConfig: { webhookUrl: 'https://hook.example/x', imTargets: [{ botId: 'wx_a', targetId: 't1' }, { botId: 'wx_b', targetId: 't2' }] },
    dshIm: { async send(botId, targetId, text, options) { sends.push({ botId, targetId, text, signal: options?.signal }) } },
    sendWebhookImpl: async ({ url, payload }) => { hooks.push({ url, payload }); return { ok: true, detail: 'HTTP 200' } },
  })
  await settle()
  assert.equal(events.length, 1)
  assert.ok(hooks.includes('desktop'))
  const posted = hooks.find((item) => typeof item === 'object')
  assert.equal(posted.url, 'https://hook.example/x')
  assert.equal(posted.payload.event, 'change')
  assert.equal(posted.payload.text, '模型指纹匹配变更：echo/a/$(x)\'"：旧模型 → 新模型')
  assert.deepEqual(posted.payload.from.id, 'a')
  assert.deepEqual(posted.payload.to.probability, 0.55)
  assert.equal(sends.length, 2)
  assert.deepEqual(sends.map(({ botId, targetId }) => [botId, targetId]), [['wx_a', 't1'], ['wx_b', 't2']])
  assert.ok(sends.every(({ text, signal }) => text === '模型指纹匹配变更：echo/a/$(x)\'"：旧模型 → 新模型' && signal instanceof AbortSignal))
})

test('webhook 与 IM 失败只告警，不阻断桌面通知或另一渠道', async () => {
  const { notifyChange } = await import('../src/monitor-notify.mjs')
  const warns = []
  let desktop = 0, webhook = 0, im = 0
  await notifyChange(change, {
    platform: 'linux', publish() {}, warn: message => warns.push(message),
    execute: async () => { desktop += 1 },
    notifyConfig: { webhookUrl: 'https://user:pass@hook.example/x', imTargets: [{ botId: 'wx_a', targetId: 't1' }] },
    dshIm: { async send() { im += 1; throw Object.assign(new Error('offline'), { code: 'bot-not-connected' }) } },
    sendWebhookImpl: async () => { webhook += 1; return { ok: false, detail: 'connect failed https://user:pass@hook.example/x' } },
  })
  await settle()
  assert.equal(desktop, 1)
  assert.equal(webhook, 1)
  assert.equal(im, 1)
  assert.ok(warns.some((message) => /webhook 推送失败/.test(message) && message.includes('https://***@hook.example/x')))
  assert.ok(!warns.join('\n').includes('user:pass'))
  assert.ok(warns.some((message) => /IM 推送失败/.test(message)))
})

test('未配置 webhook、未装 dsh-im 或未选目标时不发起外部投递', async () => {
  const { notifyChange } = await import('../src/monitor-notify.mjs')
  let webhook = 0, im = 0
  await notifyChange(change, {
    platform: 'linux', publish() {}, warn() {}, execute: async () => {},
    notifyConfig: { webhookUrl: '', imTargets: [{ botId: 'wx_a', targetId: 't1' }] },
    sendWebhookImpl: async () => { webhook += 1; return { ok: true, detail: '' } },
  })
  await notifyChange(change, {
    platform: 'linux', publish() {}, warn() {}, execute: async () => {},
    notifyConfig: { webhookUrl: '', imTargets: [] },
    dshIm: { async send() { im += 1 } },
    sendWebhookImpl: async () => { webhook += 1; return { ok: true, detail: '' } },
  })
  await settle()
  assert.equal(webhook, 0)
  assert.equal(im, 0)
})
