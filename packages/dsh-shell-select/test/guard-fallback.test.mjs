// guard 兜底态在宿主写事务下的 shell 服务连续性(0.4.1-alpha.1 真机缺陷):
// 模型设置写事务会给官方行发 patch-context;官方行即使仍处禁用态也会到达事件。
// 兜底态下不得把这类事件误判成主行复活而撤下代挂,否则 tool-pwsh 失去 shell
// 服务提供者,随后新建会话报 waiting for shell。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { installGuard } from '../src/guard.js'
import { MAIN_ROW_ID, OFFICIAL_ROW_IDS } from '../src/guard-state.mjs'
import { beginShellSelectApply, endShellSelectApplyInactive } from '../src/apply-state.mjs'

const OFFICIAL_MODULE = (name) => ({ __name: name, name, apply() {} })
const makeImport = async (packageName) => OFFICIAL_MODULE(packageName)

function row({ id, disabled = true, running = false }) {
  const entry = {
    options: { id },
    _disabled: disabled,
    updates: [],
    fiber: running ? { uid: 'f' } : undefined,
    get disabled() {
      return entry._disabled
    },
    async update(patch) {
      entry.updates.push(patch)
      entry._disabled = patch.disabled
    },
  }
  return entry
}

function stubCtx(rows) {
  const listeners = new Map()
  const log = []
  const mounts = []
  const provided = new Set()
  const effects = []
  const ctx = {
    logger: {
      warn: (msg) => log.push(['warn', msg]),
      error: (msg) => log.push(['error', msg]),
      info: () => {},
    },
    loader: {
      resolve(id) {
        const found = rows.find((candidate) => candidate.options.id === id)
        if (found) return found
        throw new Error('not found')
      },
    },
    get(name) {
      return name === 'shell' && provided.has('shell') ? { name: 'shell' } : undefined
    },
    on(event, handler) {
      listeners.set(event, handler)
    },
    plugin(module) {
      const mount = { moduleName: module.__name }
      mounts.push(mount)
      provided.add('shell')
      return Promise.resolve({
        dispose: async () => {
          const index = mounts.indexOf(mount)
          if (index >= 0) mounts.splice(index, 1)
          if (mounts.length === 0) provided.delete('shell')
        },
      })
    },
    effect(execute) {
      const dispose = execute()
      effects.push(dispose)
      return dispose
    },
  }
  return { ctx, listeners, log, mounts, provided, effects }
}

const silent = { importOfficial: makeImport, delay: async () => {}, sweepIntervalMs: 3600 * 1000 }

test('guard 兜底 + 模型设置写事务:官方行 patch 不撤代挂,shell 服务保持', async () => {
  // Given 死态代挂(主行停摆、官方两行禁用停稳),代挂已提供 shell 服务
  const rows = [
    row({ id: MAIN_ROW_ID, disabled: true }),
    row({ id: 'tool-pwsh', disabled: true }),
    row({ id: 'pwsh-sandbox', disabled: true }),
  ]
  const { ctx, listeners, log, mounts, provided } = stubCtx(rows)
  await installGuard(ctx, silent)
  assert.equal(mounts.length, 2)
  assert.equal(provided.has('shell'), true)
  const patchContext = listeners.get('loader/patch-context')

  // When 写事务给仍禁用的 tool-pwsh 发 patch-context(0.4.1 模型设置写事务形态)
  const toolResult = await patchContext(rows[1], () => 'passed')
  // Then 不得误走主行复活让位:代挂与 shell 服务保持
  assert.equal(toolResult, 'passed')
  assert.equal(mounts.length, 2, '禁用官方行的 patch 不得撤下代挂')
  assert.equal(provided.has('shell'), true, 'tool-pwsh 的 shell 服务不得丢失')
  assert.equal(log.some(([level, msg]) => level === 'warn' && msg.includes('卸代挂让位')), false)

  // When 写事务复活 pwsh-sandbox,guard 重新禁用
  rows[2]._disabled = false
  const sandboxResult = await patchContext(rows[2], () => 'passed')
  // Then 官方行回退到禁用,代挂仍提供 shell(新会话可创建)
  assert.equal(sandboxResult, 'passed')
  assert.equal(rows[2]._disabled, true, '复活行必须被重新禁用')
  assert.equal(mounts.length, 2, '重禁后代挂必须保持')
  assert.equal(provided.has('shell'), true, '重禁后 shell 服务必须保持')
})

test('guard 兜底失效后:官方行禁用但残留 running、shell 缺失,轮询重建代挂', async () => {
  // Given 主行停摆、官方两行禁用,但 pwsh-sandbox 残留 running 使死态判据不成立,
  // 且 guard 代挂已不在(shell 服务缺失,新会话会报 waiting for shell)
  const rows = [
    row({ id: MAIN_ROW_ID, disabled: true }),
    row({ id: 'tool-pwsh', disabled: true }),
    row({ id: 'pwsh-sandbox', disabled: true, running: true }),
  ]
  const { ctx, mounts, provided, effects } = stubCtx(rows)
  // 真机形态:await-exit 超时后 apply 落 inactive,主行停摆进入 guard 兜底
  const generation = beginShellSelectApply()
  endShellSelectApplyInactive(generation)
  try {
    await installGuard(ctx, { ...silent, sweepIntervalMs: 20 })
    // When 轮询扫描到兜底事实(官方行全禁用 + shell 缺失)
    const deadline = Date.now() + 1000
    while (Date.now() < deadline && (mounts.length < 2 || !provided.has('shell'))) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    // Then 重建代挂,shell 服务恢复
    assert.equal(mounts.length, 2, '兜底缺服务时必须重建代挂')
    assert.deepEqual(mounts.map((mount) => mount.moduleName), [
      '@deepseek-ai/dsh-tool-pwsh',
      '@deepseek-ai/dsh-pwsh-sandbox',
    ])
    assert.equal(provided.has('shell'), true, 'shell 服务必须重建')
  } finally {
    for (const dispose of effects.splice(0)) dispose?.()
    beginShellSelectApply()
  }
})
