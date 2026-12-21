// global 浮层轮询指纹缓存 BDD:stat 指纹命中不重复读盘,产物变更即失效,
// 删除/损坏文件与目录缺失不残留缓存条目。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, writeFile, utimes, rm, readdir, mkdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { listWorkspaceCachesCached, updatePrompts, updateWorkspaceCache } = await import('../src/history-cache.mjs')

// HC4/HC5 使用真实文件边界,分别验证热重载互斥、文件独立和失败恢复。
test('HC4 Given two module generations, When transactions overlap, Then both acknowledged changes survive', async (t) => {
  const dir = await makeDir(t)
  const next = await import('../src/history-cache.mjs?generation=next')
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const first = updatePrompts(dir, async (items) => { started.resolve(); await release.promise; return [...items, { text: 'A', at: 1 }] })
  await started.promise
  const second = next.updatePrompts(dir, (items) => [...items, { text: 'B', at: 2 }])
  release.resolve()
  await Promise.all([first, second])
  assert.deepEqual((await readPrompts(dir)).map((item) => item.text), ['A', 'B'])
})

test('HC5 Given blocked prompt commit, When another file commits and failed task follows, Then files stay independent and queue recovers', async (t) => {
  const dir = await makeDir(t)
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const first = updatePrompts(dir, async (items) => { started.resolve(); await release.promise; return items })
  await started.promise
  try {
    await updateWorkspaceCache(dir, 'C:\\other', () => ({ entries: [{ text: 'independent', at: 1 }], extracts: {} }))
    assert.equal((await readWorkspaceCache(dir, 'C:\\other')).entries[0].text, 'independent')
  } finally { release.resolve() }
  await first
  await assert.rejects(updatePrompts(dir, () => { throw new Error('injected failure') }), /injected failure/)
  await updatePrompts(dir, () => [{ text: 'after failure', at: 2 }])
  assert.equal((await readPrompts(dir))[0].text, 'after failure')
})

async function makeDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cx-fp-cache-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function writeCache(dir, name, cwd, entries, mtime) {
  const file = join(dir, name)
  await writeFile(file, JSON.stringify({ cwd, entries }), 'utf8')
  if (mtime !== undefined) await utimes(file, mtime, mtime)
  return file
}

test('指纹命中:产物未变时复用解析结果,内容对象同引用', async (t) => {
  const dir = await makeDir(t)
  await writeCache(dir, 'a-1.json', 'C:\\a', [{ sid: 's1', text: 'x' }])
  const first = await listWorkspaceCachesCached(dir)
  assert.equal(first.length, 1)
  assert.equal(first[0].cwd, 'C:\\a')
  // When 再次读取(文件未动)
  const second = await listWorkspaceCachesCached(dir)
  // Then 指纹命中,返回缓存中的同一解析对象
  assert.equal(second[0], first[0])
})

test('指纹失效:文件内容变更后重读,新内容可见', async (t) => {
  const dir = await makeDir(t)
  const stamp = new Date()
  const file = await writeCache(dir, 'b-1.json', 'C:\\b', [{ sid: 's1', text: 'old' }], stamp)
  const first = await listWorkspaceCachesCached(dir)
  assert.equal(first[0].entries[0].text, 'old')
  // When 追加条目并推进 mtime(写入侧经临时文件改名,mtime 必变)
  await writeFile(file, JSON.stringify({ cwd: 'C:\\b', entries: [{ sid: 's1', text: 'old' }, { sid: 's2', text: 'new' }] }), 'utf8')
  const later = new Date(stamp.getTime() + 2000)
  await utimes(file, later, later)
  const second = await listWorkspaceCachesCached(dir)
  // Then 新内容可见
  assert.equal(second[0].entries.length, 2)
  assert.equal(second[0].entries[1].text, 'new')
})

test('卫生:文件删除与目录缺失清空对应缓存', async (t) => {
  const dir = await makeDir(t)
  const file = await writeCache(dir, 'c-1.json', 'C:\\c', [])
  await listWorkspaceCachesCached(dir)
  // When 删除文件后再读
  await rm(file)
  const afterRemove = await listWorkspaceCachesCached(dir)
  // Then 结果为空(目录仍在,缓存条目清除)
  assert.deepEqual(afterRemove, [])
  // When 目录整个消失(缓存目录被手工清理)
  await rm(dir, { recursive: true, force: true })
  const afterDirGone = await listWorkspaceCachesCached(dir)
  // Then 返回空数组不抛
  assert.deepEqual(afterDirGone, [])
  // 目录恢复后缓存可重建
  await mkdir(dir, { recursive: true })
  assert.deepEqual(await readdir(dir), [])
  await writeCache(dir, 'd-1.json', 'C:\\d', [{ sid: 's9', text: 'fresh' }])
  const rebuilt = await listWorkspaceCachesCached(dir)
  assert.equal(rebuilt.length, 1)
  assert.equal(rebuilt[0].entries[0].text, 'fresh')
})

test('过滤:损坏文件与 prompts.json 不进结果', async (t) => {
  const dir = await makeDir(t)
  await writeFile(join(dir, 'broken.json'), '{not json', 'utf8')
  await writeFile(join(dir, 'prompts.json'), JSON.stringify({ items: [] }), 'utf8')
  await writeCache(dir, 'ok-1.json', 'C:\\ok', [])
  const caches = await listWorkspaceCachesCached(dir)
  assert.equal(caches.length, 1)
  assert.equal(caches[0].cwd, 'C:\\ok')
})

// ── 文件名卫生与常用提示词读写 ──

const { readWorkspaceCache, writeWorkspaceCache, readPrompts, writePrompts } = await import('../src/history-cache.mjs')

test('盘根工作区:C:\\ 读写不抛且文件名不含冒号(win32 非法字符)', async (t) => {
  const dir = await makeDir(t)
  await writeWorkspaceCache(dir, 'C:\\', { entries: [{ sid: 's1', text: '盘根输入' }], extracts: {} })
  const names = await readdir(dir)
  assert.equal(names.length, 1)
  assert.equal(names[0].includes(':'), false, '盘根 leaf 不得携带冒号')
  const back = await readWorkspaceCache(dir, 'C:\\')
  assert.equal(back.entries[0].text, '盘根输入')
})

test('root 回退:纯符号工作区路径的缓存文件落 root-<hash>.json', async (t) => {
  const dir = await makeDir(t)
  await writeWorkspaceCache(dir, '?#?', { entries: [], extracts: {} })
  const names = await readdir(dir)
  assert.equal(names.length, 1)
  assert.match(names[0], /^root-[0-9a-f]{8}\.json$/)
})

test('readPrompts 归一化:非法形状回退空数组,非字符串 text 与缺 at 条目被清洗', async (t) => {
  const dir = await makeDir(t)
  // 文件缺失 → 空数组
  assert.deepEqual(await readPrompts(dir), [])
  // 损坏 JSON → 空数组
  await writeFile(join(dir, 'prompts.json'), '{nope', 'utf8')
  assert.deepEqual(await readPrompts(dir), [])
  // 非数组 items → 空数组
  await writeFile(join(dir, 'prompts.json'), JSON.stringify({ items: 'bogus' }), 'utf8')
  assert.deepEqual(await readPrompts(dir), [])
  // 条目清洗:非字符串/空 text 剔除,at 非数归 0
  await writeFile(join(dir, 'prompts.json'), JSON.stringify({
    items: [
      { text: '保留', at: 7 },
      { text: 42, at: 8 },
      { text: '', at: 9 },
      null,
      { text: '缺时间' },
    ],
  }), 'utf8')
  assert.deepEqual(await readPrompts(dir), [
    { text: '保留', at: 7 },
    { text: '缺时间', at: 0 },
  ])
  // 同一文本重复出现:保留先出现的一条(文本即身份,重复项会让列表 key 冲突)
  await writeFile(join(dir, 'prompts.json'), JSON.stringify({
    items: [{ text: '重复', at: 1 }, { text: '重复', at: 2 }, { text: '其它', at: 3 }],
  }), 'utf8')
  assert.deepEqual(await readPrompts(dir), [{ text: '重复', at: 1 }, { text: '其它', at: 3 }])
  // writePrompts 落盘后回读同值
  await writePrompts(dir, [{ text: '落盘', at: 3 }])
  assert.deepEqual(await readPrompts(dir), [{ text: '落盘', at: 3 }])
})

// ── 文件名末段定长(Windows 文件名上限)──

const { WORKSPACE_LEAF_MAX, readWorkspaceCache: readCache, workspaceTempFile: tempFile, commitTempFile } = await import('../src/history-cache.mjs')

function hash8(cwd) {
  return createHash('sha1').update(cwd).digest('hex').slice(0, 8)
}

test('长目录名:leaf 定长截断,hash 仍唯一,读写往返成功', async (t) => {
  const dir = await makeDir(t)
  // 300 字符末段:超过 Windows 单文件名上限(255),旧实现读写恒 ENOENT
  const longLeaf = 'a'.repeat(300)
  const cwd = 'C:\\' + longLeaf
  await writeWorkspaceCache(dir, cwd, { entries: [{ sid: 's1', text: '长目录输入' }], extracts: {} })
  const names = await readdir(dir)
  assert.deepEqual(names, [`${'a'.repeat(WORKSPACE_LEAF_MAX)}-${hash8(cwd)}.json`], '末段截断到定长,hash 取全路径')
  assert.ok(names[0].length <= WORKSPACE_LEAF_MAX + 1 + 8 + '.json'.length, '文件名长度有界')
  const back = await readCache(dir, cwd)
  assert.equal(back.entries[0].text, '长目录输入', '超长目录名工作区可读写')
})

test('长目录名:截断后末段相同的不同工作区各落一份文件,互不覆写', async (t) => {
  const dir = await makeDir(t)
  const prefix = 'C:\\' + 'b'.repeat(300)
  await writeWorkspaceCache(dir, prefix, { entries: [{ sid: 's1', text: '第一个' }], extracts: {} })
  await writeWorkspaceCache(dir, prefix + 'Z', { entries: [{ sid: 's1', text: '第二个' }], extracts: {} })
  const names = await readdir(dir)
  assert.equal(names.length, 2, '截断后 leaf 相同,唯一性由全路径 hash 保证')
  assert.equal((await readCache(dir, prefix)).entries[0].text, '第一个')
  assert.equal((await readCache(dir, prefix + 'Z')).entries[0].text, '第二个')
})

// ── 临时文件名与改名收敛(双实例共用同一缓存目录)──

test('临时文件名:同一目标反复生成互不相同,含实例标识且不被轮询当成缓存', async (t) => {
  const dir = await makeDir(t)
  const target = join(dir, 'x-1234abcd.json')
  const names = new Set()
  for (let i = 0; i < 50; i += 1) names.add(tempFile(target))
  assert.equal(names.size, 50, '每次生成唯一(固定 .tmp 名会让两实例互相抢走临时文件)')
  for (const name of names) {
    assert.ok(name.startsWith(target + '.'), '同目录前缀,rename 同卷')
    assert.ok(name.endsWith('.tmp'))
    assert.ok(name.includes(`.${process.pid}-`), '带进程标识')
    assert.equal(name.endsWith('.json'), false, '轮询按 .json 过滤,临时文件不得被当成缓存')
  }
  // 两代模块(热重载)各自计数,随机段保证跨代不同名
  const next = await import('../src/history-cache.mjs?instances=next')
  for (let i = 0; i < 50; i += 1) assert.equal(names.has(next.workspaceTempFile(target)), false)
  // 残留临时文件不参与 global 轮询
  await writeFile([...names][0], JSON.stringify({ cwd: 'C:\\x', entries: [] }), 'utf8')
  assert.deepEqual(await listWorkspaceCachesCached(dir), [])
})

test('改名收敛:临时文件已不在而目标已存在按成功处理,目标缺失仍报错', async (t) => {
  const dir = await makeDir(t)
  const target = join(dir, 'x-1234abcd.json')
  const tmp = tempFile(target)
  const body = JSON.stringify({ cwd: 'C:\\x', entries: [] })
  // 正常路径:临时文件在位 → 改名落位,临时文件消失
  await writeFile(tmp, body, 'utf8')
  await commitTempFile(tmp, target)
  assert.equal(await readFile(target, 'utf8'), body)
  await assert.rejects(readFile(tmp, 'utf8'), { code: 'ENOENT' })
  // 收敛:临时文件被对方实例/清理器移走,目标已由对方落位 → 不把 ENOENT 抛给更新调用方
  await commitTempFile(tmp, target)
  assert.equal(await readFile(target, 'utf8'), body, '目标内容不被破坏')
  // 目标也不在:无从收敛,原样抛错
  await assert.rejects(commitTempFile(tmp, join(dir, 'missing.json')), { code: 'ENOENT' })
})

test('两代并发写同一工作区缓存:确认的更新都在,目录无临时文件残留', async (t) => {
  const dir = await makeDir(t)
  const next = await import('../src/history-cache.mjs?instances=next')
  await Promise.all([
    updateWorkspaceCache(dir, 'C:\\x', () => ({ entries: [{ text: 'A', at: 1, sid: 's1' }], extracts: {} })),
    next.updateWorkspaceCache(dir, 'C:\\x', (cache) => ({
      entries: [...cache.entries, { text: 'B', at: 2, sid: 's1' }],
      extracts: {},
    })),
  ])
  const back = await readCache(dir, 'C:\\x')
  assert.deepEqual(back.entries.map((entry) => entry.text), ['A', 'B'], '两代共用提交队列,互不丢更新')
  const names = await readdir(dir)
  assert.deepEqual(names, [`x-${hash8('C:\\x')}.json`], '临时文件已全部改名,不留残留')
})

test('删除工作区缓存:更新回调返回 null 即整份移除,文件不存在按成功处理', async (t) => {
  const { updateWorkspaceCache: removeViaUpdate } = await import('../src/history-cache.mjs')
  const dir = await makeDir(t)
  assert.equal('removeWorkspaceCache' in await import('../src/history-cache.mjs'), false, '整份删除不单设导出,统一经更新回调返回 null')
  // 目录/文件都不在:不抛
  assert.equal(await removeViaUpdate(dir, 'C:\\x', () => null), null)
  await writeWorkspaceCache(dir, 'C:\\x', { entries: [{ sid: 's1', text: '待删' }], extracts: {} })
  assert.deepEqual(await readdir(dir), [`x-${hash8('C:\\x')}.json`])
  assert.equal(await removeViaUpdate(dir, 'C:\\x', () => null), null)
  assert.deepEqual(await readdir(dir), [], '缓存整份移除')
  assert.equal(await readCache(dir, 'C:\\x'), null)
})
