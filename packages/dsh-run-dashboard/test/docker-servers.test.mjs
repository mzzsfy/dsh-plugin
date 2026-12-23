// Docker 服务器目录(UI-05/06):settingsStore 层的列表、保存、删除与 docker 目标映射。
// 守的是 ID 稳定公式、先查后建、删除保护与引用校验;不碰生产容器,全走临时目录。
//
// 场景总览(BDD):
// - Given 无内建外服务器 When 首次列目录 Then 只有本机内建项
// - Given 目录为空 When 以合法名称保存 SSH 服务器 Then 得到稳定 ID 与含内建的完整列表
// - Given 同一 sshHost When 用不同名称再次保存 Then 复用同一 ID,只改名称
// - Given 各非法载荷 When 保存 Then 按 field 报错且不落盘
// - Given 目录存在服务器 When 删除内建项或被目标引用的服务器 Then 拒绝并给 field
// - Given 无引用服务器 When 删除 Then 列表移除,再删幂等
// - Given 存量 docker-remote 目标 When 列目录 Then 按主机去重推导出 SSH 项,无目标时消失
// - Given docker 载荷 When 映射 Then 落回原有类型;sshHost 伪造与失效引用被拒

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  builtinDockerServer,
  createSettingsStore,
  readSettings,
  settingsPathOf,
  targetIdOf,
  targetIdOfDockerServer,
} from '../src/lib/settings.mjs'
import { dockerServerInvalidField, normalizeDockerServer } from '../src/lib/docker-servers.mjs'

const safeRm = async (dir) => {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  } catch {
    // Windows 偶尔来不及释放句柄
  }
}

const withDir = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-docker-servers-'))
  try {
    return await fn(dir)
  } finally {
    await safeRm(dir)
  }
}

// ---------- 纯函数:ID 公式与内建项 ----------

test('服务器 ID:sshHost 规范化后进哈希,大小写敏感,不随名称变化', () => {
  assert.equal(targetIdOfDockerServer('dev17'), 'aab14b31f4c2e118')
  assert.equal(targetIdOfDockerServer('  dev17  '), 'aab14b31f4c2e118')
  assert.notEqual(targetIdOfDockerServer('dev17'), targetIdOfDockerServer('Dev17'), '主机别名大小写必须区分')
})

test('内建本机服务器:形状固定,不落盘也存在', () => {
  assert.deepEqual(builtinDockerServer(), {
    serverId: 'local',
    name: '本机 Docker',
    transport: 'local',
  })
})

// ---------- listDockerServers ----------

test('列表:空目录只含内建本机项', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const listed = await store.listDockerServers()
    assert.equal(listed.ok, true)
    assert.deepEqual(listed.servers, [{ serverId: 'local', name: '本机 Docker', transport: 'local' }])
  })
})

test('列表:存量 docker-remote 目标按主机去重推导 SSH 项', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    await store.upsertTargets([
      { type: 'docker-remote', sshHost: 'dev17', image: 'a', cwd: '/w' },
      { type: 'docker-remote', sshHost: ' dev17 ', image: 'b', cwd: '/w2' },
      { type: 'docker-remote', sshHost: 'dev18', image: 'c', cwd: '/w3' },
      { type: 'docker-local', image: 'd', cwd: '/w4' },
    ])
    const listed = await store.listDockerServers()
    assert.equal(listed.ok, true)
    assert.deepEqual(listed.servers, [
      { serverId: 'local', name: '本机 Docker', transport: 'local' },
      { serverId: 'aab14b31f4c2e118', name: 'dev17', transport: 'ssh', sshHost: 'dev17' },
      { serverId: targetIdOfDockerServer('dev18'), name: 'dev18', transport: 'ssh', sshHost: 'dev18' },
    ])
  })
})

test('列表:保存过的服务器与推导主机合并,保存项优先', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const saved = await store.saveDockerServer({ name: '研发引擎', transport: 'ssh', sshHost: 'dev17' })
    assert.equal(saved.ok, true)
    await store.upsertTargets([{ type: 'docker-remote', sshHost: 'dev18', image: 'c', cwd: '/w3' }])
    const listed = await store.listDockerServers()
    assert.equal(listed.ok, true)
    assert.deepEqual(listed.servers, [
      { serverId: 'local', name: '本机 Docker', transport: 'local' },
      { serverId: saved.serverId, name: '研发引擎', transport: 'ssh', sshHost: 'dev17' },
      { serverId: targetIdOfDockerServer('dev18'), name: 'dev18', transport: 'ssh', sshHost: 'dev18' },
    ])
  })
})

// ---------- saveDockerServer ----------

test('保存:勾选作为运行目标把标志落在连接行上,取消勾选去掉,不产生 ssh 目标', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const saved = await store.saveDockerServer({ name: '研发引擎', transport: 'ssh', sshHost: 'dev17' }, { asEnvironment: true })
    assert.equal(saved.ok, true)
    const afterSave = JSON.parse(await readFile(settingsPathOf(dir), 'utf8'))
    assert.deepEqual(afterSave.targets, [], '不再产生 ssh 目标')
    assert.equal(afterSave.dockerServers[0].asEnvironment, true, '标志落在连接行上')
    assert.equal((await store.listDockerServers()).servers.find(item => item.serverId === saved.serverId)?.asEnvironment, true)
    // 再保存同连接但未传标志:勾选还原封不动(按传入的规范载荷重写)
    await store.saveDockerServer({ name: '研发引擎', transport: 'ssh', sshHost: 'dev17', asEnvironment: true })
    assert.equal(JSON.parse(await readFile(settingsPathOf(dir), 'utf8')).dockerServers[0].asEnvironment, true)
    // 取消勾选:连接行去掉标志
    await store.saveDockerServer({ name: '研发引擎', transport: 'ssh', sshHost: 'dev17' }, { asEnvironment: false })
    assert.equal(JSON.parse(await readFile(settingsPathOf(dir), 'utf8')).dockerServers[0].asEnvironment, undefined)
  })
})

test('保存:合法载荷写入磁盘,返回稳定 ID 与完整列表', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const saved = await store.saveDockerServer({ name: ' 研发引擎 ', transport: 'ssh', sshHost: ' dev17 ' })
    assert.equal(saved.ok, true)
    assert.equal(saved.serverId, 'aab14b31f4c2e118')
    assert.deepEqual(saved.servers, [
      { serverId: 'local', name: '本机 Docker', transport: 'local' },
      { serverId: saved.serverId, name: '研发引擎', transport: 'ssh', sshHost: 'dev17' },
    ])
    const disk = JSON.parse(await readFile(settingsPathOf(dir), 'utf8'))
    assert.deepEqual(disk.dockerServers, [{ name: '研发引擎', transport: 'ssh', sshHost: 'dev17' }], 'ID 由公式派生,不重复落盘')
    assert.equal(disk.version, 2, '版本号是当前设置版本')
  })
})

test('保存:同 sshHost 复用稳定 ID,只改名称,不产生第二条', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const first = await store.saveDockerServer({ name: '研发引擎', transport: 'ssh', sshHost: 'dev17' })
    const second = await store.saveDockerServer({ name: '改名后的引擎', transport: 'ssh', sshHost: 'dev17' })
    assert.equal(second.ok, true)
    assert.equal(second.serverId, first.serverId, '同主机必须得到同一 ID')
    assert.deepEqual(second.servers, [
      { serverId: 'local', name: '本机 Docker', transport: 'local' },
      { serverId: first.serverId, name: '改名后的引擎', transport: 'ssh', sshHost: 'dev17' },
    ])
  })
})

test('保存:仅名称合法化差异视为同一条目', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const first = await store.saveDockerServer({ name: 'A', transport: 'ssh', sshHost: ' dev17 ' })
    const second = await store.saveDockerServer({ name: 'B', transport: 'ssh', sshHost: 'dev17' })
    assert.equal(second.serverId, first.serverId)
  })
})

test('保存:非法载荷按 field 拒绝,文件一字不动', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    await store.saveDockerServer({ name: '研发引擎', transport: 'ssh', sshHost: 'dev17' })
    const before = await readFile(settingsPathOf(dir), 'utf8')
    const cases = [
      [{ transport: 'ssh', sshHost: 'dev17' }, 'name'],
      [{ name: '', transport: 'ssh', sshHost: 'dev17' }, 'name'],
      [{ name: 'x', transport: 'ssh', sshHost: '' }, 'sshHost'],
      [{ name: 'x', transport: 'ssh' }, 'sshHost'],
      [{ name: 'x y', transport: 'ssh', sshHost: 'dev17' }, 'name'],
      [{ name: 'x\ty', transport: 'ssh', sshHost: 'dev17' }, 'name'],
      [{ name: '-x', transport: 'ssh', sshHost: 'dev17' }, 'name'],
      [{ name: 'x', transport: 'ssh', sshHost: 'dev 17' }, 'sshHost'],
      [{ name: 'x', transport: 'ssh', sshHost: '-dev17' }, 'sshHost'],
      [{ name: 'x', transport: 'ssh', sshHost: 'root:pw@dev17' }, 'sshHost'],
      [{ name: 'x', transport: 'ssh', sshHost: 'dev17#22' }, 'sshHost'],
      [{ name: 'x', transport: 'ssh', sshHost: 'dev17 -oProxyCommand=calc' }, 'sshHost'],
      [{ name: 'x', transport: 'local', sshHost: '' }, 'transport'],
      [{ name: 'x', transport: 'tcp', sshHost: '' }, 'transport'],
      [null, 'server'],
      ['研发引擎', 'server'],
    ]
    for (const [payload, field] of cases) {
      const result = await store.saveDockerServer(payload)
      assert.equal(result.ok, false, `${JSON.stringify(payload)} 要被拒绝`)
      assert.equal(result.field, field, `${JSON.stringify(payload)} 的 field 应为 ${field}`)
    }
    assert.equal(await readFile(settingsPathOf(dir), 'utf8'), before, '被拒绝的保存不得落盘')
  })
})

test('保存:settings 文件损坏时如实报告', async () => {
  await withDir(async (dir) => {
    await writeFile(join(dir, 'settings.json'), '{ 不是 JSON', 'utf8')
    const store = createSettingsStore({ dataDir: dir })
    const saved = await store.saveDockerServer({ name: 'x', transport: 'ssh', sshHost: 'dev17' })
    assert.equal(saved.ok, false)
    assert.equal(saved.reason, 'settings-corrupted')
    const listed = await store.listDockerServers()
    assert.equal(listed.ok, false)
    assert.equal(listed.reason, 'settings-corrupted')
  })
})

// ---------- removeDockerServer ----------

test('删除:内建本机项永远拒绝', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const removed = await store.removeDockerServer('local')
    assert.deepEqual(removed, { ok: false, reason: 'builtin', field: 'serverId' })
  })
})

test('删除:被目标引用的服务器拒绝,引用清空后可删', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const saved = await store.saveDockerServer({ name: '研发引擎', transport: 'ssh', sshHost: 'dev17' })
    const targets = await store.upsertTargets([
      { type: 'docker', serverId: saved.serverId, image: 'a', cwd: '/w' },
      { type: 'docker', serverId: saved.serverId, image: 'b', cwd: '/w2' },
    ])
    assert.equal(targets.ok, true)
    const blocked = await store.removeDockerServer(saved.serverId)
    assert.equal(blocked.ok, false)
    assert.equal(blocked.reason, 'in-use')
    assert.equal(blocked.field, 'serverId')
    for (const id of targets.targetIds) await store.removeTarget(id)
    const removed = await store.removeDockerServer(saved.serverId)
    assert.equal(removed.ok, true)
    assert.deepEqual(removed.servers.map(item => item.serverId), ['local'])
  })
})

test('删除:引用匹配按主机语义,存量目标同样拦截', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const saved = await store.saveDockerServer({ name: '研发引擎', transport: 'ssh', sshHost: 'dev17' })
    await store.upsertTargets([{ type: 'docker-remote', sshHost: 'dev17', image: 'a', cwd: '/w' }])
    const blocked = await store.removeDockerServer(saved.serverId)
    assert.equal(blocked.ok, false)
    assert.equal(blocked.reason, 'in-use')
  })
})

test('删除:未知的 serverId 幂等返回当前列表', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const removed = await store.removeDockerServer('nonexistent')
    assert.equal(removed.ok, true)
    assert.deepEqual(removed.servers.map(item => item.serverId), ['local'])
  })
})

test('删除:引用清空后落盘生效,未知 serverId 不写盘', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const removedUnknown = await store.removeDockerServer('nonexistent')
    assert.equal(removedUnknown.ok, true)
    assert.deepEqual(removedUnknown.servers.map(item => item.serverId), ['local'])
    await assert.rejects(readFile(settingsPathOf(dir), 'utf8'), '幂等删除不得创建文件')
    const saved = await store.saveDockerServer({ name: '研发引擎', transport: 'ssh', sshHost: 'dev17' })
    await store.upsertTargets([{ type: 'docker', serverId: saved.serverId, image: 'a', cwd: '/w' }])
    assert.equal((await store.removeDockerServer(saved.serverId)).ok, false)
    await store.removeTarget((await readSettings(dir)).settings.targets[0].targetId)
    const removed = await store.removeDockerServer(saved.serverId)
    assert.equal(removed.ok, true)
    const loaded = await readSettings(dir)
    assert.deepEqual(loaded.settings.dockerServers, [], '删除必须真的落盘')
    assert.deepEqual(removed.servers.map(item => item.serverId), ['local'])
  })
})

test('读取:目录行收敛为纯形状,非法行丢弃,非数组如实损坏', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    await store.saveDockerServer({ name: '研发引擎', transport: 'ssh', sshHost: 'dev17' })
    const file = settingsPathOf(dir)
    const disk = JSON.parse(await readFile(file, 'utf8'))
    disk.dockerServers.push({ name: 'junk', transport: 'nope', sshHost: 'x' }, 'not-an-object')
    await writeFile(file, `${JSON.stringify(disk, null, 2)}\n`, 'utf8')
    const loaded = await readSettings(dir)
    assert.equal(loaded.ok, true, '非法行是垃圾数据不是损坏')
    assert.deepEqual(loaded.settings.dockerServers, [{ name: '研发引擎', transport: 'ssh', sshHost: 'dev17' }], '非法行被丢弃')
    await writeFile(file, JSON.stringify({ ...disk, dockerServers: 'broken' }), 'utf8')
    const corrupted = await readSettings(dir)
    assert.equal(corrupted.ok, false)
    assert.equal(corrupted.reason, 'settings-corrupted')
  })
})

// ---------- upsertTargets 的 docker 输入 ----------

test('docker 输入:映射回 docker-local,服务器与主机参数不落在目标上', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const written = await store.upsertTargets([{ type: 'docker', serverId: 'local', image: 'example:1', cwd: '/app', name: '构建容器' }])
    assert.equal(written.ok, true)
    const target = written.targets.find(item => item.name === '构建容器')
    const expected = targetIdOf('docker-local', { image: 'example:1', cwd: '/app' })
    assert.equal(target.targetId, expected, '与直接提交 docker-local 同 ID')
    assert.equal(target.type, 'docker-local')
    assert.equal(target.sshHost, undefined)
    assert.equal(target.serverId, undefined)
  })
})

test('docker 输入:SSH 服务器映射成 docker-remote,同参数与存量目标同 ID', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const legacy = await store.upsertTargets([{ type: 'docker-remote', sshHost: 'dev17', image: 'example:1', cwd: '/app' }])
    const saved = await store.saveDockerServer({ name: '研发引擎', transport: 'ssh', sshHost: 'dev17' })
    const written = await store.upsertTargets([{ type: 'docker', serverId: saved.serverId, image: 'example:1', cwd: '/app' }])
    assert.equal(written.ok, true)
    assert.deepEqual(written.targetIds, legacy.targetIds, '同一主机同一参数必须是同一个目标')
    const target = written.targets[0]
    assert.equal(target.type, 'docker-remote')
    assert.equal(target.sshHost, 'dev17')
    assert.equal(target.serverId, undefined)
  })
})

test('docker 输入:volumes 与 ports 原样透传', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const written = await store.upsertTargets([{
      type: 'docker', serverId: 'local', image: 'example:1', cwd: '/app',
      volumes: ['/data:/data', '/logs:/logs'], ports: ['8080:80'],
    }])
    assert.equal(written.ok, true)
    const target = written.targets[0]
    assert.equal(target.type, 'docker-local')
    assert.deepEqual(target.volumes, ['/data:/data', '/logs:/logs'])
    assert.deepEqual(target.ports, ['8080:80'])
    const expected = targetIdOf('docker-local', { image: 'example:1', cwd: '/app', volumes: ['/data:/data', '/logs:/logs'], ports: ['8080:80'] })
    assert.equal(target.targetId, expected)
  })
})

test('docker 输入:失效 serverId 拒绝,不落盘', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const result = await store.upsertTargets([{ type: 'docker', serverId: 'ghost', image: 'a', cwd: '/w' }])
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'docker-server-not-found')
    assert.equal(result.field, 'serverId')
    const loaded = await readSettings(dir)
    assert.deepEqual(loaded.settings.targets, [], '失效引用不得建出目标')
  })
})

test('docker 输入:客户端伪造 sshHost 覆盖被拒,serverId 才是唯一事实源', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const saved = await store.saveDockerServer({ name: '研发引擎', transport: 'ssh', sshHost: 'dev17' })
    const result = await store.upsertTargets([{ type: 'docker', serverId: saved.serverId, sshHost: 'evil-host', image: 'a', cwd: '/w' }])
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'docker-server-credential')
    assert.equal(result.field, 'sshHost')
    const loaded = await readSettings(dir)
    assert.deepEqual(loaded.settings.targets, [])
  })
})

test('docker 输入:缺 serverId 拒绝', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const result = await store.upsertTargets([{ type: 'docker', image: 'a', cwd: '/w' }])
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'docker-server-required')
    assert.equal(result.field, 'serverId')
  })
})

test('docker 输入:未知 type 仍静默跳过,原有行为不变', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const written = await store.upsertTargets([{ type: 'k8s', image: 'a', cwd: '/w' }])
    assert.equal(written.ok, true)
    assert.deepEqual(written.targetIds, [])
    const loaded = await readSettings(dir)
    assert.deepEqual(loaded.settings.targets, [])
  })
})

// ---------- 锁与既有数据 ----------

test('并发:目录保存与目标写入交错不留孤儿引用', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const results = await Promise.all([
      store.saveDockerServer({ name: '研发引擎', transport: 'ssh', sshHost: 'dev17' }),
      store.upsertTargets([{ type: 'wslc', image: 'node:24', cwd: '/w' }]),
      store.setLogMemory(32),
    ])
    for (const result of results) assert.equal(result.ok, true, JSON.stringify(result))
    const loaded = await readSettings(dir)
    assert.equal(loaded.settings.logMemoryLimitMiB, 32)
    assert.equal(loaded.settings.targets.length, 1)
    const listed = await store.listDockerServers()
    assert.equal(listed.servers.length, 2)
  })
})

test('既有数据:旧 settings 与目标不受目录保存影响', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    await store.upsertTargets([{ type: 'local', sdkId: 'go' }])
    await store.upsertSdks([{ sdkId: 'go', name: 'Go', binDir: '/go' }])
    await store.setLogMemory(48)
    await store.saveDockerServer({ name: '研发引擎', transport: 'ssh', sshHost: 'dev17' })
    const loaded = await readSettings(dir)
    assert.equal(loaded.settings.targets[0].type, 'local')
    assert.equal(loaded.settings.sdks.length, 1)
    assert.equal(loaded.settings.logMemoryLimitMiB, 48)
    assert.equal(loaded.settings.dockerServers.length, 1, '目录进 settings.json,与其余全局数据同文件')
  })
})

// ---------- 密钥认证省略私钥路径(默认密钥) ----------

test('密钥认证:无 identityFile 合法,归一后省略该键,证书必须与私钥成对', () => {
  const base = { name: 'x', transport: 'ssh', sshHost: 'build.example', auth: 'key', username: 'runner', port: 22 }
  assert.equal(dockerServerInvalidField(base), null, '默认密钥(无 identityFile)必须放行')
  assert.equal(dockerServerInvalidField({ ...base, identityFile: '' }), null, 'UI 草稿的空串与未指定同义')
  const normalized = normalizeDockerServer(base)
  assert.deepEqual(normalized, base)
  assert.equal('identityFile' in normalized, false, '归一结果不得带空的 identityFile 键')
  assert.deepEqual(normalizeDockerServer({ ...base, identityFile: '' }), normalized, '空串归一后同样省略键')
  assert.equal('certificateFile' in normalized, false)
  // 只有留空才表示默认密钥，错误类型不能自动切换身份来源。
  assert.equal(dockerServerInvalidField({ ...base, identityFile: 123 }), 'identityFile')
  assert.equal(dockerServerInvalidField({ ...base, certificateFile: {} }), 'certificateFile')
  assert.equal(dockerServerInvalidField({ ...base, identityFile: ' ' }), null, '空白同未指定')
  assert.equal(dockerServerInvalidField({ ...base, identityFile: 'relative/path' }), 'identityFile')
  assert.equal(dockerServerInvalidField({ ...base, certificateFile: 'bad\npath' }), 'certificateFile')
  assert.equal(dockerServerInvalidField({ ...base, certificateFile: '/keys/only-cert.pub' }), 'identityFile')
  const paired = normalizeDockerServer({ ...base, identityFile: 'C:\\keys\\key', certificateFile: 'C:\\keys\\key-cert.pub' })
  assert.equal(paired.identityFile, 'C:/keys/key')
  assert.equal(paired.certificateFile, 'C:/keys/key-cert.pub')
  // 私钥路径不是身份:同一 auth/username/port 下带不带路径得到同一 serverId,保存覆盖同一行
  assert.equal(targetIdOfDockerServer(base.sshHost, base), targetIdOfDockerServer(base.sshHost, paired))
})

test('旧形状:无 auth 记录保持原样,显式身份必须同时带 username 与 port', () => {
  const legacy = { name: 'x', transport: 'ssh', sshHost: 'build.example' }
  assert.deepEqual(normalizeDockerServer(legacy), legacy)
  assert.equal(dockerServerInvalidField({ ...legacy, username: 'runner' }), 'auth')
  assert.equal(dockerServerInvalidField({ ...legacy, port: 22 }), 'auth')
  assert.equal(dockerServerInvalidField({ ...legacy, identityFile: '/keys/key' }), 'auth')
})

test('保存:默认密钥可落盘,同身份覆盖时旧私钥路径不得残留', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const server = { name: '构建机', transport: 'ssh', sshHost: 'build.example', auth: 'key', username: 'runner', port: 22 }
    const first = await store.saveDockerServer(server)
    assert.equal(first.ok, true)
    let disk = JSON.parse(await readFile(settingsPathOf(dir), 'utf8'))
    assert.equal('identityFile' in disk.dockerServers[0], false)
    const withKey = await store.saveDockerServer({ ...server, identityFile: 'C:/keys/key' })
    assert.equal(withKey.ok, true)
    disk = JSON.parse(await readFile(settingsPathOf(dir), 'utf8'))
    assert.equal(disk.dockerServers[0].identityFile, 'C:/keys/key')
    const back = await store.saveDockerServer(server)
    assert.equal(back.ok, true)
    disk = JSON.parse(await readFile(settingsPathOf(dir), 'utf8'))
    assert.equal('identityFile' in disk.dockerServers[0], false, '改回默认密钥后旧路径不得残留')
    assert.equal('certificateFile' in disk.dockerServers[0], false)
  })
})
