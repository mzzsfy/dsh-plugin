// 设置存储:默认值来源、读回宽容、写路径严格、损坏文件容错、原子落盘。
// 关键口径:缺省值不在这里复制字面量,必须与 queue.mjs / output.mjs 的常量同源;
// 写非法值一律拒绝而不是夹取——用户填 64 就是想 64,悄悄改成 32 是不可排查的事故。
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_LOG_BUFFER_BYTES,
  MAX_LOG_BUFFER_BYTES,
  MIN_LOG_BUFFER_BYTES,
} from '../src/lib/output.mjs'
import { DEFAULT_INSTANCE_LIMIT, DEFAULT_MAX_CONCURRENT } from '../src/lib/queue.mjs'
import {
  createSettingsStore,
  DEFAULT_SETTINGS,
  normalizeSettings,
  SETTINGS_FILE_NAME,
  SETTINGS_KEYS,
  SETTINGS_LIMITS,
  SETTINGS_VERSION,
  settingsPath,
  validateSettings,
} from '../src/lib/settings.mjs'

const quiet = { warn() {}, info() {}, error() {} }

const sandbox = async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-settings-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('默认值与 queue.mjs / output.mjs 的常量同源,不各写一份字面量', () => {
  assert.equal(DEFAULT_SETTINGS.maxConcurrent, DEFAULT_MAX_CONCURRENT)
  assert.equal(DEFAULT_SETTINGS.instanceLimit, DEFAULT_INSTANCE_LIMIT)
  assert.equal(DEFAULT_SETTINGS.logBufferBytes, DEFAULT_LOG_BUFFER_BYTES)
  assert.equal(SETTINGS_LIMITS.maxConcurrent.default, DEFAULT_MAX_CONCURRENT)
  assert.equal(SETTINGS_LIMITS.instanceLimit.default, DEFAULT_INSTANCE_LIMIT)
  assert.equal(SETTINGS_LIMITS.logBufferBytes.default, DEFAULT_LOG_BUFFER_BYTES)
  assert.deepEqual([...SETTINGS_KEYS], ['maxConcurrent', 'instanceLimit', 'logBufferBytes'])
})

test('区间:全局 1-32,单配置 1-16,日志缓冲 16 KiB - 16 MiB', () => {
  assert.deepEqual({ min: SETTINGS_LIMITS.maxConcurrent.min, max: SETTINGS_LIMITS.maxConcurrent.max }, { min: 1, max: 32 })
  assert.deepEqual({ min: SETTINGS_LIMITS.instanceLimit.min, max: SETTINGS_LIMITS.instanceLimit.max }, { min: 1, max: 16 })
  assert.equal(SETTINGS_LIMITS.logBufferBytes.min, MIN_LOG_BUFFER_BYTES)
  assert.equal(SETTINGS_LIMITS.logBufferBytes.max, MAX_LOG_BUFFER_BYTES)
  assert.equal(MIN_LOG_BUFFER_BYTES, 16 * 1024)
  assert.equal(MAX_LOG_BUFFER_BYTES, 16 * 1024 * 1024)
})

test('日志缓冲:默认 256 KiB,十进制 256000 不是默认值', () => {
  assert.equal(DEFAULT_SETTINGS.logBufferBytes, 256 * 1024)
  assert.equal(DEFAULT_SETTINGS.logBufferBytes, 262144)
  assert.notEqual(DEFAULT_SETTINGS.logBufferBytes, 256000)
})

test('validateSettings:两端闭区间合法,越界一档即拒绝', () => {
  assert.deepEqual(validateSettings({ maxConcurrent: 1 }), { ok: true, value: { maxConcurrent: 1 } })
  assert.deepEqual(validateSettings({ maxConcurrent: 32 }), { ok: true, value: { maxConcurrent: 32 } })
  assert.deepEqual(validateSettings({ instanceLimit: 16 }), { ok: true, value: { instanceLimit: 16 } })
  for (const bad of [0, 33, -1, 1.5, '8', null, true, NaN, Infinity]) {
    const result = validateSettings({ maxConcurrent: bad })
    assert.equal(result.ok, false, `maxConcurrent=${String(bad)} 不该通过`)
    assert.equal(result.error.code, 'settings/range')
    assert.equal(result.error.field, 'maxConcurrent')
  }
  assert.equal(validateSettings({ instanceLimit: 17 }).ok, false)
})

test('validateSettings:日志缓冲越界一档即拒绝,不静默夹取', () => {
  assert.deepEqual(validateSettings({ logBufferBytes: MIN_LOG_BUFFER_BYTES }), { ok: true, value: { logBufferBytes: MIN_LOG_BUFFER_BYTES } })
  assert.deepEqual(validateSettings({ logBufferBytes: MAX_LOG_BUFFER_BYTES }), { ok: true, value: { logBufferBytes: MAX_LOG_BUFFER_BYTES } })
  assert.deepEqual(validateSettings({ logBufferBytes: DEFAULT_LOG_BUFFER_BYTES }), { ok: true, value: { logBufferBytes: DEFAULT_LOG_BUFFER_BYTES } })
  const rejects = [MIN_LOG_BUFFER_BYTES - 1, MAX_LOG_BUFFER_BYTES + 1, 0, -1, 1.5, '262144', null, true, NaN, Infinity]
  for (const bad of rejects) {
    const result = validateSettings({ logBufferBytes: bad })
    assert.equal(result.ok, false, `logBufferBytes=${String(bad)} 不该通过`)
    assert.equal(result.error.code, 'settings/range')
    assert.equal(result.error.field, 'logBufferBytes')
    // 错误消息必须把区间原样报出来,用户据此知道该怎么填
    assert.match(result.error.message, new RegExp(`${MIN_LOG_BUFFER_BYTES}-${MAX_LOG_BUFFER_BYTES}`, 'u'))
  }
})

test('validateSettings:未知键与空对象/非对象分开报错', () => {
  const unknown = validateSettings({ maxConcurrents: 4 })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'settings/unknown')
  assert.equal(validateSettings(null).ok, false)
  assert.equal(validateSettings([]).error.code, 'settings/body')
  // 空补丁本身合法,是否允许写空由 store 决定
  assert.deepEqual(validateSettings({}), { ok: true, value: {} })
})

test('normalizeSettings:合法字段保留,非法字段与未知字段丢弃,缺的补默认', () => {
  assert.deepEqual(normalizeSettings({}), { ...DEFAULT_SETTINGS })
  assert.deepEqual(normalizeSettings(null), { ...DEFAULT_SETTINGS })
  assert.deepEqual(normalizeSettings([]), { ...DEFAULT_SETTINGS })
  assert.deepEqual(normalizeSettings({ maxConcurrent: 12 }), { maxConcurrent: 12, instanceLimit: DEFAULT_INSTANCE_LIMIT, logBufferBytes: DEFAULT_LOG_BUFFER_BYTES })
  // 越界与类型错误都退回默认:设置文件是用户资产,一个字段坏掉不该让整份不可用
  assert.deepEqual(normalizeSettings({ maxConcurrent: 99, instanceLimit: 'x' }), { ...DEFAULT_SETTINGS })
  assert.deepEqual(normalizeSettings({ maxConcurrent: 3, version: 1, extra: true }), { maxConcurrent: 3, instanceLimit: DEFAULT_INSTANCE_LIMIT, logBufferBytes: DEFAULT_LOG_BUFFER_BYTES })
  // 日志缓冲同理:越界只让这一个字段回默认,其它字段照常保留
  assert.deepEqual(
    normalizeSettings({ maxConcurrent: 5, logBufferBytes: 1 }),
    { maxConcurrent: 5, instanceLimit: DEFAULT_INSTANCE_LIMIT, logBufferBytes: DEFAULT_LOG_BUFFER_BYTES },
  )
})

test('settingsPath:落在数据目录下,文件名固定', () => {
  assert.equal(settingsPath('/data/run-dashboard'), join('/data/run-dashboard', SETTINGS_FILE_NAME))
  assert.equal(SETTINGS_FILE_NAME, 'settings.json')
})

test('load:文件不存在时给默认值,exists=false 且不落盘', async (t) => {
  const dir = await sandbox(t)
  const store = createSettingsStore({ dataDir: dir, logger: quiet })
  const loaded = await store.load()
  assert.equal(loaded.ok, true)
  assert.deepEqual(loaded.value, { ...DEFAULT_SETTINGS })
  assert.equal(loaded.exists, false)
  assert.equal(loaded.corrupt, false)
  await assert.rejects(readFile(store.file, 'utf8'), { code: 'ENOENT' })
})

test('update:落盘后可读回,文件带 version 与稳定字段序', async (t) => {
  const dir = await sandbox(t)
  const store = createSettingsStore({ dataDir: dir, logger: quiet })
  const written = await store.update({ maxConcurrent: 20 })
  assert.equal(written.ok, true)
  assert.deepEqual(written.value, { maxConcurrent: 20, instanceLimit: DEFAULT_INSTANCE_LIMIT, logBufferBytes: DEFAULT_LOG_BUFFER_BYTES })
  assert.deepEqual(written.saved, ['maxConcurrent'])

  const text = await readFile(store.file, 'utf8')
  const document = JSON.parse(text)
  assert.equal(document.version, SETTINGS_VERSION)
  assert.equal(document.maxConcurrent, 20)
  assert.equal(document.instanceLimit, DEFAULT_INSTANCE_LIMIT)
  assert.equal(document.logBufferBytes, DEFAULT_LOG_BUFFER_BYTES)

  const loaded = await createSettingsStore({ dataDir: dir, logger: quiet }).load()
  assert.deepEqual(loaded.value, { maxConcurrent: 20, instanceLimit: DEFAULT_INSTANCE_LIMIT, logBufferBytes: DEFAULT_LOG_BUFFER_BYTES })
  assert.equal(loaded.exists, true)
})

test('update:日志缓冲可读写并落盘,部分更新不动其它字段', async (t) => {
  const dir = await sandbox(t)
  const store = createSettingsStore({ dataDir: dir, logger: quiet })
  const written = await store.update({ logBufferBytes: 1024 * 1024 })
  assert.equal(written.ok, true)
  assert.deepEqual(written.saved, ['logBufferBytes'])
  assert.equal(written.value.logBufferBytes, 1024 * 1024)
  assert.equal(written.value.maxConcurrent, DEFAULT_MAX_CONCURRENT)

  const document = JSON.parse(await readFile(store.file, 'utf8'))
  assert.equal(document.logBufferBytes, 1024 * 1024)

  const loaded = await store.load()
  assert.equal(loaded.value.logBufferBytes, 1024 * 1024)
})

test('update:日志缓冲越界拒绝写,磁盘原样不动', async (t) => {
  const dir = await sandbox(t)
  const store = createSettingsStore({ dataDir: dir, logger: quiet })
  assert.equal((await store.update({ logBufferBytes: 64 * 1024 })).ok, true)
  const before = await readFile(store.file, 'utf8')
  for (const bad of [MIN_LOG_BUFFER_BYTES - 1, MAX_LOG_BUFFER_BYTES + 1, 1.5, '262144']) {
    const rejected = await store.update({ logBufferBytes: bad })
    assert.equal(rejected.ok, false, String(bad))
    assert.equal(rejected.error.code, 'settings/range')
    assert.equal(rejected.error.field, 'logBufferBytes')
  }
  assert.equal(await readFile(store.file, 'utf8'), before)
})

test('update:部分更新只改给定字段,其余保留已存值', async (t) => {
  const dir = await sandbox(t)
  const store = createSettingsStore({ file: join(dir, 'nested', 'deep', SETTINGS_FILE_NAME), logger: quiet })
  // 目录不存在时自己建:显式 settingsFile 指向的目录可能还没落过任何文件
  assert.equal((await store.update({ maxConcurrent: 5 })).ok, true)
  assert.equal((await store.update({ instanceLimit: 4 })).ok, true)
  const loaded = await store.load()
  assert.deepEqual(loaded.value, { maxConcurrent: 5, instanceLimit: 4, logBufferBytes: DEFAULT_LOG_BUFFER_BYTES })
})

test('update:越界与未知键拒绝写,磁盘原样不动', async (t) => {
  const dir = await sandbox(t)
  const store = createSettingsStore({ dataDir: dir, logger: quiet })
  assert.equal((await store.update({ maxConcurrent: 9 })).ok, true)
  const before = await readFile(store.file, 'utf8')

  const tooBig = await store.update({ maxConcurrent: 33 })
  assert.equal(tooBig.ok, false)
  assert.equal(tooBig.error.code, 'settings/range')
  const unknown = await store.update({ nope: 1 })
  assert.equal(unknown.error.code, 'settings/unknown')
  // 空补丁不是请求:没有要写的东西就明说,不静默成功
  const empty = await store.update({})
  assert.equal(empty.ok, false)
  assert.equal(empty.error.code, 'settings/body')

  assert.equal(await readFile(store.file, 'utf8'), before)
})

test('update:非法补丁里的合法字段也不会被部分写入', async (t) => {
  const dir = await sandbox(t)
  const store = createSettingsStore({ dataDir: dir, logger: quiet })
  const result = await store.update({ maxConcurrent: 6, instanceLimit: 99 })
  assert.equal(result.ok, false)
  assert.equal(result.error.field, 'instanceLimit')
  await assert.rejects(readFile(store.file, 'utf8'), { code: 'ENOENT' })
})

test('损坏文件容错:非法 JSON 给默认值,标记 corrupt,原文另存备份', async (t) => {
  const dir = await sandbox(t)
  const store = createSettingsStore({ dataDir: dir, logger: quiet })
  await writeFile(store.file, '{ "maxConcurrent": 12,', 'utf8')

  const loaded = await store.load()
  assert.equal(loaded.ok, true)
  assert.deepEqual(loaded.value, { ...DEFAULT_SETTINGS })
  assert.equal(loaded.exists, true)
  assert.equal(loaded.corrupt, true)
  assert.equal(await readFile(`${store.file}.corrupt`, 'utf8'), '{ "maxConcurrent": 12,')

  // 损坏文件不挡写入:用户不必先手工删文件
  const written = await store.update({ instanceLimit: 3 })
  assert.equal(written.ok, true)
  assert.equal(written.value.maxConcurrent, DEFAULT_MAX_CONCURRENT)
  const repaired = await store.load()
  assert.equal(repaired.corrupt, false)
  assert.deepEqual(repaired.value, { maxConcurrent: DEFAULT_MAX_CONCURRENT, instanceLimit: 3, logBufferBytes: DEFAULT_LOG_BUFFER_BYTES })
})

test('损坏文件容错:JSON 合法但字段越界时逐字段回默认,不整份丢弃', async (t) => {
  const dir = await sandbox(t)
  const store = createSettingsStore({ dataDir: dir, logger: quiet })
  await writeFile(store.file, JSON.stringify({ maxConcurrent: 7, instanceLimit: 99, logBufferBytes: 1 }), 'utf8')
  const loaded = await store.load()
  assert.deepEqual(loaded.value, { maxConcurrent: 7, instanceLimit: DEFAULT_INSTANCE_LIMIT, logBufferBytes: DEFAULT_LOG_BUFFER_BYTES })
  assert.equal(loaded.corrupt, false)
})

test('损坏文件容错:顶层不是对象(数组/字符串/null)按默认处理', async (t) => {
  const dir = await sandbox(t)
  for (const text of ['[]', '"x"', 'null', '42']) {
    const file = join(dir, `s-${text.replace(/[^a-z0-9]/gu, '')}.json`)
    await writeFile(file, text, 'utf8')
    const store = createSettingsStore({ file, logger: quiet })
    const loaded = await store.load()
    assert.equal(loaded.ok, true, text)
    assert.deepEqual(loaded.value, { ...DEFAULT_SETTINGS }, text)
  }
})

test('load:目录位置不可读时报 settings/read,不抛异常', async (t) => {
  const dir = await sandbox(t)
  // 把文件位置做成目录:readFile 抛 EISDIR,走错误分支而不是崩溃
  const file = join(dir, SETTINGS_FILE_NAME)
  await mkdir(file, { recursive: true })
  const store = createSettingsStore({ file, logger: quiet })
  const loaded = await store.load()
  assert.equal(loaded.ok, false)
  assert.equal(loaded.error.code, 'settings/read')
})

test('落盘使用临时文件改名,不留 .tmp 残骸', async (t) => {
  const dir = await sandbox(t)
  const store = createSettingsStore({ dataDir: dir, logger: quiet })
  await store.update({ maxConcurrent: 2 })
  await store.update({ maxConcurrent: 3 })
  const { readdir } = await import('node:fs/promises')
  const entries = await readdir(dir)
  assert.deepEqual(entries.sort(), [SETTINGS_FILE_NAME])
})

test('调用方默认值同样过区间:越界的日志缓冲回落到常量,合法值原文保留', async (t) => {
  const dir = await sandbox(t)
  const over = createSettingsStore({ dataDir: dir, defaults: { logBufferBytes: MAX_LOG_BUFFER_BYTES + 1 }, logger: quiet })
  assert.equal((await over.load()).value.logBufferBytes, DEFAULT_LOG_BUFFER_BYTES)
  const custom = createSettingsStore({ dataDir: dir, defaults: { logBufferBytes: 512 * 1024 }, logger: quiet })
  assert.equal((await custom.load()).value.logBufferBytes, 512 * 1024)
})