import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WS_A, WS_B, SESSION_A, SESSION_B, config, loadPlugin, scanOf, sessionsState, workspacesState } from './helpers/panel-harness.mjs'

const workspaceHeader = 'x-dsh-workspace-id'
const instance = (runId, state = 'running', workspace = WS_A.path) => ({
  runId, configId: 'app', configLabel: '服务', workspace, state, runSeq: 1, cleared: true,
})
const retired = { kind: 'end', runId: 'old', runSeq: 1, reason: 'cancelled' }
const current = instance('new')
const missing = workspace => ({ ok: false, code: 'config/corrupted', reason: 'tasks-file-missing', workspace, tasksPath: `${workspace}/.vscode/tasks.json` })

async function panel(t, { runs = [], noWorkspace = false, route } = {}) {
  const disk = { runs }
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A), workspaces: noWorkspace ? workspacesState() : workspacesState(WS_A, WS_B),
    routes: call => {
      const workspace = call.headers[workspaceHeader] === WS_B.workspaceId ? WS_B : WS_A
      const result = route?.(call, workspace, disk)
      if (result) return result
      if (call.path === '/scan') return scanOf(workspace.path, [config('app', 1000, { label: workspace.title })], [], [])
      if (call.path === '/runs' && call.method === 'GET') return { ok: true, runs: disk.runs }
      if (call.path.endsWith('/log')) return {
        ok: true, runSeq: 1, lines: [{ text: call.path.split('/')[2], line: 1, byteStart: 0, ended: true }], nextByte: 4, atStart: true, atEnd: true,
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  const q = selector => plugin.document.querySelector(selector)
  const click = selector => {
    const node = q(selector)
    assert.ok(node, `缺少 ${selector}`)
    return plugin.click(node)
  }
  await click('.rd-ball')
  const global = plugin.sources.find(source => !source.url.includes('runId='))
  return {
    plugin, disk, q, click,
    menu: () => plugin.contextMenu(q('.rd-row[data-config-id="app"]')),
    writes: () => plugin.calls.filter(call => call.method !== 'GET'),
    reconnect: async () => {
      await plugin.deliverRaw(global, 'error', {})
      await plugin.deliverRaw(global, 'open', {})
    },
  }
}

test('R-ID：加载 B 期间打开 A 的配置菜单，B 的同名配置不会继承启动动作', async t => {
  const { plugin, q, click, menu, writes } = await panel(t)
  await plugin.setSessions(sessionsState(SESSION_B))
  const release = plugin.hold('/scan')
  await click('[data-role="reload"]')
  await menu()
  release()
  await plugin.refresh()
  assert.match(q('.rd-row__label').textContent, /工作区 B/)
  if (q('[data-menu-item="run"]')) await click('[data-menu-item="run"]')
  assert.deepEqual(writes(), [])
  assert.equal(q('[data-role="row-menu"]'), null)
})

for (const [state, action, force] of [['running', 'stop', false], ['queued', 'stop', false], ['stopping', 'stop', true], ['stop-unconfirmed-live', 'stop', true], ['stop-unconfirmed-cleanup', 'retryCleanup', false]]) {
  test(`R-UI：${state} 的右键 ${action} 按行操作语义请求所选实例`, async t => {
    const { click, menu, writes } = await panel(t, { runs: [instance('old', state)] })
    await menu()
    await click(`[data-menu-item="${action}"]`)
    assert.deepEqual(writes().map(({ path, body }) => [path, JSON.parse(body)]), [['/runs/old/stop', { force }]])
  })
}

for (const first of [true, false]) {
  test(`R-UI：${first ? '首次读取' : '保留 A 的列表时读取 B'}发现任务缺失，确认和成功回读都绑定失败目标`, async t => {
    const owner = first ? WS_A : WS_B
    let repaired = false
    const { plugin, q, click, writes } = await panel(t, { route: ({ path }, workspace) => {
      if (path === '/scan' && workspace === owner && !repaired) return missing(owner.path)
      if (path === '/tasks/rebuild') repaired = true
    } })
    if (!first) {
      await plugin.setSessions(sessionsState(SESSION_B))
      await click('[data-role="reload"]')
    }
    await click('[data-action="rebuild-tasks"]')
    assert.ok(q('[role="alertdialog"]'))
    await plugin.setSessions(sessionsState(first ? SESSION_B : SESSION_A))
    await click('[data-role="confirm-ok"]')
    assert.deepEqual(writes().map(({ path, headers, body }) => [path, headers[workspaceHeader], JSON.parse(body)]), [['/tasks/rebuild', owner.workspaceId, { confirm: true }]])
    assert.equal(plugin.calls.filter(call => call.path === '/scan').at(-1).headers[workspaceHeader], owner.workspaceId)
    assert.equal(q('[data-role="read-failure"]'), null)
    assert.equal(q('.rd-workspace__title').textContent, owner.title)
  })
}

test('R-UI：无工作区重连重取全局记录，重放期间与之后的帧都驱动列表', async t => {
  const { plugin, q, disk, reconnect, click } = await panel(t, { noWorkspace: true, runs: [instance('old')] })
  const baseline = plugin.calls.length
  disk.runs = [current]
  const release = plugin.hold('/runs')
  await reconnect()
  await plugin.emitFrame({ kind: 'state', ...instance('next', 'running', WS_B.path) })
  release()
  await plugin.refresh()
  await click('[data-role="other-header"]')
  assert.ok(q('[data-run-id="new"]'))
  assert.equal(q('[data-run-id="old"]'), null)
  assert.ok(q('[data-run-id="next"]'))
  await plugin.emitFrame({ kind: 'end', runId: 'next', runSeq: 1, reason: 'cancelled' })
  assert.equal(q('[data-run-id="next"]'), null)
  const reads = plugin.calls.slice(baseline).filter(call => call.path === '/runs')
  assert.equal(reads.length, 1)
  assert.equal(reads.at(-1).headers[workspaceHeader], undefined)
})

test('R-UI：无工作区停止后回读期间换实例，旧快照不复活旧记录', async t => {
  const { plugin, click, q } = await panel(t, { noWorkspace: true, runs: [instance('old'), instance('other', 'running', WS_B.path)] })
  await click('[data-role="other-header"]')
  await click('[data-run-id="old"]')
  const release = plugin.hold('/runs')
  try {
    await click('[data-action="stop"]')
    await plugin.emitFrame(retired)
    await plugin.emitFrame({ kind: 'state', ...current })
    assert.equal(q('.rd-row--selected')?.dataset.runId, 'new')
  } finally {
    release()
    await plugin.refresh()
  }
  assert.equal(q('.rd-row--selected')?.dataset.runId, 'new')
  assert.equal(q('[data-run-id="old"]'), null)
  assert.equal(plugin.calls.some(call => call.path === '/scan'), false)
})

test('R-STOP：优雅停止在途时可从同一行升级强制停止，不能重复发同一档', async t => {
  const { plugin, click, writes, q, disk } = await panel(t, { runs: [instance('old')] })
  await click('[data-run-id="old"]')
  const release = plugin.hold('/runs/old/stop')
  try {
    await click('[data-action="stop"]')
    assert.ok(q('[data-action="stop"]').disabled)
    const stopping = instance('old', 'stopping')
    disk.runs = [stopping]
    await plugin.emitFrame({ kind: 'state', ...stopping })
    await click('[data-action="stop"]')
    assert.ok(q('[data-action="stop"]').disabled)
    assert.deepEqual(writes().map(call => [call.path, JSON.parse(call.body).force]), [['/runs/old/stop', false], ['/runs/old/stop', true]])
  } finally {
    release()
    await plugin.refresh()
  }
})

test('R-ID：断线期间同一配置已换实例，重连按工作区跟随新日志，不继承旧确认', async t => {
  const { disk, plugin, q, menu, reconnect, click, writes } = await panel(t, { runs: [instance('old', 'stopped')] })
  await menu()
  await click('[data-menu-item="clear"]')
  assert.ok(q('[data-role="confirm-ok"]'))
  disk.runs = [instance('other', 'running', WS_B.path), current]
  await reconnect()
  assert.equal(q('.rd-row--selected')?.dataset.runId, 'new')
  assert.equal(q('.rd-log-text')?.textContent, 'new')
  assert.equal(q('[data-role="confirm-ok"]'), null)
  assert.deepEqual(writes(), [])
  assert.equal(plugin.selectedSources().filter(source => source.readyState !== 2).length, 1)
})

test('R-ID：前一轮重连残留的旧帧不替换后一轮快照的新实例', async t => {
  const old = instance('old')
  const { plugin, q, disk, reconnect, click } = await panel(t, { runs: [old] })
  await click('[data-run-id="old"]')
  const pending = plugin.holdEach('/runs')
  try {
    await reconnect()
    await pending.waitFor(1)
    await plugin.emitFrame({ kind: 'state', ...old, state: 'stopping' })
    disk.runs = [current]
    await reconnect()
    await pending.waitFor(2)
    await plugin.emitFrame({ kind: 'state', ...instance('peer'), configId: 'peer' })
    pending.release(1)
    await plugin.refresh()
    assert.equal(q('.rd-row--selected')?.dataset.runId, 'new')
    assert.equal(q('.rd-log-text')?.textContent, 'new')
    assert.ok(q('[data-run-id="peer"]'), '本轮帧仍会合并')
  } finally {
    pending.release(0)
    pending.stop()
    await plugin.refresh()
  }
  assert.ok(!q('[data-run-id="old"]'))
  assert.equal(q('.rd-row--selected')?.dataset.runId, 'new')
})

test('R-ID：旧实例取消后关闭深搜，新实例不使用旧条件重新搜索', async t => {
  const { plugin, q, click } = await panel(t, { runs: [instance('old')] })
  await click('[data-run-id="old"]')
  await plugin.logMenuAction('searchLog')
  await plugin.typeInto(q('.rd-find__input'), 'old')
  await click('[data-find="deep"]')
  assert.ok(q('.rd-deep'))
  await plugin.emitFrame(retired)
  await plugin.emitFrame({ kind: 'state', ...current })
  assert.equal(Boolean(q('.rd-deep')), false)
  assert.equal(q('.rd-log-text')?.textContent, 'new')
  assert.deepEqual(plugin.calls.filter(call => call.path.endsWith('/search')).map(call => call.path), ['/runs/old/search'])
})

test('R-ID：未运行配置打开菜单后收到排队帧，不保留启动入口', async t => {
  const { plugin, q, menu, writes } = await panel(t)
  await menu()
  assert.ok(q('[data-menu-item="run"]:enabled'))
  await plugin.emitFrame({ kind: 'state', ...instance('new', 'queued') })
  assert.equal(Boolean(q('[data-role="row-menu"]')), false)
  assert.deepEqual(writes(), [])
})

test('R-ID：重跑成功时即使对账尚未返回，也只显示新实例的排队状态', async t => {
  const queued = instance('new', 'queued')
  const { plugin, q, menu, click } = await panel(t, { runs: [instance('old', 'stopped')], route: ({ path, method }, ws, disk) => {
    if (path === '/runs' && method === 'POST') {
      disk.runs = [queued]
      return { ok: true, ...queued }
    }
  } })
  await menu()
  const release = plugin.hold('/scan')
  try {
    await click('[data-menu-item="run"]')
    assert.equal(q('.rd-row--selected')?.dataset.runId, 'new')
    assert.equal(q('.rd-row--selected')?.dataset.state, 'queued')
    assert.equal(q('[data-run-id="old"]'), null)
  } finally {
    release()
    await plugin.refresh()
  }
})

test('R-ID：重启回执预告新编号，退出前仍展示旧实例，切换后只控制新实例', async t => {
  const stopping = { ...instance('old', 'stopping'), restartTransaction: 'stopping' }
  const { plugin, q, menu, click, disk, writes } = await panel(t, { runs: [instance('old')], route: ({ path }, ws, disk) => {
    if (path === '/runs/old/restart') {
      disk.runs = [stopping]
      return { ok: true, runId: 'new', previousRunId: 'old', configId: 'app', state: 'stopping' }
    }
  } })
  await menu()
  await click('[data-menu-item="restart"]')
  assert.equal(q('.rd-row--selected')?.dataset.runId, 'old')
  assert.equal(q('.rd-log-text')?.textContent, 'old')
  assert.equal(plugin.calls.some(call => call.path === '/runs/new/log'), false)
  await menu()
  assert.match(q('[data-menu-item="stop"]').textContent, /取消重启/)
  disk.runs = [current]
  await plugin.emitFrame(retired)
  await plugin.emitFrame({ kind: 'state', ...current })
  assert.equal(q('[data-role="row-menu"]'), null)
  assert.equal(q('.rd-row--selected')?.dataset.runId, 'new')
  assert.equal(q('.rd-log-text')?.textContent, 'new')
  await click('.rd-row [data-action="stop"]')
  assert.deepEqual(writes().map(call => call.path), ['/runs/old/restart', '/runs/new/stop'])
})

test('R-ID：已取消的队列请求迟到时，不得复活或遮住同配置的后一个实例', async t => {
  const accepted = Promise.withResolvers()
  const { plugin, q, menu, click, disk } = await panel(t, { route: ({ path, method }) => path === '/runs' && method === 'POST' ? accepted.promise : null })
  await menu()
  await click('[data-menu-item="run"]')
  const queued = instance('old', 'queued')
  await plugin.emitFrame({ kind: 'state', ...queued })
  await plugin.emitFrame(retired)
  disk.runs = [current]
  await plugin.emitFrame({ kind: 'state', ...current })
  const release = plugin.hold('/runs')
  accepted.resolve({ ok: true, ...queued })
  await plugin.refresh()
  try {
    assert.equal(q('.rd-row--selected')?.dataset.runId, 'new')
    assert.equal(q('.rd-log-text')?.textContent, 'new')
    assert.equal(plugin.calls.some(call => call.path === '/runs/old/log'), false)
  } finally {
    release()
    await plugin.refresh()
  }
})

const hooks = [{ kind: 'build', command: 'make', args: ['all'], cwd: 'src', timeoutMs: 5000 }]
const configs = [{ configId: 'app', label: '应用', command: 'node', order: 1000, hooks }]
const base = { ledger: { configs, revision: 1 }, tasks: [] }

test('R-EDIT：原配置已删，另存为携带来源和完整草稿，不写旧身份或旧步骤字段', async t => {
  let deleted = false
  let copy
  const { plugin, q, click, writes } = await panel(t, { route: ({ path, body }) => {
    if (path === '/editor') return { ok: true, configs: copy ? [copy] : configs, base, revision: 1, writable: true }
    if (path === '/scan' && copy) return scanOf(WS_A.path, [copy], [], [])
    if (path === '/editor/save') {
      if (deleted) {
        copy = { ...JSON.parse(body).configuration, configId: 'copy' }
        return { ok: true, configId: 'copy', revision: 3 }
      }
      deleted = true
      return { ok: false, code: 'config/not-found' }
    }
  } })
  await click('[data-role="open-configs"]')
  await plugin.typeInto(q('[data-field="label"]'), '草稿')
  await plugin.typeInto(q('[data-field="order"]'), '605')
  await click('.rd-editor-save')
  await click('[data-action="save-as"]')
  assert.deepEqual(writes().map(call => call.path), ['/editor/save', '/editor/save'])
  const [update, saved] = writes().map(call => JSON.parse(call.body))
  assert.equal(update.missingConfigId, undefined)
  assert.equal(saved.mode, 'save-as')
  assert.equal(saved.missingConfigId, 'app')
  assert.equal(saved.configuration.configId, undefined)
  assert.equal(saved.orders, undefined)
  assert.equal(saved.configuration.order, 605)
  assert.equal(saved.configuration.label, '草稿')
  assert.deepEqual(saved.configuration.hooks, hooks)
  assert.equal(saved.configuration.build, undefined)
  assert.equal(saved.configuration.beforeRun, undefined)
  assert.deepEqual(saved.base, base)
  assert.equal(q('.rd-row--selected')?.dataset.configId, 'copy')
  await click('[data-role="open-configs"]')
  assert.equal(q('[data-field="order"]').value, '605')
})

test('R-EDIT：新建期间外部修改，覆盖复核后仍提交新建而不是更新无编号的草稿', async t => {
  const { plugin, q, click, writes } = await panel(t, { route: ({ path }) => {
    if (path === '/editor') return { ok: true, configs, base, revision: 1, writable: true }
    if (path === '/editor/save') return { ok: false, code: 'config/externally-modified' }
    if (path === '/editor/recheck') return { ok: true, changed: true, ...base }
  } })
  await click('[data-role="open-configs"]')
  await click('[data-editor-action="new"]')
  await plugin.typeInto(q('[data-field="label"]'), '新增')
  await plugin.typeInto(q('[data-field="command"]'), 'node')
  await click('.rd-editor-save')
  await click('[data-action="overwrite"]')
  const saves = writes().filter(call => call.path === '/editor/save').map(call => JSON.parse(call.body))
  assert.deepEqual(saves.map(save => [save.mode, save.overwrite]), [['create', false], ['create', true]])
  assert.deepEqual(saves[0].configuration, saves[1].configuration)
})

test('R-EDIT：复核快照不等于同意覆盖，再点普通保存不能写掉外部修改', async t => {
  const external = { ledger: { configs: [{ ...configs[0], command: 'external' }] }, tasks: [] }
  let written = false
  const { plugin, q, click } = await panel(t, { route: ({ path, body }) => {
    if (path === '/editor') return { ok: true, configs, base, revision: 1, writable: true }
    if (path === '/editor/recheck') return { ok: true, changed: true, ...external, revision: 2 }
    if (path === '/editor/save') {
      const save = JSON.parse(body)
      if (save.base.ledger.configs[0].command !== 'external') return { ok: false, code: 'config/externally-modified' }
      written = true
      return { ok: true, configId: 'app', revision: 3 }
    }
  } })
  await click('[data-role="open-configs"]')
  await plugin.typeInto(q('[data-field="label"]'), '草稿')
  await click('.rd-editor-save')
  assert.ok(q('[data-action="overwrite"]'))
  await click('.rd-editor-save')
  assert.equal(written, false)
  assert.equal(q('[data-field="label"]').value, '草稿')
})

test('R-EDIT：冲突横幅已经复核 B，点击覆盖前变成 C，不能直接用 C 作覆盖基准', async t => {
  const revision = label => ({ ledger: { configs: [{ ...configs[0], label }] }, tasks: [{ label, command: 'echo' }] })
  const reviewed = revision('B')
  let disk = reviewed
  const { plugin, q, click, writes } = await panel(t, { route: ({ path, body }) => {
    if (path === '/editor') return { ok: true, configs, base, revision: 1, writable: true }
    if (path === '/editor/recheck') return { ok: true, changed: true, ...disk, diff: { files: ['tasks.json'], configs: ['app'] } }
    if (path === '/editor/save') {
      const save = JSON.parse(body)
      if (save.base.ledger.configs[0].label !== disk.ledger.configs[0].label) return {
        ok: false, code: 'config/externally-modified', diff: { files: [save.overwrite ? 'dsh-tasks.json' : 'tasks.json'] },
      }
      disk = revision(save.configuration.label)
      return { ok: true, configId: 'app', revision: 4 }
    }
  } })
  await click('[data-role="open-configs"]')
  await plugin.typeInto(q('[data-field="label"]'), '草稿')
  await click('.rd-editor-save')
  assert.ok(q('[data-action="overwrite"]'))
  assert.match(q('.rd-editor__banner').textContent, /tasks\.json/)
  assert.deepEqual(writes().map(call => call.path), ['/editor/save', '/editor/recheck'])
  disk = revision('C')
  await click('[data-action="overwrite"]')
  assert.deepEqual(writes().map(call => call.path), ['/editor/save', '/editor/recheck', '/editor/save'])
  const saves = writes().filter(call => call.path === '/editor/save').map(call => JSON.parse(call.body))
  assert.deepEqual(saves[1].base, reviewed)
  assert.deepEqual(disk, revision('C'))
  assert.equal(q('[data-field="label"]').value, '草稿')
  assert.ok(q('[data-action="reload"]'))
  assert.ok(!q('[data-action="overwrite"]'), '连续冲突不可无限覆盖')
  assert.match(q('.rd-editor__banner').textContent, /dsh-tasks\.json/, '二次冲突显示最新修改来源')
})

for (const complete of [false, true]) {
  test(`R-EDIT：覆盖复核${complete ? '成功，只提交复核返回的快照，二次冲突仍保留草稿' : '未返回完整快照，禁止写盘'}`, async t => {
    const fresh = { ledger: { configs, revision: 2 }, tasks: [{ label: '外部任务', command: 'echo' }] }
    const { plugin, q, click, writes } = await panel(t, { route: ({ path }) => {
      if (path === '/editor') return { ok: true, configs, base, revision: 1, writable: true }
      if (path === '/editor/save') return { ok: false, code: 'config/conflict' }
      if (path === '/editor/recheck') return { ok: true, changed: true, ...(complete ? fresh : { ledger: fresh.ledger }) }
    } })
    await click('[data-role="open-configs"]')
    await plugin.typeInto(q('[data-field="label"]'), '草稿')
    await click('.rd-editor-save')
    if (complete) await click('[data-action="overwrite"]')
    else assert.ok(!q('[data-action="overwrite"]'))
    const saves = writes().filter(call => call.path === '/editor/save').map(call => JSON.parse(call.body))
    assert.equal(saves.length, complete ? 2 : 1)
    if (complete) {
      assert.equal(saves[1].overwrite, true)
      assert.deepEqual(saves[1].base, fresh)
    }
    assert.equal(q('[data-field="label"]').value, '草稿')
    assert.ok(q('.rd-editor__banner'))
  })
}
