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
