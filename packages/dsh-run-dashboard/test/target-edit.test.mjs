import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createSettingsStore, environmentTargetsOf, settingsPathOf, writeSettings } from '../src/lib/settings.mjs'
import { resolveConfigTarget } from '../src/lib/targets.mjs'

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-target-edit-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const dataDir = join(dir, 'data')
  const store = createSettingsStore({ dataDir })
  const disk = () => readFile(settingsPathOf(dataDir), 'utf8')
  return { store, dataDir, disk }
}

test('目标读盘：保留有效原 ID，非法 ID 重算，新建不能指定 ID', async t => {
  const { store, dataDir } = await fixture(t)
  const kept = { type: 'wslc', image: 'node:24', targetId: '0123456789abcdef' }
  const invalid = { type: 'docker-wsl', distro: '研发 Ubuntu-24.04', image: 'team/node:24', targetId: 'placeholder-invalid' }
  await writeSettings(dataDir, { targets: [kept, invalid] })
  const { settings } = await store.read()
  assert.deepEqual(settings.targets, [
    { ...kept, name: 'wslc-012345' },
    { ...invalid, targetId: 'f528cd0bcd0f5aa5', name: 'docker-wsl-f528cd' },
  ])
  const created = await store.upsertTargets([{ ...kept, image: 'node:22', targetId: 'abcdef0123456789' }])
  assert.notEqual(created.targetIds[0], 'abcdef0123456789')
  assert.equal((await store.read()).settings.targets[0].targetId, kept.targetId)
})

test('目标读盘：旧版同参数重复行沿用首条，不能阻断编辑或留下同 ID 异参行', async t => {
  const { store, dataDir } = await fixture(t)
  await writeSettings(dataDir, { targets: [original, { ...original, name: '重复行' }] })
  const { settings } = await store.read()
  const [base] = settings.targets
  assert.equal(base.name, original.name)
  assert.deepEqual((await store.editTarget(base, changed)).targets, [{ ...changed, targetId: base.targetId }])
})

test('目标读盘：多个目标持有同一有效 ID 时不能猜测编辑对象', async t => {
  const { store, dataDir, disk } = await fixture(t)
  const kept = { type: 'wslc', image: 'node:24', targetId: '0123456789abcdef', name: 'A' }
  await writeSettings(dataDir, { targets: [kept, { ...kept, image: 'node:20', name: 'B' }] })
  const before = await disk()
  assert.deepEqual(await store.editTarget(kept, original), { ok: false, reason: 'settings-corrupted', field: 'settings' })
  assert.equal(await disk(), before)
})

const original = { type: 'wslc', image: 'node:22', name: '原环境' }
const changed = { ...original, image: 'node:24', name: '已编辑' }

for (const rebuild of [[original, changed], [changed, original]]) {
  test(`编辑后删除：先重建${rebuild[0].name}，旧引用只允许回到删除时的运行参数`, async t => {
    const { store, dataDir } = await fixture(t)
    const [base] = (await store.upsertTargets([original])).targets
    await store.editTarget(base, changed)
    await store.removeTarget(base.targetId)
    const reopened = createSettingsStore({ dataDir })
    assert.deepEqual((await reopened.read()).settings.targets, [])
    for (const target of rebuild) {
      const [id] = (await reopened.upsertTargets([target])).targetIds
      assert.equal(id === base.targetId, target === changed)
    }
    const { settings } = await reopened.read()
    assert.equal(settings.targets.length, 2)
    assert.equal(settings.targets.find(item => item.targetId === base.targetId).image, changed.image)
  })
}

async function seeded(t) {
  const env = await fixture(t)
  const { targetIds: [targetId] } = await env.store.upsertTargets([original])
  const kept = { ...changed, targetId }
  await writeSettings(env.dataDir, { targets: [kept] })
  return { ...env, kept }
}

test('新建：按编辑后的参数复用，原参数重建时避开已占用 ID，批内和重开后幂等', async t => {
  const { store, dataDir, kept } = await seeded(t)
  const inputs = [{ ...changed, name: '不得覆盖' }, original, original]
  const { targetIds: ids } = await store.upsertTargets(inputs)
  assert.equal(ids[0], kept.targetId)
  assert.notEqual(ids[1], kept.targetId)
  assert.match(ids[1], /^[0-9a-f]{16}$/)
  assert.equal(ids[1], ids[2])
  const reopened = createSettingsStore({ dataDir })
  assert.deepEqual((await reopened.read()).settings.targets, [kept, { ...original, targetId: ids[1] }])
  assert.deepEqual((await reopened.upsertTargets(inputs)).targetIds, ids)
})

const local = { type: 'docker', serverId: 'local', image: 'alpine' }
const wslDocker = { type: 'docker-wsl', distro: 'Debian', image: 'node:22' }
const bare = { type: 'wsl-bare', distro: 'Ubuntu' }
const connection = { name: '构建主机', transport: 'ssh', sshHost: 'build.example', auth: 'agent', username: 'runner', port: 22 }

test('容器：切换引擎并保存名称，重开后原配置和 SDK 均指到新参数，不改变顺序或其他设置', async t => {
  const { store, dataDir } = await fixture(t)
  const { targets: [first, base, last] } = await store.upsertTargets([bare, local, changed])
  const config = { targetId: base.targetId }
  await store.upsertSdks([{ sdkId: 'node', targetId: base.targetId, binDir: '/opt/node/bin' }])
  const before = (await store.read()).settings
  const reordered = Object.fromEntries(Object.entries(base).reverse())
  const result = await store.editTarget(reordered, { ...wslDocker, distro: ' Debian ', image: ' node:22 ', name: ' 新容器 ' })
  const expected = { ...wslDocker, targetId: base.targetId, name: '新容器' }
  const targets = [first, expected, last]
  assert.deepEqual(result, { ok: true, targetIds: [base.targetId], targets })
  const { settings } = await createSettingsStore({ dataDir }).read()
  assert.deepEqual(settings, { ...before, targets })
  assert.deepEqual(resolveConfigTarget(settings, config, 'win32').target, expected)
  assert.deepEqual(resolveConfigTarget(settings, { sdkId: 'node' }, 'win32').target, expected)
  assert.deepEqual((await store.upsertTargets([wslDocker])).targetIds, [base.targetId])
})

test('WSL 直连：更新发行版保留用户，未指定名称时用原 ID 生成默认名', async t => {
  const { store } = await fixture(t)
  const { targets: [base] } = await store.upsertTargets([{ ...bare, user: 'runner', name: '旧名称' }])
  const result = await store.editTarget(base, { type: 'wsl-bare', distro: ' 研发 Ubuntu-24.04 ' })
  const expected = { ...base, name: `wsl-bare-${base.targetId.slice(0, 6)}`, distro: '研发 Ubuntu-24.04' }
  assert.deepEqual(result, { ok: true, targetIds: [base.targetId], targets: [expected] })
  assert.deepEqual((await store.read()).settings.targets, [expected])
})

test('远程引擎：只按目录中的身份切换，移回本机清除 SSH 身份但不改连接', async t => {
  const { store } = await fixture(t)
  const { serverId } = await store.saveDockerServer(connection, { asEnvironment: true })
  const { targets: [base] } = await store.upsertTargets([local])
  const remote = await store.editTarget(base, { ...local, serverId, name: '远程' })
  const expected = { ...base, name: '远程', type: 'docker-remote', sshHost: connection.sshHost, serverId }
  assert.deepEqual(remote.targets, [expected])
  assert.equal((await store.removeDockerServer(serverId)).reason, 'in-use')
  const restored = await store.editTarget(expected, local)
  assert.deepEqual(restored.targets, [base])
  const { settings } = await store.read()
  assert.deepEqual(settings.dockerServers, [{ ...connection, asEnvironment: true }])
  assert.deepEqual(settings.targets, [base])
})

test('旧 SSH 容器：仅 sshHost 派生的目录项可编辑和复用，不新建连接、不误选同名认证身份', async t => {
  const { store } = await fixture(t)
  const { targets: [base] } = await store.upsertTargets([{ type: 'docker-remote', image: 'old', sshHost: connection.sshHost }])
  const { servers: [, derived] } = await store.listDockerServers()
  const saved = await store.saveDockerServer(connection)
  assert.notEqual(saved.serverId, derived.serverId)
  const payload = { ...local, serverId: derived.serverId, name: '别名容器' }
  const edited = await store.editTarget(base, payload)
  assert.deepEqual(edited.targets, [{ ...base, name: payload.name, image: local.image }])
  assert.deepEqual((await store.upsertTargets([payload])).targetIds, [base.targetId])
  assert.deepEqual((await store.read()).settings.dockerServers, [connection])
})

test('引擎切换：未展示的卷、端口不能丢弃或移到另一台主机，同一引擎改镜像则保留', async t => {
  const { store, disk } = await fixture(t)
  const { serverId } = await store.saveDockerServer(connection)
  const { targets } = await store.upsertTargets([{ ...local, ports: ['8080:80'] }, { ...local, volumes: ['/data:/data'] }])
  const before = await disk()
  for (const base of targets) {
    for (const candidate of [wslDocker, original, { ...local, serverId }]) {
      assert.deepEqual(await store.editTarget(base, candidate), { ok: false, reason: 'target-options-incompatible', field: 'type' })
    }
  }
  assert.equal(await disk(), before)
  for (const base of targets) {
    const saved = await store.editTarget(base, { ...local, image: 'new' })
    assert.deepEqual(saved.targets.find(item => item.targetId === base.targetId), { ...base, image: 'new' })
  }
})

test('编辑冲突：仅名称变化也拒绝旧快照，被删除后不重建', async t => {
  const { store, disk } = await fixture(t)
  const { targets: [base] } = await store.upsertTargets([original])
  const renamed = await store.editTarget(base, { ...original, name: '已更新' })
  assert.equal(renamed.targets[0].name, '已更新')
  const before = await disk()
  const conflict = { ok: false, reason: 'target-conflict', field: 'base' }
  assert.deepEqual(await store.editTarget(base, changed), conflict)
  assert.equal(await disk(), before)
  await store.removeTarget(base.targetId)
  const removed = await disk()
  assert.deepEqual(await store.editTarget(renamed.targets[0], changed), conflict)
  assert.equal(await disk(), removed)
})

test('并发：编辑、其他设置写入及按同参数新建串行，同一原始快照只有一次改写成功', async t => {
  const { store } = await fixture(t)
  const { targets: [base] } = await store.upsertTargets([original])
  const [first, memory, stale, saved] = await Promise.all([
    store.editTarget(base, changed), store.setLogMemory(64), store.editTarget(base, local), store.upsertTargets([changed]),
  ])
  assert.equal(first.ok, true)
  assert.equal(memory.ok, true)
  assert.equal(stale.reason, 'target-conflict')
  assert.deepEqual(saved.targetIds, [base.targetId])
  const { settings } = await store.read()
  assert.deepEqual(settings.targets, [{ ...changed, targetId: base.targetId }])
  assert.equal(settings.logMemoryLimitMiB, 64)
})

test('重复编辑：另一条的当前运行参数相同时拒绝，不以名称或历史 ID 判断', async t => {
  const { store, disk, kept } = await seeded(t)
  const { targets: [, base] } = await store.upsertTargets([local])
  const before = await disk()
  const result = await store.editTarget(base, { ...changed, name: '另一名称', image: ' node:24 ' })
  assert.deepEqual(result, { ok: false, reason: 'target-duplicate', field: 'target' })
  assert.equal(await disk(), before)
  assert.equal((await store.editTarget(kept, changed)).ok, true)
})

test('编辑拒绝跨类别、SSH 直连、显式本机、伪造服务器或非法字段，磁盘字节不变', async t => {
  const { store, disk } = await fixture(t)
  const { serverId } = await store.saveDockerServer(connection, { asEnvironment: true })
  const { targets: [container, wsl, host] } = await store.upsertTargets([original, bare, { type: 'local' }])
  const ssh = environmentTargetsOf((await store.read()).settings).find(item => item.type === 'ssh')
  const before = await disk()
  for (const [base, candidate, field, reason = 'invalid'] of [
    [null, local, 'base'], [container, null, 'target'], [container, {}, 'type'],
    [container, bare, 'type'], [wsl, original, 'type'], [host, local, 'type'], [ssh, local, 'type'],
    [container, { type: 'ssh', serverId }, 'type'], [container, { type: 'docker-remote', sshHost: 'other.example', image: 'x' }, 'type'],
    [container, { ...local, targetId: wsl.targetId }, 'targetId'], [container, { ...local, auth: 'agent' }, 'auth'],
    [container, { ...local, serverId: '' }, 'serverId', 'docker-server-required'],
    [container, { ...local, serverId: 'missing' }, 'serverId', 'docker-server-not-found'],
    [container, { ...local, serverId, sshHost: 'other.example' }, 'sshHost', 'docker-server-credential'],
    [container, { ...local, sshHost: 'other.example' }, 'sshHost', 'docker-server-credential'],
    [container, { ...local, volumes: ['/new:/data'] }, 'volumes'], [wsl, { ...bare, user: 'other' }, 'user'],
    [container, { ...local, name: 1 }, 'name'], [container, { ...original, name: 'A\nB' }, 'name'],
    ...[original, local, wslDocker].flatMap(item => [undefined, 2, ' ', '-v', 'a b', 'a\0b', 'a\n'].map(image => [container, { ...item, image }, 'image'])),
    ...[[wsl, bare], [container, wslDocker]].flatMap(([base, item]) => [undefined, 2, ' ', '--help', 'A/B', '\tA'].map(distro => [base, { ...item, distro }, 'distro'])),
  ]) {
    assert.deepEqual(await store.editTarget(base, candidate), { ok: false, reason, field }, JSON.stringify({ base, candidate }))
  }
  assert.equal(await disk(), before)
})
