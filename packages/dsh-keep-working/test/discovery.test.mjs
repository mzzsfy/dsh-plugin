import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { listFreshByDirectory, listFreshSessions } from '../src/discovery.mjs'

const NOW = 10_000_000
const config = { freshMs: 60_000 }

async function makeArtifact(home, workspace, id, { size = 1, mtimeMs = NOW } = {}) {
  const directory = join(home, 'sessions', workspace, id)
  await mkdir(directory, { recursive: true })
  const path = join(directory, 'session.v1.jsonl')
  await writeFile(path, 'x'.repeat(size))
  const time = new Date(mtimeMs)
  await utimes(path, time, time)
  return path
}

test('Given a real sessions tree, When directory discovery runs, Then it asynchronously returns fresh artifact size', async () => {
  const home = await mkdtemp(join(tmpdir(), 'keep-working-discovery-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const path = await makeArtifact(home, 'project', 'root', { size: 7 })
    const found = await listFreshByDirectory(config, NOW, { stat() {} })
    assert.equal(found.partial, false)
    assert.deepEqual(found.items.map(({ id, path: actualPath, sizeBytes }) => ({ id, path: actualPath, sizeBytes })), [
      { id: 'root', path, sizeBytes: 7 },
    ])
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('Given missing event counts and different artifact sizes, When candidate headers are queried, Then smaller storage is selected first', async () => {
  const calls = []
  const result = await listFreshSessions(
    {
      get(name) {
        if (name !== 'sessionPersistence') return undefined
        return {
          async stat(id) {
            calls.push(id)
            return { header: { id, agentPreset: 'default' } }
          },
        }
      },
    },
    config,
    NOW,
    async () => ({
      partial: false,
      items: [
        { id: 'large', path: 'large.jsonl', mtimeMs: NOW, sizeBytes: 100 },
        { id: 'small', path: 'small.jsonl', mtimeMs: NOW - 1, sizeBytes: 1 },
      ],
    }),
  )
  assert.deepEqual(result.items.map(({ id }) => id), ['small', 'large'])
  assert.deepEqual(calls.sort(), ['large', 'small'])
})

test('Given many candidates, When headers are queried, Then stat work stays bounded', async () => {
  let active = 0
  let maximum = 0
  const result = await listFreshSessions(
    {
      get(name) {
        if (name !== 'sessionPersistence') return undefined
        return {
          async stat(id) {
            active += 1
            maximum = Math.max(maximum, active)
            await new Promise((resolve) => setTimeout(resolve, 1))
            active -= 1
            return { header: { id }, sizeBytes: Number(id.slice(1)) }
          },
        }
      },
    },
    config,
    NOW,
    () => ({
      partial: false,
      items: Array.from({ length: 32 }, (_, index) => ({ id: `s${index}`, path: `${index}.jsonl`, mtimeMs: NOW })),
    }),
  )
  assert.equal(result.items.length, 32)
  assert.ok(maximum <= 8, `最大并发 stat 为 ${maximum}`)
})

test('Given a directory name without its session prefix, When the first stat misses, Then the prefixed id is retried', async () => {
  const calls = []
  const result = await listFreshSessions(
    {
      get(name) {
        if (name !== 'sessionPersistence') return undefined
        return {
          async stat(id) {
            calls.push(id)
            if (id === 'plain') {
              const error = new Error('not found')
              error.code = 'ENOENT'
              throw error
            }
            return { header: { id: 'session-plain' } }
          },
        }
      },
    },
    config,
    NOW,
    () => ({ partial: false, items: [{ id: 'plain', path: 'plain.jsonl', mtimeMs: NOW, sizeBytes: 1 }] }),
  )
  assert.deepEqual(calls, ['plain', 'session-plain'])
  assert.equal(result.items[0].id, 'session-plain')
})

test('Given cache states identify a human queue and an interrupted turn, When candidates are sorted, Then queue, interrupted, and other groups are ordered first', async () => {
  const headers = { queued: { id: 'queued' }, interrupted: { id: 'interrupted' }, other: { id: 'other' } }
  const states = {
    queued: { inbox: { queues: { 'next-turn': [{ source: { kind: 'user' } }], 'next-step': [] } }, sessionAutoResumeTurn: { latestTurn: 'closed' } },
    interrupted: { inbox: { queues: { 'next-turn': [], 'next-step': [] } }, sessionAutoResumeTurn: { latestTurn: 'interrupted' } },
    other: { inbox: { queues: { 'next-turn': [], 'next-step': [] } }, sessionAutoResumeTurn: { latestTurn: 'closed' } },
  }
  const result = await listFreshSessions(
    {
      get(name) {
        if (name === 'sessionPersistence') return { async stat(id) { return { header: headers[id] } } }
        if (name === 'sessionData') return { getStatesFromCache(header) { return { states: states[header.id] } } }
        return undefined
      },
    },
    config,
    NOW,
    () => ({ partial: false, items: [
      { id: 'other', path: 'other', mtimeMs: NOW, sizeBytes: 1 },
      { id: 'interrupted', path: 'interrupted', mtimeMs: NOW, sizeBytes: 2 },
      { id: 'queued', path: 'queued', mtimeMs: NOW, sizeBytes: 3 },
    ] }),
  )
  assert.deepEqual(result.items.map(({ id }) => id), ['queued', 'interrupted', 'other'])
})

test('Given a workspace header cache hit, When directory candidates are resolved, Then persistence stat is not called', async () => {
  let stats = 0
  const result = await listFreshSessions(
    {
      get(name) {
        if (name === 'sessionPersistence') return { async stat() { stats += 1; throw new Error('cache hit must avoid stat') } }
        if (name === 'workspaceRegistry') return {
          list() { return [{ getSessionHeaders() { return [{ id: 'cached', agentPreset: 'default' }] } }] },
        }
        return undefined
      },
    },
    config,
    NOW,
    () => ({ partial: false, items: [{ id: 'cached', path: 'cached', mtimeMs: NOW, sizeBytes: 1 }] }),
  )
  assert.equal(stats, 0)
  assert.equal(result.items[0].id, 'cached')
})

test('Given a cached open boundary without the optional resume plugin, When priority is computed, Then the candidate is ranked as active', async () => {
  const result = await listFreshSessions(
    {
      get(name) {
        if (name === 'sessionPersistence') return { async stat(id) { return { header: { id } } } }
        if (name === 'sessionData') return { getStatesFromCache(header) {
          return { states: header.id === 'active' ? { turnBoundary: { openTurnStartSeq: 0 } } : {} }
        } }
        return undefined
      },
    },
    config,
    NOW,
    () => ({ partial: false, items: [
      { id: 'active', path: 'active', mtimeMs: NOW, sizeBytes: 5 },
      { id: 'other', path: 'other', mtimeMs: NOW, sizeBytes: 1 },
    ] }),
  )
  assert.deepEqual(result.items.map(({ id }) => id), ['active', 'other'])
})

test('Given cache is absent or throws, When candidates are sorted, Then normal size ordering remains available', async () => {
  const result = await listFreshSessions(
    { get(name) {
      if (name === 'sessionPersistence') return { async stat(id) { return { header: { id } } } }
      if (name === 'sessionData') return { getStatesFromCache() { throw new Error('cache unavailable') } }
      return undefined
    } },
    config,
    NOW,
    () => ({ partial: false, items: [
      { id: 'large', path: 'large', mtimeMs: NOW, sizeBytes: 9 },
      { id: 'small', path: 'small', mtimeMs: NOW, sizeBytes: 1 },
    ] }),
  )
  assert.deepEqual(result.items.map(({ id }) => id), ['small', 'large'])
})

test('Given an abort signal, When discovery is cancelled, Then no candidate snapshot is returned', async () => {
  const controller = new AbortController()
  controller.abort()
  const result = await listFreshSessions(
    { get() { return { async stat() { throw new Error('must not be called') } } } },
    config,
    NOW,
    () => ({ partial: false, items: [{ id: 's1', path: 's1.jsonl', mtimeMs: NOW }] }),
    controller.signal,
  )
  assert.equal(result, undefined)
})

test('Given an abort during an in-flight stat, When the worker settles, Then no snapshot is returned and no further stat starts', async () => {
  const controller = new AbortController()
  let stats = 0
  const result = await listFreshSessions(
    {
      get(name) {
        if (name !== 'sessionPersistence') return undefined
        return {
          async stat(id) {
            stats += 1
            if (id === 's1') {
              // 首个 worker 在途时中止:其余 worker 醒来后不得再发起 stat
              controller.abort()
              await new Promise((resolve) => setTimeout(resolve, 1))
            }
            return { header: { id } }
          },
        }
      },
    },
    config,
    NOW,
    () => ({
      partial: false,
      items: [
        { id: 's1', path: 's1.jsonl', mtimeMs: NOW },
        { id: 's2', path: 's2.jsonl', mtimeMs: NOW },
      ],
    }),
    controller.signal,
  )
  assert.equal(result, undefined, '在途中止不得交回部分快照')
  assert.equal(stats, 1, '中止后其余 worker 不得再发起 stat')
})

test('Given a transient EBUSY on the first stat, When retried with backoff, Then the candidate resolves', async () => {
  let attempts = 0
  const result = await listFreshSessions(
    {
      get(name) {
        if (name !== 'sessionPersistence') return undefined
        return {
          async stat() {
            attempts += 1
            if (attempts === 1) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' })
            return { header: { id: 'busy', agentPreset: 'default' } }
          },
        }
      },
    },
    config,
    NOW,
    () => ({ partial: false, items: [{ id: 'busy', path: 'busy.jsonl', mtimeMs: NOW, sizeBytes: 1 }] }),
  )
  assert.equal(attempts, 2, '瞬时 EBUSY 必须重试而不是记为读失败')
  assert.deepEqual(result.items.map(({ id }) => id), ['busy'])
  assert.equal(result.source, 'directory', '重试成功不算快照不完整')
})

test('Given a persistent EBUSY, When retries are exhausted, Then the snapshot is partial instead of silently dropping the candidate', async () => {
  let attempts = 0
  const result = await listFreshSessions(
    {
      get(name) {
        if (name !== 'sessionPersistence') return undefined
        return {
          async stat() {
            attempts += 1
            throw Object.assign(new Error('resource busy'), { code: 'EBUSY' })
          },
        }
      },
    },
    config,
    NOW,
    () => ({ partial: false, items: [{ id: 'busy', path: 'busy.jsonl', mtimeMs: NOW, sizeBytes: 1 }] }),
  )
  assert.equal(attempts, 3, '首次加两次退避重试后放弃')
  assert.deepEqual(result.items, [])
  assert.equal(result.source, 'partial')
})

test('Given many workspaces, When directory discovery lists them concurrently, Then every candidate is kept and the snapshot stays complete', async () => {
  const home = await mkdtemp(join(tmpdir(), 'keep-working-discovery-workspaces-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const count = 24
    await Promise.all(Array.from({ length: count }, (_, index) => makeArtifact(home, `project-${index}`, `s${index}`)))
    const found = await listFreshByDirectory(config, NOW, { stat() {} })
    assert.equal(found.partial, false, '并发枚举全部工作区后快照仍完整')
    assert.deepEqual(
      found.items.map(({ id }) => id).sort(),
      Array.from({ length: count }, (_, index) => `s${index}`).sort(),
    )
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('已领取但尚未开步的真人输入排在普通中断前，插件领取不提权', async () => {
  const messages = (kind) => [{ id: 'm', role: 'user', source: { kind }, content: [] }]
  const claims = {
    plugin: { interrupted: messages('keep-working:resume'), pending: [] },
    open: { interrupted: [], pending: [] },
    pending: { interrupted: [], pending: messages('user') },
    interrupted: { interrupted: messages('user'), pending: [] },
  }
  const ctx = {
    get(name) {
      if (name === 'sessionPersistence') return { stat: async (id) => ({ header: { id } }) }
      if (name === 'sessionData') return { getStatesFromCache: ({ id }) => ({ states: {
        inbox: { queues: { 'next-turn': [], 'next-step': [] }, claim: claims[id] },
        sessionAutoResumeTurn: { latestTurn: id === 'open' ? 'open' : 'interrupted' },
      } }) }
    },
  }
  const items = Object.keys(claims).map((id, i) => ({ id, mtimeMs: NOW, sizeBytes: i + 1 }))
  const found = await listFreshSessions(ctx, config, NOW, () => ({ items }))
  assert.deepEqual(found.items.map((item) => item.id), ['pending', 'interrupted', 'plugin', 'open'])
})

test('没有持久层服务且工作区索引为空或缺项时，交回会话查询回退而不截断候选', async () => {
  for (const headers of [[], [{ id: 'hit' }]]) {
    const ctx = { get: (name) => name === 'workspaceRegistry'
      ? { list: () => [{ getSessionHeaders: () => headers }] } : undefined }
    const items = [{ id: 'hit', mtimeMs: NOW }, { id: 'miss', mtimeMs: NOW }]
    assert.equal(await listFreshSessions(ctx, config, NOW, () => ({ items })), undefined)
  }
})

async function persistenceHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'keep-working-persistence-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return home
}

test('持久层列出后产物换代，按原会话重试获取新路径，仍按修改时间筛选', async t => {
  const home = await persistenceHome(t)
  const paths = {
    fresh: await makeArtifact(home, 'project', 'fresh', { mtimeMs: NOW - config.freshMs }),
    stale: await makeArtifact(home, 'project', 'stale', { mtimeMs: NOW - config.freshMs - 1_000 }),
  }
  let attempts = 0
  const persistence = {
    list: async () => [
      { header: { id: 'fresh', agentPreset: 'default' }, location: { path: join(home, 'gone.jsonl') }, sizeBytes: 9 },
      { header: { id: 'stale' } },
    ],
    async stat(id) {
      if (id === 'fresh' && ++attempts === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      return { header: { id, agentPreset: 'default' }, location: { path: paths[id] } }
    },
  }
  const ctx = { get: name => name === 'sessionPersistence' ? persistence : undefined }
  const found = await listFreshSessions(ctx, config, NOW, () => undefined)
  assert.deepEqual(found.items.map(({ id, presetId, mtimeMs, sizeBytes }) => [id, presetId, mtimeMs, sizeBytes]), [
    ['fresh', 'default', NOW - config.freshMs, 1],
  ])
  assert.equal(attempts, 2)
  assert.equal(found.source, 'persistence')
})

test('持久层缺路径或产物不可读且没有尾态查询时，有无可用候选均标记不完整', async t => {
  const home = await persistenceHome(t)
  const path = await makeArtifact(home, 'project', 'ok')
  for (const snapshots of [[], [{ header: { id: 'ok' }, location: { path } }]]) {
    for (const location of [undefined, { path: join(home, 'missing.jsonl') }, { path: home }]) {
      const persistence = { list: async () => [...snapshots, { header: { id: 'unknown' }, location }] }
      const ctx = { get: name => name === 'sessionPersistence' ? persistence : undefined }
      const found = await listFreshSessions(ctx, config, NOW, () => undefined)
      assert.equal(found.source, 'partial')
      assert.deepEqual(found.items.map(item => item.id), snapshots.length ? ['ok'] : [])
    }
  }
})

test('持久层路径复查不能借用另一会话的时间或把子会话当作主会话', async t => {
  const path = await makeArtifact(await persistenceHome(t), 'project', 'other')
  const persistence = {
    list: async () => ['wrong', 'child'].map(id => ({ header: { id } })),
    stat: async id => ({ header: id === 'wrong' ? { id: 'other' } : { id, origin: 'subagent' }, location: { path } }),
  }
  const ctx = { get: name => name === 'sessionPersistence' ? persistence : undefined }
  const found = await listFreshSessions(ctx, config, NOW, () => undefined)
  assert.equal(found.source, 'partial')
  assert.deepEqual(found.items, [])
})

test('会话产物复查时才在原路径落盘，按实际修改时间保留候选', async t => {
  const home = await persistenceHome(t)
  const snapshot = { header: { id: 'pending' }, location: { path: join(home, 'session.jsonl') } }
  const persistence = {
    list: async () => [snapshot],
    async stat() {
      await writeFile(snapshot.location.path, 'x')
      await utimes(snapshot.location.path, new Date(NOW), new Date(NOW))
      return snapshot
    },
  }
  const ctx = { get: name => name === 'sessionPersistence' ? persistence : undefined }
  const found = await listFreshSessions(ctx, config, NOW, () => undefined)
  assert.deepEqual(found.items.map(item => item.id), ['pending'])
  assert.equal(found.source, 'persistence')
})
