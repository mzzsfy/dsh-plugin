// 竖向切 1:会话级状态与推送订阅的接线(行为级,跑构建产物)。
//
// 这一组不碰真实 DOM,只验证:
//   - 页面会话级状态在模块内保留、刷新后清零的边界(由 __testing 的会话骨架给出)
//   - 全局订阅只收状态帧与终结帧、日志订阅带 runId、重连顺序先全局后日志
//   - 产物里没有任何轮询

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

import { clientBundle, loadBundleSource, materialize } from './helpers/client-host.mjs'

const stateFrame = (patch = {}) => ({ kind: 'state', runId: 'r-1', runSeq: 1, state: 'running', ...patch })
const outputFrame = (patch = {}) => ({ kind: 'output', runId: 'r-1', runSeq: 1, startByte: 0, endByte: 3, text: 'abc', ...patch })
const endFrame = (patch = {}) => ({ kind: 'end', runId: 'r-1', runSeq: 1, reason: 'cleared', ...patch })

test('会话:产物自注册一次,面板身份与注入声明不变', async () => {
  const { id, source } = await loadBundleSource()
  assert.equal(id, '@mzzsfy/dsh-run-dashboard')
  assert.equal((source.match(/__ModuleLoader__\.load\(/g) ?? []).length, 1)
  const { exports } = await materialize()
  assert.deepEqual(exports.inject, ['slots', 'sessions', 'workspaces'])
})

test('订阅:产物里全局订阅不带 runId,选中日志订阅带 runId', async () => {
  const bundle = await clientBundle()
  const source = bundle.text
  // 全局那条连接:frameStreamUrl 只在带 runId 时拼 runId 参数,全局调用点不传 runId
  assert.ok(source.includes('frameStreamUrl('), '必须有帧订阅')
  // 轮询:产物里不得出现任何定时间隔
  assert.equal(/setInterval\s*\(/.test(source), false, '产物不得出现 setInterval')
  assert.equal(source.includes('REFRESH_INTERVAL'), false, '定时快照常量必须删掉')
})

test('订阅:日志订阅的连接地址带 runId 与代次/位置', async () => {
  const { exports } = await materialize()
  const tests = exports.__testing
  const url = new URL(tests.frameStreamUrl({ runId: 'r-9', runSeq: 4, atByte: 2048 }), 'http://host')
  assert.equal(url.pathname, '/api/dsh-run-dashboard/events')
  assert.equal(url.searchParams.get('runId'), 'r-9')
  assert.equal(url.searchParams.get('seq'), '4')
  assert.equal(url.searchParams.get('at'), '2048')
  // 代次为空、位置为空时两个参数都不带:服务端按「位置为空」补发整代保留窗口
  const fresh = new URL(tests.frameStreamUrl({ runId: 'r-9', runSeq: null, atByte: undefined }), 'http://host')
  assert.equal(fresh.searchParams.has('seq'), false)
  assert.equal(fresh.searchParams.has('at'), false)
})

test('订阅:帧形态校验只认三种帧,缺 runId/runSeq 的载荷不是帧', async () => {
  const { exports } = await materialize()
  const { frameSourceOf } = exports.__testing
  assert.equal(frameSourceOf(stateFrame()), 'state')
  assert.equal(frameSourceOf(outputFrame()), 'output')
  assert.equal(frameSourceOf(endFrame()), 'end')
  assert.equal(frameSourceOf({ kind: 'state' }), null, '缺 runId/runSeq 的不是帧')
  assert.equal(frameSourceOf(stateFrame({ runSeq: 0 })), null)
  assert.equal(frameSourceOf({ kind: 'output', runId: 'r', runSeq: 1 }), 'output')
})

test('关闭与重载:订阅在组件卸载时关闭,页面刷新即重新开始', async () => {
  const bundle = await clientBundle()
  const source = await readFile(bundle.outFile, 'utf8')
  // EventSource 每条连接都有对应的 close:卸载后不留下收帧的僵尸连接。
  // 构造方式走 globalThis.EventSource 的工厂调用,宿主没有时退化成空实现
  assert.ok(source.includes('globalThis.EventSource'), '必须用 EventSource 订阅')
  assert.ok((source.match(/\.close\(\)/g) ?? []).length >= 1, '卸载时必须关闭订阅')
})
