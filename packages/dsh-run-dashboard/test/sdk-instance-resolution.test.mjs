import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { resolveConfigTarget, supportsWslHost } from '../src/lib/targets.mjs'

const settings = {
  targets: [{ targetId: 'legacy', type: 'local', sdkId: 'old' }, { targetId: 'linux', type: 'wsl-bare', distro: 'test', cwd: '/app' }],
  sdks: ['old', 'new'].map(sdkId => ({ sdkId, type: 'node', binDir: dirname(process.execPath) })),
}
const selected = { sdkId: 'new', sdkProfileId: 'node' }

test('选择本机 SDK 后配置残留的目标不能替换实例所属的本机', () => {
  for (const targetId of [null, 'legacy']) {
    const result = resolveConfigTarget(settings, { ...selected, targetId })
    assert.equal(result.sdk.sdkId, 'new')
    assert.equal(result.target.targetId, null)
  }
  assert.equal(resolveConfigTarget(settings, { targetId: 'legacy' }).sdk.sdkId, 'old')
})

test('不存在或类型不符均拒绝，绝不回落其他版本', () => {
  for (const patch of [{ sdkId: 'missing' }, { sdkProfileId: 'java' }]) {
    const result = resolveConfigTarget(settings, { targetId: 'legacy', ...selected, ...patch })
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'sdk-unavailable')
  }
})

test('R-ENV 已绑本机目标的 SDK 改到另一执行环境后，不在本机加载其工具或变量', () => {
  const moved = { ...settings, sdks: [{ ...settings.sdks[0], targetId: 'linux' }] }
  const result = resolveConfigTarget(moved, { targetId: 'legacy' }, 'win32')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'sdk-unavailable')
})

test('R-ENV 从本机目标取得的 SDK 同样需要与配置模板类型一致', () => {
  const result = resolveConfigTarget(settings, { targetId: 'legacy', sdkProfileId: 'java' })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'sdk-unavailable')
})

test('WSL 能力只由 Windows 宿主提供，旧 WSLC 目标在其他宿主不可运行', () => {
  assert.equal(supportsWslHost('win32'), true)
  for (const platform of ['linux', 'darwin', 'freebsd']) {
    assert.equal(supportsWslHost(platform), false)
    const result = resolveConfigTarget({ targets: [{ targetId: 'legacy-wslc', type: 'wslc', image: 'node', cwd: '/work' }], sdks: [] }, { targetId: 'legacy-wslc' }, platform)
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'platform-unsupported')
  }
})

test('SDK 实例的环境内 POSIX bin 不按宿主磁盘判断存在性', () => {
  const nonce = `probe-${Date.now()}-${Math.random()}`
  const hostPath = `/${nonce}/bin`
  const instance = { sdkId: 'remote', type: 'node', targetId: 'docker-host', binDir: hostPath }
  const instanceOnly = { targets: [{ targetId: 'docker-host', type: 'docker-local', image: 'image', cwd: '/app' }], sdks: [instance] }
  const bound = resolveConfigTarget(instanceOnly, { sdkId: 'remote' })
  assert.equal(bound.ok, true, '远端目录是否写入宿主磁盘与启用 SDK 无关')
  assert.equal(bound.sdk.binDir, hostPath)
  const unsupported = { targets: [{ targetId: 'docker-host', type: 'docker-local' }], sdks: [{ ...instance, binDir: 'relative/bin' }] }
  assert.equal(resolveConfigTarget(unsupported, { sdkId: 'remote' }).ok, false, '环境内路径必须是有效绝对 POSIX 路径')
  const explicitLocal = resolveConfigTarget({ targets: [], sdks: [{ sdkId: 'local', type: 'node', targetId: null, binDir: hostPath }] }, { sdkId: 'local' })
  assert.equal(explicitLocal.ok, false, '显式本机的 SDK bin 在宿主不存在仍判本机环境不可用')
  assert.equal(explicitLocal.reason, 'sdk-unavailable')
})
