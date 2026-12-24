// 全局设置:目标与 SDK 条目。守的是 ID 公式、先查后建与并发写入。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  LOG_MEMORY_DEFAULT_MIB,
  TARGET_HASH_KEYS,
  TARGET_TYPES,
  createSettingsStore,
  emptySettings,
  normalizeSdk,
  normalizeTarget,
  readSettings,
  targetIdOf,
  writeSettings,
} from '../src/lib/settings.mjs'

const safeRm = async (dir) => {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  } catch {
    // Windows 偶尔来不及释放句柄
  }
}

const withDir = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-settings-'))
  try {
    return await fn(dir)
  } finally {
    await safeRm(dir)
  }
}

test('设置:文件不存在时是空设置,不是错误', async () => {
  await withDir(async (dir) => {
    const loaded = await readSettings(dir)
    assert.equal(loaded.ok, true)
    assert.deepEqual(loaded.settings.targets, [])
    assert.deepEqual(loaded.settings.sdks, [])
    assert.equal(loaded.missing, true)
  })
})

test('设置:文件损坏如实报告,不猜', async () => {
  await withDir(async (dir) => {
    await writeFile(join(dir, 'settings.json'), '{ 这不是 JSON', 'utf8')
    const loaded = await readSettings(dir)
    assert.equal(loaded.ok, false)
    assert.equal(loaded.reason, 'settings-corrupted')
  })
})

test('设置:写读往返保持一致', async () => {
  await withDir(async (dir) => {
    const settings = {
      ...emptySettings(),
      targets: [normalizeTarget({ type: 'wsl-bare', distro: 'Ubuntu', cwd: '/w', name: '本机 WSL' })],
      sdks: [normalizeSdk({ sdkId: 'go', name: 'Go', binDir: '/usr/local/go/bin', env: { GOROOT: '/usr/local/go' } })],
    }
    await writeSettings(dir, settings)
    const loaded = await readSettings(dir)
    assert.equal(loaded.ok, true)
    assert.equal(loaded.settings.targets.length, 1)
    assert.equal(loaded.settings.targets[0].type, 'wsl-bare')
    assert.equal(loaded.settings.targets[0].distro, 'Ubuntu')
    assert.equal(loaded.settings.sdks[0].binDir, '/usr/local/go/bin')
    assert.equal(loaded.settings.sdks[0].env.GOROOT, '/usr/local/go')
  })
})

test('目标 ID:五种类型都有固定的哈希键清单', () => {
  for (const type of TARGET_TYPES) {
    assert.ok(Array.isArray(TARGET_HASH_KEYS[type]), `${type} 必须有哈希键清单`)
  }
  assert.deepEqual(TARGET_HASH_KEYS.local, ['sdkId'])
  assert.deepEqual(TARGET_HASH_KEYS['docker-remote'], ['sshHost', 'image', 'volumes', 'ports'])
  for (const keys of Object.values(TARGET_HASH_KEYS)) assert.equal(keys.includes('cwd'), false, '运行路径不属于目标')
})

test('目标 ID:路径分隔符统一成正斜杠,大小写保留', () => {
  const a = targetIdOf('docker-local', { image: 'node:24', volumes: ['C:\\src:/work:rw'] })
  const b = targetIdOf('docker-local', { image: 'node:24', volumes: ['C:/src:/work:rw'] })
  assert.equal(a, b, '路径分隔符不该影响 ID')
  const c = targetIdOf('docker-local', { image: 'node:24', volumes: ['c:/src:/work:rw'] })
  assert.notEqual(a, c, '大小写必须区分')
  const d = targetIdOf('wslc', { image: 'Node:24' })
  assert.notEqual(targetIdOf('wslc', { image: 'node:24' }), d, '镜像名大小写必须区分')
})

test('目标 ID:local 的 ID 随绑定的 SDK 条目变化', () => {
  const a = targetIdOf('local', { sdkId: 'go' })
  const b = targetIdOf('local', { sdkId: 'node' })
  assert.notEqual(a, b)
})

test('目标规范化:只保留该类型用到的参数', () => {
  const target = normalizeTarget({ type: 'wsl-bare', distro: 'Ubuntu', cwd: '/w', image: 'ignored', name: '甲' })
  assert.equal(target.image, undefined, 'wsl-bare 不该留下 image')
  assert.equal(target.distro, 'Ubuntu')
  assert.equal(target.name, '甲')
})

test('目标规范化:认不出的类型返回 null', () => {
  assert.equal(normalizeTarget({ type: 'k8s', name: 'x' }), null)
})

test('先查后建:同参数重复提交只留下一条', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const candidate = { type: 'docker-remote', sshHost: 'dev17', image: 'node:24-alpine', cwd: '/w', name: '远端' }
    const first = await store.upsertTargets([candidate])
    assert.equal(first.ok, true)
    assert.equal(first.targets.length, 1)
    const second = await store.upsertTargets([candidate])
    assert.equal(second.ok, true)
    assert.equal(second.targets.length, 1, '同参数不能建出第二条')
    assert.equal(second.targetIds[0], first.targetIds[0], 'ID 必须一致')
  })
})

test('先查后建:名字不同但参数相同仍是同一个条目', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const a = await store.upsertTargets([{ type: 'wslc', image: 'node:24', cwd: '/w', name: '甲' }])
    const b = await store.upsertTargets([{ type: 'wslc', image: 'node:24', cwd: '/w', name: '乙' }])
    assert.equal(b.targetIds[0], a.targetIds[0], '名称不参与哈希')
    assert.equal(b.targets.length, 1)
  })
})

test('并发写入:同一批候选同时提交不会建出重复条目', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const candidate = { type: 'docker-local', image: 'alpine', cwd: '/w', name: '本机容器' }
    const results = await Promise.all([
      store.upsertTargets([candidate]),
      store.upsertTargets([candidate]),
      store.upsertTargets([candidate]),
    ])
    for (const result of results) assert.equal(result.ok, true)
    const loaded = await readSettings(dir)
    assert.equal(loaded.settings.targets.length, 1, `并发写入不能建出多条:实际 ${loaded.settings.targets.length}`)
  })
})

test('SDK:upsert 同 ID 覆盖、不同 ID 追加', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    await store.upsertSdks([{ sdkId: 'go', name: 'Go', binDir: '/a' }])
    // 编辑已有条目必须真的生效,否则「改显示名称」这个能力是假的
    await store.upsertSdks([{ sdkId: 'go', name: 'Go 新', binDir: '/b' }])
    const loaded = await readSettings(dir)
    assert.equal(loaded.settings.sdks.length, 1, '同 ID 不该变成两条')
    assert.equal(loaded.settings.sdks[0].binDir, '/b', '编辑要覆盖旧值')
    assert.equal(loaded.settings.sdks[0].name, 'Go 新')

    await store.upsertSdks([{ sdkId: 'py', name: 'Py', binDir: '/c' }])
    const after = await readSettings(dir)
    assert.equal(after.settings.sdks.length, 2, '不同 ID 追加')
  })
})

test('删除:目标与 SDK 各自能被移除', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const added = await store.upsertTargets([{ type: 'wslc', image: 'node:24', cwd: '/w' }])
    await store.upsertSdks([{ sdkId: 'go', name: 'Go', binDir: '/a' }])
    await store.removeTarget(added.targetIds[0])
    await store.removeSdk('go')
    const loaded = await readSettings(dir)
    assert.equal(loaded.settings.targets.length, 0)
    assert.equal(loaded.settings.sdks.length, 0)
  })
})

test('设置:落盘内容带版本号', async () => {
  await withDir(async (dir) => {
    await writeSettings(dir, emptySettings())
    const parsed = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'))
    assert.equal(parsed.version, 2)
    assert.deepEqual(parsed.targets, [])
  })
})

test('设置:旧版本文件里的目标读入时丢弃不迁移', async () => {
  await withDir(async (dir) => {
    await writeSettings(dir, emptySettings())
    // 模拟旧版文件:目标带运行路径(cwd),版本号是旧的
    await writeFile(join(dir, 'settings.json'), `${JSON.stringify({
      version: 1,
      targets: [
        { type: 'ssh', name: '旧主机', serverId: 's1', sshHost: 'box', cwd: '/srv/app' },
        { type: 'docker-local', name: '旧容器', image: 'node:22-alpine', cwd: '/work' },
      ],
      sdks: [],
    }, null, 2)}\n`, 'utf8')
    const loaded = await readSettings(dir)
    assert.equal(loaded.ok, true)
    assert.deepEqual(loaded.settings.targets, [], '旧模型的目标直接清空')
    // 清理后写回即按当前版本落盘,旧目标不再出现
    await writeSettings(dir, loaded.settings)
    assert.equal(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')).version, 2)
  })
})

// ---- 迁移补建:只补不覆盖 ----

test('迁移补建:同 ID 已存在的 SDK 原样保留,用户改过的字段不被冲掉', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    // 用户先自己改过一条 SDK
    await store.upsertSdks([{ sdkId: 'go', name: '用户改过的名字', binDir: '/user/bin', isDefault: true }])
    const result = await store.ensureEntries({ sdks: [{ sdkId: 'go', name: '迁移默认名', binDir: '/migrated/bin' }] })
    assert.equal(result.ok, true)
    assert.deepEqual(result.sdks, [{ sdkId: 'go', created: false }], '已存在:这一项没有补建')
    const loaded = await readSettings(dir)
    assert.equal(loaded.settings.sdks.length, 1)
    assert.equal(loaded.settings.sdks[0].name, '用户改过的名字', '迁移不得覆盖用户改过的显示名')
    assert.equal(loaded.settings.sdks[0].binDir, '/user/bin', '迁移不得覆盖用户改过的路径')
    assert.equal(loaded.settings.sdks[0].isDefault, true)
  })
})

test('迁移补建:缺失的 SDK 与目标同一次落盘补齐,二次调用全部复用', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const first = await store.ensureEntries({
      sdks: [{ sdkId: 'go', binDir: '/go' }],
      targets: [{ type: 'wslc', image: 'node:24', cwd: '/w' }],
    })
    assert.equal(first.applied, true)
    assert.equal(first.sdks[0].created, true)
    assert.equal(first.targets[0].created, true)
    const loaded = await readSettings(dir)
    assert.equal(loaded.settings.sdks.length, 1)
    assert.equal(loaded.settings.targets.length, 1)

    const second = await store.ensureEntries({
      sdks: [{ sdkId: 'go', binDir: '/go' }],
      targets: [{ type: 'wslc', image: 'node:24', cwd: '/w' }],
    })
    assert.equal(second.applied, false, '第二次什么也没补')
    assert.equal(second.sdks[0].created, false)
    assert.equal(second.targets[0].created, false)
    const again = await readSettings(dir)
    assert.equal(again.settings.sdks.length, 1, '幂等:不会建出重复条目')
    assert.equal(again.settings.targets.length, 1)
  })
})

test('迁移补建:没有可补的项时不落盘', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    const result = await store.ensureEntries({})
    assert.equal(result.ok, true)
    assert.equal(result.applied, false)
    // 文件压根没建出来
    await assert.rejects(readFile(join(dir, 'settings.json'), 'utf8'))
  })
})

// ---- 日志内存上限 ----

test('日志内存上限:缺省是 16 MiB,越界或非整数回落默认', async () => {
  await withDir(async (dir) => {
    const missing = await readSettings(dir)
    assert.equal(missing.settings.logMemoryLimitMiB, LOG_MEMORY_DEFAULT_MIB)
    for (const bad of [0, 257, 1.5, -1, '32', null]) {
      await writeSettings(dir, { targets: [], sdks: [], logMemoryLimitMiB: bad })
      const loaded = await readSettings(dir)
      assert.equal(loaded.ok, true, '不合法不是损坏')
      assert.equal(loaded.settings.logMemoryLimitMiB, LOG_MEMORY_DEFAULT_MIB, `${String(bad)} 要回落默认`)
    }
  })
})

test('日志内存上限:1 与 256 两个端点都是合法值', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    assert.equal((await store.setLogMemory(1)).ok, true)
    assert.equal((await readSettings(dir)).settings.logMemoryLimitMiB, 1)
    assert.equal((await store.setLogMemory(256)).ok, true)
    assert.equal((await readSettings(dir)).settings.logMemoryLimitMiB, 256)
  })
})

test('日志内存上限:非法值不落盘,已存的值保持不变', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    await store.setLogMemory(8)
    for (const bad of [0, 257, 1.5, '64', undefined]) {
      const result = await store.setLogMemory(bad)
      assert.equal(result.ok, false, `${String(bad)} 要拒绝`)
      assert.equal(result.reason, 'settings-invalid-value')
      assert.equal((await readSettings(dir)).settings.logMemoryLimitMiB, 8, '拒绝时不能动已存的值')
    }
  })
})

test('ACC-SETTINGS-09 设置保存和面板迁移并发时两种提交顺序都保留完整内容', async () => {
  for (const saveFirst of [true, false]) {
    await withDir(async (dir) => {
      const store = createSettingsStore({ dataDir: dir })
      const save = () => store.setLogMemory(64)
      const migrate = () => store.ensureEntries({
        sdks: [{ sdkId: 'go', binDir: '/go' }],
        targets: [{ type: 'local', sdkId: 'go' }],
      })
      const writes = saveFirst ? [save(), migrate()] : [migrate(), save()]
      const results = await Promise.all(writes)
      assert.equal(results[saveFirst ? 0 : 1].ok, true)
      assert.equal(results[saveFirst ? 1 : 0].applied, true)
      const disk = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'))
      assert.equal(disk.logMemoryLimitMiB, 64)
      assert.deepEqual(disk.sdks.map(item => item.sdkId), ['go'])
      assert.deepEqual(disk.targets.map(item => item.sdkId), ['go'])
    })
  }
})

test('日志内存上限:保存时保留目标、SDK 与迁移下来的条目', async () => {
  await withDir(async (dir) => {
    const store = createSettingsStore({ dataDir: dir })
    await store.upsertSdks([{ sdkId: 'go', binDir: '/go' }])
    await store.upsertTargets([{ type: 'wslc', image: 'node:24', cwd: '/w' }])
    await store.setLogMemory(64)
    const loaded = await readSettings(dir)
    assert.equal(loaded.settings.logMemoryLimitMiB, 64)
    assert.equal(loaded.settings.sdks.length, 1, '改上限不得动 SDK')
    assert.equal(loaded.settings.targets.length, 1, '改上限不得动目标')
  })
})
