// SDK 类型定义的全局设置存取:settings store 的 upsertSdkProfile / removeSdkProfile。
// 守的行为:读回一致、同 ID 覆盖不重复、插入顺序保留、删除幂等不落盘、并发串行无丢失、
// 旧格式文件无 sdkProfiles 键时保持旧快照形状、结构损坏如实报告、非法定义按模型校验拒绝。
// 契约:.work/run-dashboard-reference/idea-targets/sdk-profiles.md(存储与表单共用同一份定义)。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createSettingsStore, emptySettings, normalizeSdk, normalizeTarget, readSettings, writeSettings } from '../src/lib/settings.mjs'

const safeRm = async (dir) => {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  } catch {
    // Windows 偶尔来不及释放句柄
  }
}

const withDir = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sdk-profile-store-'))
  try {
    return await fn(dir)
  } finally {
    await safeRm(dir)
  }
}

// 合法的最小 SDK 定义:与 sdk-profiles.md 契约同构,能通过 validateSdkProfile
const goProfile = () => ({
  schemaVersion: 1,
  id: 'go-single',
  name: 'Go 单文件',
  run: { executable: 'go', args: ['run', { field: 'source' }] },
  fields: [{ id: 'source', name: '源文件', type: 'path', requiredFor: ['run'] }],
})

test('SDK 定义:手改数组含无效成员或重号时不覆盖原文件', async () => {
  await withDir(async dataDir => {
    const store = createSettingsStore({ dataDir })
    for (const sdkProfiles of [[null], [goProfile(), goProfile()], [{ ...goProfile(), schemaVersion: 999 }]]) {
      await writeSettings(dataDir, { ...emptySettings(), sdkProfiles })
      const path = join(dataDir, 'settings.json')
      const before = await readFile(path)
      assert.deepEqual(await store.read(), { ok: false, reason: 'settings-corrupted' })
      assert.equal((await store.removeSdkProfile('go-single')).ok, false)
      assert.deepEqual(await readFile(path), before)
    }
  })
})

const nodeProfile = () => ({
  schemaVersion: 1,
  id: 'node-basic',
  name: 'Node 运行',
  run: { executable: 'node', args: [{ field: 'entry' }] },
  fields: [{ id: 'entry', name: '入口脚本', type: 'path', requiredFor: ['run'] }],
})

test('SDK 定义:upsert 后从磁盘读回与写入内容一致', async () => {
  // Given 空设置目录 When upsert 一份合法定义 Then 返回 ok 且磁盘读回逐字段一致
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const result = await store.upsertSdkProfile(goProfile())
    assert.equal(result.ok, true)
    assert.deepEqual(result.sdkProfiles, [goProfile()])
    const loaded = await store.read()
    assert.equal(loaded.ok, true)
    assert.deepEqual(loaded.settings.sdkProfiles, [goProfile()])
    const disk = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'))
    assert.deepEqual(disk.sdkProfiles, [goProfile()])
  })
})

test('SDK 定义:upsert 按插入顺序追加,不重排已有条目', async () => {
  // Given 已有一份定义 When 再 upsert 另一份 Then 新条目追加在末尾,首条原位
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    await store.upsertSdkProfile(goProfile())
    const result = await store.upsertSdkProfile(nodeProfile())
    assert.equal(result.ok, true)
    assert.deepEqual(result.sdkProfiles.map((item) => item.id), ['go-single', 'node-basic'])
  })
})

test('SDK 定义:同 ID 再次 upsert 覆盖原条目,不产生重复且位置不变', async () => {
  // Given 两条定义 When 用同名 ID 提交改名版本 Then 仍两条,首条原位换内容,次条不动
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    await store.upsertSdkProfile(goProfile())
    await store.upsertSdkProfile(nodeProfile())
    const result = await store.upsertSdkProfile({ ...goProfile(), name: 'Go 改名' })
    assert.equal(result.ok, true)
    assert.equal(result.sdkProfiles.length, 2, '同 ID 不该变成三条')
    assert.deepEqual(result.sdkProfiles.map((item) => item.id), ['go-single', 'node-basic'])
    assert.equal(result.sdkProfiles[0].name, 'Go 改名')
    assert.deepEqual(result.sdkProfiles[1], nodeProfile())
  })
})

test('SDK 定义:删除移除指定条目,其余原样保留', async () => {
  // Given 两条定义 When 删除其中一条 Then 只剩另一条,磁盘同步
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    await store.upsertSdkProfile(goProfile())
    await store.upsertSdkProfile(nodeProfile())
    const result = await store.removeSdkProfile('go-single')
    assert.equal(result.ok, true)
    assert.deepEqual(result.sdkProfiles, [nodeProfile()])
    const disk = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'))
    assert.deepEqual(disk.sdkProfiles, [nodeProfile()])
    // 再删最后一条:列表清空
    const last = await store.removeSdkProfile('node-basic')
    assert.equal(last.ok, true)
    assert.deepEqual(last.sdkProfiles, [])
  })
})

test('SDK 定义:删除不存在的 ID 幂等,文件一字不动', async () => {
  // Given 只有一条定义 When 删除不存在的 ID Then ok 且文件字节不变,不产生多余落盘
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    await store.upsertSdkProfile(goProfile())
    const before = await readFile(join(dir, 'settings.json'), 'utf8')
    const result = await store.removeSdkProfile('nope')
    assert.equal(result.ok, true)
    assert.deepEqual(result.sdkProfiles, [goProfile()])
    assert.equal(await readFile(join(dir, 'settings.json'), 'utf8'), before, '空删除不该改写文件')
  })
})

test('SDK 定义:文件从未落盘时删除也成功,且不建出设置文件', async () => {
  // Given 空目录 When removeSdkProfile Then ok 返回空列表,文件仍不存在
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const result = await store.removeSdkProfile('go-single')
    assert.equal(result.ok, true)
    assert.deepEqual(result.sdkProfiles, [])
    await assert.rejects(readFile(join(dir, 'settings.json'), 'utf8'))
  })
})

test('SDK 定义:非法定义返回 {ok:false,field,reason} 且不落盘', async () => {
  // Given 各类不合法定义 When upsert Then 逐个拒绝并定位字段,文件保持不存在
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const cases = [
      { profile: 'nope', field: 'profile' },
      { profile: { schemaVersion: 2, id: 'x', name: 'x', run: { executable: 'x', args: [] } }, field: 'schemaVersion' },
      { profile: { schemaVersion: 1, name: 'x', run: { executable: 'x', args: [] } }, field: 'id' },
      { profile: { schemaVersion: 1, id: 'x', name: 'x' }, field: 'run', reason: '该模板没有运行命令' },
    ]
    for (const { profile, field, reason } of cases) {
      const result = await store.upsertSdkProfile(profile)
      assert.equal(result.ok, false, JSON.stringify(profile))
      assert.equal(result.field, field)
      if (reason !== undefined) assert.equal(result.reason, reason)
    }
    await assert.rejects(readFile(join(dir, 'settings.json'), 'utf8'), '非法定义不得落盘')
  })
})

test('SDK 定义:并发 upsert 不同定义与删除互相串行,结果无丢失', async () => {
  // Given 空设置 When 四个操作并发提交 Then 全部成功,最终恰好两条且后写覆盖生效
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const results = await Promise.all([
      store.upsertSdkProfile(goProfile()),
      store.upsertSdkProfile(nodeProfile()),
      store.upsertSdkProfile({ ...goProfile(), name: 'Go 并发改名' }),
      store.removeSdkProfile('nope'),
    ])
    for (const result of results) assert.equal(result.ok, true)
    const loaded = await readSettings(dir)
    assert.deepEqual(
      [...loaded.settings.sdkProfiles].map((item) => item.id).sort(),
      ['go-single', 'node-basic'],
      `并发写入不能丢条目:实际 ${JSON.stringify(loaded.settings.sdkProfiles?.map((item) => item.id))}`,
    )
    assert.equal(loaded.settings.sdkProfiles.find((item) => item.id === 'go-single').name, 'Go 并发改名')
  })
})

test('SDK 定义:并发改一条删一条,两种交错后内容都完整', async () => {
  // Given 两条已存定义 When 并发「改首条 + 删次条」Then 最终恰为首条的改后版本
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    await store.upsertSdkProfile(goProfile())
    await store.upsertSdkProfile(nodeProfile())
    const results = await Promise.all([
      store.upsertSdkProfile({ ...goProfile(), name: 'Go 并发改名' }),
      store.removeSdkProfile('node-basic'),
    ])
    for (const result of results) assert.equal(result.ok, true)
    const loaded = await readSettings(dir)
    assert.deepEqual(loaded.settings.sdkProfiles, [{ ...goProfile(), name: 'Go 并发改名' }])
  })
})

test('SDK 定义:旧格式文件没有 sdkProfiles 键,读取保持旧快照形状', async () => {
  // Given 旧版四键设置文件 When 读取 Then 快照不带 sdkProfiles 属性,各键原值
  await withDir(async (dir) => {
    const targets = [normalizeTarget({ type: 'wsl-bare', distro: 'Ubuntu', cwd: '/w', name: '本机 WSL' })]
    const sdks = [normalizeSdk({ sdkId: 'go', name: 'Go', binDir: '/usr/local/go/bin' })]
    await writeSettings(dir, { ...emptySettings(), targets, sdks })
    const loaded = await readSettings(dir)
    assert.equal(loaded.ok, true)
    assert.equal(Object.hasOwn(loaded.settings, 'sdkProfiles'), false, '未设置时不得补空数组')
    assert.deepEqual(loaded.settings, { version: 1, targets, sdks, logMemoryLimitMiB: 16 })
    assert.equal(Object.hasOwn(emptySettings(), 'sdkProfiles'), false, '空设置同样不携带该键')
  })
})

test('SDK 定义:旧格式文件写入定义后,旧设置原样保留', async () => {
  // Given 旧版四键文件 When upsert 一份定义 Then targets/sdks/上限原值,新键出现
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const targets = [normalizeTarget({ type: 'wslc', image: 'node:24', cwd: '/w' })]
    const sdks = [normalizeSdk({ sdkId: 'go', name: 'Go', binDir: '/go' })]
    await writeSettings(dir, { ...emptySettings(), targets, sdks, logMemoryLimitMiB: 64 })
    const result = await store.upsertSdkProfile(goProfile())
    assert.equal(result.ok, true)
    const loaded = await readSettings(dir)
    assert.deepEqual(loaded.settings.targets, targets, '不得动目标')
    assert.deepEqual(loaded.settings.sdks, sdks, '不得动 SDK 条目')
    assert.equal(loaded.settings.logMemoryLimitMiB, 64, '不得动上限')
    assert.deepEqual(loaded.settings.sdkProfiles, [goProfile()])
  })
})

test('SDK 定义:sdkProfiles 不是数组时如实报告损坏', async () => {
  // Given 手写的 sdkProfiles 为字符串的文件 When 读取 Then settings-corrupted
  await withDir(async (dir) => {
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({ version: 1, targets: [], sdks: [], sdkProfiles: 'x' }, null, 2),
      'utf8',
    )
    const loaded = await readSettings(dir)
    assert.equal(loaded.ok, false)
    assert.equal(loaded.reason, 'settings-corrupted')
  })
})

test('SDK 定义:设置损坏时 upsert 与 remove 都拒绝且不改写文件', async () => {
  // Given sdkProfiles 结构损坏的文件 When upsert/remove Then 报损坏,文件字节不变
  await withDir(async (dir) => {
    const raw = JSON.stringify({ version: 1, targets: [], sdks: [], sdkProfiles: { nope: true } }, null, 2)
    await writeFile(join(dir, 'settings.json'), raw, 'utf8')
    const store = createSettingsStore({ dataDir: dir })
    const upserted = await store.upsertSdkProfile(goProfile())
    assert.equal(upserted.ok, false)
    assert.equal(upserted.reason, 'settings-corrupted')
    const removed = await store.removeSdkProfile('go-single')
    assert.equal(removed.ok, false)
    assert.equal(removed.reason, 'settings-corrupted')
    assert.equal(await readFile(join(dir, 'settings.json'), 'utf8'), raw, '损坏文件不得被覆写')
  })
})
