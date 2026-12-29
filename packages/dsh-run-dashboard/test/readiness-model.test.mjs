import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateReadiness } from '../src/model/readiness.js'

test('缺省和显式清除均表示没有就绪条件，合法配置保留原文且不补写默认超时', () => {
  for (const empty of [undefined, null]) assert.deepEqual(validateReadiness(empty), { ok: true, value: null })
  for (const spec of [
    { kind: 'log', text: ' 就绪: [a+b] ' },
    { kind: 'log', text: 'x'.repeat(1024), timeoutMs: 300_000 },
    { kind: 'tcp', port: 1, timeoutMs: 1 },
    { kind: 'tcp', port: 65535 },
    ...['http://localhost', 'http://127.0.0.1:65535/ready', 'http://[::1]:80/a%20b'].map(url => ({ kind: 'http', url })),
  ]) {
    const result = validateReadiness(Object.freeze(spec))
    assert.deepEqual(result, { ok: true, value: spec })
    assert.notEqual(result.value, spec)
  }
})

function rejects(value, field) {
  const result = validateReadiness(value)
  assert.equal(result.ok, false, JSON.stringify(value))
  assert.equal(result.field, field)
  assert.match(result.reason, /\S/)
}

test('就绪条件严格区分种类、字段类型和边界，不把无效值降级为未配置', () => {
  for (const input of [false, 0, 'tcp', [], Object.create({ kind: 'tcp', port: 1 })]) rejects(input, 'readiness')
  for (const kind of [undefined, 'LOG', 'ping', 'toString', '__proto__']) rejects({ kind }, 'readiness.kind')
  for (const text of [null, '', '  \r\n', 1, 'x'.repeat(1025)]) rejects({ kind: 'log', text }, 'readiness.text')
  for (const port of [undefined, 0, -1, 65536, '8000', 0.5, Infinity]) rejects({ kind: 'tcp', port }, 'readiness.port')
  for (const timeoutMs of [undefined, null, 0, -1, '100', 0.5, 300_001]) rejects({ kind: 'tcp', port: 1, timeoutMs }, 'readiness.timeoutMs')
  rejects({ kind: 'log', text: 'ok', port: 1 }, 'readiness.port')
  rejects({ kind: 'tcp', port: 1, host: 'localhost' }, 'readiness.host')
  rejects({ kind: 'http', url: 'http://localhost', headers: {} }, 'readiness.headers')
})

test('HTTP 就绪条件拒绝非回环、歧义地址、凭据与额外请求参数', () => {
  for (const url of [
    null, 1, '', 'https://localhost', 'file:///tmp/ready', 'http:localhost', 'http://0.0.0.0',
    'http://example.test', 'http://localhost.example.test', 'http://localhost.', 'http://localhost:0',
    'http://localhost:65536', 'http://[::]', 'http://127.1', 'http://2130706433', 'http://0x7f000001',
    'http://%6cocalhost', 'http://user:pass@localhost', 'http://@localhost', 'http://localhost@example.test',
    'http://localhost\\@example.test', 'http://local\nhost', 'http://localhost/?token=x', 'http://localhost/#frag',
    'http://localhost/?', 'http://localhost/#', 'http://localhost/\r\nheader', `http://localhost/${'x'.repeat(2048)}`,
  ]) rejects({ kind: 'http', url }, 'readiness.url')
})
