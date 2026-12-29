import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { apply } from '../src/index.js'

test('未显式启用实验时不注册任何入口或就绪信号', () => {
  const warnings = []
  const reject = () => assert.fail('unexpected registration')
  apply({ logger: { warn: message => warnings.push(message) }, webServer: { register: reject },
    provide: reject, on: reject, effect: reject })
  assert.equal(warnings.length, 1)
})

test('AUTH-16 只停用原生远程连接插件，不替换通用连接或原生 Token 协议', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, /id: authentication-token\s+name: '@deepseek-ai\/dsh-host-authentication-token'\s+inject: \[webAuthReady\]/)
  assert.match(patch, /id: remote-connection\s+name: '@deepseek-ai\/dsh-client-remote-connection'\s+disabled: true/)
  assert.equal(patch.match(/disabled:/g)?.length, 2)
  assert.deepEqual([...patch.matchAll(/^- id: (.+)$/gm)].map(match => match[1]).sort(), ['authentication-token', 'directory-picker', 'remote-connection'])
  assert.doesNotMatch(patch, /web-startup|config:/)
})

test('添加工作区固定使用浏览器目录选择，停用自动选择且不装载本机选择器后端', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, /- id: directory-picker\s+name: '@deepseek-ai\/dsh-host-directory-picker-auto'\s+disabled: true/)
  assert.match(patch, /- insert:\s+[\s\S]*?- id: directory-picker-browse\s+name: '@deepseek-ai\/dsh-host-directory-picker-browse'/)
  assert.match(patch, /- id: directory-picker-browse\s+name: '@deepseek-ai\/dsh-host-directory-picker-browse'/)
  assert.doesNotMatch(patch, /dsh-host-directory-picker-native/)
  assert.equal(patch.match(/disabled:/g)?.length, 2)
})
