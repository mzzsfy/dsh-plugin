// workspace.test.mjs:工作区解析优先级与降级日志。专项钉住四条:
//   1. 顺序:options > env > 宿主工作区服务 > 进程 cwd;
//   2. 服务形状容错:list 缺失、list 抛错、注册表为空都要往下走,不能抛;
//   3. 回落进程 cwd 时必须有告警日志,且日志里写清落点与原因(禁止静默用错目录);
//   4. 健康面的 workspaceSource 能自证来源(见 test/host.test.mjs 的接线用例)。
import test from 'node:test'
import assert from 'node:assert/strict'

import { resolveWorkspace, WORKSPACE_ENV, WORKSPACE_SOURCES } from '../src/lib/workspace.mjs'

const quiet = { warn() {}, info() {}, error() {} }
const logOf = () => {
  const lines = []
  return { lines, warn: (text) => lines.push(String(text)), info: (text) => lines.push(String(text)) }
}

const ctxWith = (services) => ({ get: (name) => services[name] })

test('优先级:options > env > workspaceRegistry > workspace > cwd', () => {
  const services = {
    workspaceRegistry: { list: () => [{ path: 'D:/registry-proj' }] },
    workspace: { list: () => [{ path: 'D:/alias-proj' }] },
  }
  const ctx = ctxWith(services)
  const env = { [WORKSPACE_ENV]: 'D:/env-proj' }
  assert.deepEqual(
    (({ workspace, source }) => ({ workspace, source }))(resolveWorkspace(ctx, { option: 'D:/opt-proj', env, logger: quiet })),
    { workspace: 'D:/opt-proj', source: WORKSPACE_SOURCES.option },
  )
  assert.deepEqual(
    (({ workspace, source }) => ({ workspace, source }))(resolveWorkspace(ctx, { env, logger: quiet })),
    { workspace: 'D:/env-proj', source: WORKSPACE_SOURCES.env },
  )
  assert.deepEqual(
    (({ workspace, source }) => ({ workspace, source }))(resolveWorkspace(ctx, { env: {}, logger: quiet })),
    { workspace: 'D:/registry-proj', source: WORKSPACE_SOURCES.registry },
  )
  assert.deepEqual(
    (({ workspace, source }) => ({ workspace, source }))(resolveWorkspace(ctxWith(services.workspace ? { workspace: services.workspace } : {}), { env: {}, logger: quiet })),
    { workspace: 'D:/alias-proj', source: WORKSPACE_SOURCES.service },
  )
})

test('服务形状容错:list 缺失 / list 抛错 / 注册表为空 / 服务不存在都向下回落', () => {
  const cases = [
    ctxWith({}),
    ctxWith({ workspaceRegistry: null }),
    ctxWith({ workspaceRegistry: {} }),
    ctxWith({ workspaceRegistry: { list: () => { throw new Error('boom') } } }),
    ctxWith({ workspaceRegistry: { list: () => [] } }),
    ctxWith({ workspaceRegistry: { list: () => [{ path: '' }, { path: null }] } }),
    { get: () => { throw new Error('get 抛错') } },
    null,
  ]
  for (const ctx of cases) {
    const result = resolveWorkspace(ctx, { env: {}, cwd: 'D:/fallback', logger: quiet })
    assert.equal(result.workspace, 'D:/fallback')
    assert.equal(result.source, WORKSPACE_SOURCES.cwd)
    assert.ok(typeof result.reason === 'string' && result.reason !== '', '回落必须带原因')
  }
})

test('回落进程启动目录时必须打日志,日志里带落点与原因', () => {
  const logger = logOf()
  const result = resolveWorkspace(ctxWith({}), { env: {}, cwd: 'D:/host-launch-dir', logger })
  assert.equal(result.source, WORKSPACE_SOURCES.cwd)
  assert.equal(logger.lines.length, 1, '只打一条告警,不刷屏')
  assert.match(logger.lines[0], /\[run-dashboard\]/)
  assert.match(logger.lines[0], /D:\/host-launch-dir/)
  assert.match(logger.lines[0], /workspaceRegistry/)
})

test('拿到宿主工作区时不打告警', () => {
  const logger = logOf()
  const result = resolveWorkspace(ctxWith({ workspaceRegistry: { list: () => [{ path: 'D:/proj' }] } }), { env: {}, cwd: 'D:/x', logger })
  assert.equal(result.source, WORKSPACE_SOURCES.registry)
  assert.deepEqual(logger.lines, [])
})

test('空白字符串按未提供处理:option 与 env 的空串都不生效', () => {
  const ctx = ctxWith({ workspaceRegistry: { list: () => [{ path: 'D:/proj' }] } })
  assert.equal(resolveWorkspace(ctx, { option: '   ', env: { [WORKSPACE_ENV]: '  ' }, logger: quiet }).source, WORKSPACE_SOURCES.registry)
})