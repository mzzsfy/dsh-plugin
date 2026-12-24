// 工作区扫描与批量导入:真实临时工作区,不碰宿主。
// 扫描结果的具体命名由 project-scan 决定,这里按它返回的建议对象断言落盘结果。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createConfigEditor, SCAN_IMPORT_MAX_KEYS } from '../src/lib/config-editor.mjs'
import { digestOfConfig, semanticKeyOf, semanticKeyOfConfig, semanticKeyOfTask } from '../src/lib/config-task.mjs'
import { withRouteGate } from '../src/route-gate.mjs'
import { API_PREFIX, createRouter, ROUTES } from '../src/routes.mjs'

const packageJsonOf = (scripts) =>
  `${JSON.stringify({ name: 'scan-fixture', version: '1.0.0', private: true, scripts }, null, 2)}\n`

const withWorkspace = async (fn, { scripts, settings, onWorkspace } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-scan-import-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  if (scripts !== undefined) await writeFile(join(workspace, 'package.json'), packageJsonOf(scripts), 'utf8')
  onWorkspace?.(workspace)
  const orphans = new Set()
  const editor = createConfigEditor({
    workspace,
    settings: settings ?? (async () => ({
      ok: true,
      settings: { targets: [{ targetId: 't-local', type: 'local', name: '本机' }], sdks: [] },
    })),
    orphanIds: () => orphans,
  })
  try {
    return await fn({ editor, workspace })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const tasksOf = async (workspace) => JSON.parse(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'))
const supplementOf = async (workspace) => JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
const isRootCwd = (suggestion) => suggestion?.options?.cwd === null || suggestion?.options?.cwd === '${workspaceFolder}'

const scripts = { dev: 'node server.js', build: 'node build.js' }

test('语义身份:根 cwd 占位与 cwd:null 同值,digest 输入域不变', () => {
  const rootTask = {
    taskLabel: 'x',
    command: 'npm',
    args: ['run', 'dev'],
    options: { cwd: '${workspaceFolder}', env: {} },
  }
  const nullTask = { ...rootTask, options: { cwd: null, env: {} } }
  assert.equal(semanticKeyOfConfig({ label: 'x', task: rootTask }), semanticKeyOfConfig({ label: 'x', task: nullTask }))
  const fileTask = { label: 'x', command: 'npm', args: ['run', 'dev'], options: { cwd: '${workspaceFolder}', env: {} } }
  assert.equal(semanticKeyOfTask(fileTask), semanticKeyOfConfig({ label: 'x', task: rootTask }))
  assert.equal(
    semanticKeyOf({ command: 'npm', args: ['run', 'dev'], cwd: '${workspaceFolder}', env: {} }),
    semanticKeyOf({ command: 'npm', args: ['run', 'dev'], cwd: null, env: {} }),
  )
  assert.notEqual(
    digestOfConfig({ label: 'x', task: rootTask }),
    digestOfConfig({ label: 'x', task: nullTask }),
    'digest 输入域不改:根占位与 null 仍按原值计',
  )
})

test('扫描:空工作区返回 ok 与空建议', async () => {
  await withWorkspace(async ({ editor }) => {
    const result = await editor.scanProjects()
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.deepEqual(result.suggestions, [])
  })
})

test('扫描:建议带存在与默认选中标注', async () => {
  await withWorkspace(
    async ({ editor }) => {
      const result = await editor.scanProjects()
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.ok(result.suggestions.length >= 2, '两个脚本应给出至少两条建议')
      for (const suggestion of result.suggestions) {
        assert.equal(typeof suggestion.key, 'string')
        assert.equal(suggestion.existing, false)
        assert.equal(suggestion.selected, true)
      }
    },
    { scripts },
  )
})

test('扫描:同语义配置存在时标注为已存在且不默认选中', async () => {
  await withWorkspace(
    async ({ editor }) => {
      const scanned = await editor.scanProjects()
      const target = scanned.suggestions[0]
      const saved = await editor.saveConfiguration({
        mode: 'create',
        configuration: { label: '已有同语义', command: target.command, args: target.args, options: target.options },
      })
      assert.equal(saved.ok, true, JSON.stringify(saved))
      const rescanned = await editor.scanProjects()
      assert.equal(rescanned.ok, true, JSON.stringify(rescanned))
      const found = rescanned.suggestions.find((suggestion) => suggestion.key === target.key)
      assert.equal(found.existing, true)
      assert.equal(found.selected, false)
      assert.equal(found.existingConfigId, saved.config.configId)
      assert.equal(found.existingLabel, '已有同语义')
    },
    { scripts },
  )
})

test('扫描:账本损坏时与打开编辑器返回同一套错误态', async () => {
  await withWorkspace(async ({ editor, workspace }) => {
    await writeFile(join(workspace, '.vscode', 'tasks.json'), '{ invalid', 'utf8')
    const scanned = await editor.scanProjects()
    const opened = await editor.openEditor()
    assert.equal(scanned.ok, false)
    assert.equal(scanned.code, 'config/corrupted')
    assert.equal(scanned.code, opened.code)
    assert.equal(scanned.reason, opened.reason)
  })
})

test('扫描与导入:已有根配置 cwd:null 时根建议标注为已存在,导入后不报 command-changed', async () => {
  await withWorkspace(
    async ({ editor }) => {
      const scanned = await editor.scanProjects()
      const target = scanned.suggestions.find((suggestion) => isRootCwd(suggestion))
      assert.ok(target, '根 package.json 应给出根建议')
      const existing = await editor.saveConfiguration({
        mode: 'create',
        configuration: {
          label: '已有根配置',
          command: target.command,
          args: target.args,
          options: { cwd: null, env: target.options?.env ?? {} },
        },
      })
      assert.equal(existing.ok, true, JSON.stringify(existing))

      const rescanned = await editor.scanProjects()
      const found = rescanned.suggestions.find((suggestion) => suggestion.key === target.key)
      assert.equal(found.existing, true)
      assert.equal(found.selected, false)

      const imported = await editor.importScan({ keys: [target.key] })
      assert.equal(imported.ok, true, JSON.stringify(imported))
      assert.equal(imported.added, 0)
      assert.equal(imported.skipped, 1)

      const opened = await editor.openEditor()
      assert.equal(opened.ok, true, JSON.stringify(opened))
      assert.equal(opened.notes.some((note) => note.type === 'command-changed'), false, JSON.stringify(opened.notes))
    },
    { scripts },
  )
})

test('导入:根建议写入后打开编辑器不报 command-changed', async () => {
  await withWorkspace(
    async ({ editor }) => {
      const scanned = await editor.scanProjects()
      const target = scanned.suggestions.find((suggestion) => isRootCwd(suggestion))
      assert.ok(target)
      const imported = await editor.importScan({ keys: [target.key] })
      assert.equal(imported.ok, true, JSON.stringify(imported))
      assert.equal(imported.added, 1)
      const opened = await editor.openEditor()
      assert.equal(opened.ok, true, JSON.stringify(opened))
      assert.equal(opened.notes.some((note) => note.type === 'command-changed'), false, JSON.stringify(opened.notes))
    },
    { scripts },
  )
})

test('导入:批量新增多条配置并同步写入两个文件', async () => {
  await withWorkspace(
    async ({ editor, workspace }) => {
      const scanned = await editor.scanProjects()
      assert.equal(scanned.ok, true)
      const keys = scanned.suggestions.map((suggestion) => suggestion.key)
      const imported = await editor.importScan({ keys })
      assert.equal(imported.ok, true, JSON.stringify(imported))
      assert.equal(imported.added, keys.length)
      assert.equal(imported.skipped, 0)
      assert.equal(imported.configIds.length, keys.length)
      assert.equal(typeof imported.revision, 'number')

      const tasks = await tasksOf(workspace)
      const supplement = await supplementOf(workspace)
      assert.equal(tasks.tasks.length, keys.length)
      assert.equal(supplement.configs.length, keys.length)
      for (const suggestion of scanned.suggestions) {
        const task = tasks.tasks.find((item) => item.label === suggestion.label)
        assert.ok(task, `缺少任务 ${suggestion.label}`)
        assert.equal(task.command, suggestion.command)
        assert.deepEqual(task.args ?? [], suggestion.args ?? [])
        assert.equal(task.options?.cwd ?? null, suggestion.options?.cwd ?? null)
        const ledger = supplement.configs.find((item) => item.label === suggestion.label)
        assert.ok(ledger, `缺少配置 ${suggestion.label}`)
        const copy = ledger.task ?? ledger
        assert.equal(copy.command, suggestion.command)
        assert.equal(copy.options?.cwd ?? null, suggestion.options?.cwd ?? null)
      }
    },
    { scripts },
  )
})

test('导入:语义已存在的建议跳过,重复执行不产生重复配置与任务', async () => {
  await withWorkspace(
    async ({ editor, workspace }) => {
      const scanned = await editor.scanProjects()
      const keys = scanned.suggestions.map((suggestion) => suggestion.key)
      const first = await editor.importScan({ keys })
      assert.equal(first.ok, true, JSON.stringify(first))
      assert.equal(first.added, keys.length)
      const firstTasks = await tasksOf(workspace)
      const firstSupplement = await supplementOf(workspace)

      const again = await editor.importScan({ keys })
      assert.equal(again.ok, true, JSON.stringify(again))
      assert.equal(again.added, 0)
      assert.equal(again.skipped, keys.length)
      assert.deepEqual(again.configIds, [])
      assert.equal((await tasksOf(workspace)).tasks.length, firstTasks.tasks.length)
      assert.equal((await supplementOf(workspace)).configs.length, firstSupplement.configs.length)
    },
    { scripts },
  )
})

test('导入:建议名与现有配置重名时生成副本名', async () => {
  await withWorkspace(
    async ({ editor }) => {
      const scanned = await editor.scanProjects()
      const target = scanned.suggestions[0]
      const existing = await editor.saveConfiguration({
        mode: 'create',
        configuration: { label: target.label, command: 'node', args: ['placeholder.js'], options: { cwd: null, env: {} } },
      })
      assert.equal(existing.ok, true, JSON.stringify(existing))

      const imported = await editor.importScan({ keys: [target.key] })
      assert.equal(imported.ok, true, JSON.stringify(imported))
      assert.equal(imported.added, 1)
      const opened = await editor.openEditor()
      const added = opened.configs.find((config) => config.configId === imported.configIds[0])
      assert.ok(added)
      assert.equal(added.label, `${target.label} 副本`)
      assert.equal(added.options.cwd ?? null, target.options?.cwd ?? null)
    },
    { scripts },
  )
})

test('导入:keys 不合法时按 config/invalid 拒绝', async () => {
  await withWorkspace(
    async ({ editor, workspace }) => {
      for (const keys of [undefined, [], 'dev', [1], ['dev', null]]) {
        const result = await editor.importScan({ keys })
        assert.equal(result.ok, false)
        assert.equal(result.code, 'config/invalid')
        assert.equal(result.reason, 'keys-required')
      }
      await assert.rejects(readFile(join(workspace, '.vscode', 'tasks.json')))
    },
    { scripts },
  )
})

test('导入:keys 超过上限以 config/invalid 拒绝,恰好等于上限不按超限处理', async () => {
  await withWorkspace(async ({ editor, workspace }) => {
    const keys = Array.from({ length: SCAN_IMPORT_MAX_KEYS + 1 }, (_, index) => `scan-key-${index}`)
    const over = await editor.importScan({ keys })
    assert.equal(over.ok, false)
    assert.equal(over.code, 'config/invalid')
    assert.equal(over.reason, 'keys-limit-exceeded')
    await assert.rejects(readFile(join(workspace, '.vscode', 'tasks.json')))

    const atLimit = await editor.importScan({ keys: keys.slice(0, SCAN_IMPORT_MAX_KEYS) })
    assert.equal(atLimit.ok, false)
    assert.equal(atLimit.code, 'config/invalid')
    assert.equal(atLimit.reason, 'scan-selection-changed')
    await assert.rejects(readFile(join(workspace, '.vscode', 'tasks.json')))
  })
})

test('导入:含未知 key 时整批拒绝且不部分写入', async () => {
  await withWorkspace(
    async ({ editor, workspace }) => {
      const scanned = await editor.scanProjects()
      const result = await editor.importScan({ keys: [scanned.suggestions[0].key, 'not-a-suggestion'] })
      assert.equal(result.ok, false)
      assert.equal(result.code, 'config/invalid')
      assert.equal(result.reason, 'scan-selection-changed')
      const opened = await editor.openEditor()
      assert.deepEqual(opened.configs, [])
      await assert.rejects(readFile(join(workspace, '.vscode', 'tasks.json')))
    },
    { scripts },
  )
})

test('导入:重复 key 只按一条处理,不计入 skipped', async () => {
  await withWorkspace(
    async ({ editor, workspace }) => {
      const scanned = await editor.scanProjects()
      const key = scanned.suggestions[0].key
      const result = await editor.importScan({ keys: [key, key] })
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(result.added, 1)
      assert.equal(result.skipped, 0)
      assert.equal(result.configIds.length, 1)
      assert.equal((await tasksOf(workspace)).tasks.length, 1)
      assert.equal((await supplementOf(workspace)).configs.length, 1)
    },
    { scripts },
  )
})

test('导入:扫描后建议消失时拒绝整批', async () => {
  await withWorkspace(
    async ({ editor, workspace }) => {
      const scanned = await editor.scanProjects()
      const key = scanned.suggestions[0].key
      await rm(join(workspace, 'package.json'))
      const result = await editor.importScan({ keys: [key] })
      assert.equal(result.ok, false)
      assert.equal(result.code, 'config/invalid')
      assert.equal(result.reason, 'scan-selection-changed')
      await assert.rejects(readFile(join(workspace, '.vscode', 'tasks.json')))
    },
    { scripts },
  )
})

test('导入:扫描之后新增同语义配置时跳过', async () => {
  await withWorkspace(
    async ({ editor, workspace }) => {
      const scanned = await editor.scanProjects()
      const target = scanned.suggestions[0]
      const existing = await editor.saveConfiguration({
        mode: 'create',
        configuration: {
          label: '已有同语义配置',
          command: target.command,
          args: target.args,
          options: target.options,
        },
      })
      assert.equal(existing.ok, true, JSON.stringify(existing))
      const result = await editor.importScan({ keys: [target.key] })
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(result.added, 0)
      assert.equal(result.skipped, 1)
      assert.deepEqual(result.configIds, [])
      assert.equal((await supplementOf(workspace)).configs.length, 1)
      assert.equal((await tasksOf(workspace)).tasks.length, 1)
    },
    { scripts },
  )
})

test('导入:建议名与用户任务重名时生成副本名且用户任务原样保留', async () => {
  await withWorkspace(
    async ({ editor, workspace }) => {
      const scanned = await editor.scanProjects()
      const target = scanned.suggestions[0]
      const tasksPath = join(workspace, '.vscode', 'tasks.json')
      await writeFile(
        tasksPath,
        `${JSON.stringify({ version: '2.0.0', tasks: [{ label: target.label, type: 'shell', command: 'echo user' }] }, null, 2)}\n`,
        'utf8',
      )
      const result = await editor.importScan({ keys: [target.key] })
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(result.added, 1)
      const opened = await editor.openEditor()
      const added = opened.configs.find((config) => config.configId === result.configIds[0])
      assert.equal(added.label, `${target.label} 副本`)
      const tasks = await tasksOf(workspace)
      assert.ok(tasks.tasks.some((task) => task.label === target.label && task.command === 'echo user'))
      assert.ok(tasks.tasks.some((task) => task.label === `${target.label} 副本`))
    },
    { scripts },
  )
})

test('导入:中途保存失败保留已写入项并返回 added/skipped/configIds', async () => {
  let workspaceRef = null
  let settingsCalls = 0
  const settings = async () => {
    settingsCalls += 1
    if (settingsCalls === 2) {
      // 第二次保存进入事务后改盘:外部修改必须让这次提交失败,前一条已写入项保留
      const tasksPath = join(workspaceRef, '.vscode', 'tasks.json')
      const text = await readFile(tasksPath, 'utf8')
      await writeFile(tasksPath, `${text} `, 'utf8')
    }
    return {
      ok: true,
      settings: { targets: [{ targetId: 't-local', type: 'local', name: '本机' }], sdks: [] },
    }
  }
  await withWorkspace(
    async ({ editor, workspace }) => {
      const scanned = await editor.scanProjects()
      const keys = scanned.suggestions.map((suggestion) => suggestion.key)
      const result = await editor.importScan({ keys })
      assert.equal(result.ok, false)
      assert.equal(result.code, 'config/conflict')
      assert.equal(result.reason, 'tasks-changed')
      assert.equal(result.added, 1)
      assert.equal(result.skipped, 0)
      assert.equal(result.label, scanned.suggestions[1].label)
      assert.equal(result.configIds.length, 1)
      assert.equal(typeof result.configIds[0], 'string')
      assert.equal(settingsCalls, 2)
      assert.equal((await supplementOf(workspace)).configs.length, 1)
    },
    { scripts, settings, onWorkspace: (workspace) => { workspaceRef = workspace } },
  )
})

test('导入:并发写入两个不同建议都成功且不互相阻塞', async () => {
  await withWorkspace(
    async ({ editor, workspace }) => {
      const scanned = await editor.scanProjects()
      const [first, second] = scanned.suggestions
      const results = await Promise.all([
        editor.importScan({ keys: [first.key] }),
        editor.importScan({ keys: [second.key] }),
      ])
      for (const result of results) assert.equal(result.ok, true, JSON.stringify(result))
      assert.deepEqual(results.map((result) => result.added), [1, 1])
      assert.equal((await tasksOf(workspace)).tasks.length, 2)
      assert.equal((await supplementOf(workspace)).configs.length, 2)
    },
    { scripts },
  )
})

// ---------- 路由 ----------

const call = async (router, path, { method = 'POST', body = undefined, rawBody = undefined, headers = {} } = {}) => {
  let payload = null
  const res = {
    statusCode: 0,
    setHeader() {},
    end(text) {
      payload = text === undefined ? null : JSON.parse(text)
    },
    writeHead(status) {
      this.statusCode = status
      return this
    },
  }
  const req = {
    method,
    url: `${API_PREFIX}${path}`,
    headers,
    on() {},
    async *[Symbol.asyncIterator]() {
      if (rawBody !== undefined) yield Buffer.from(rawBody, 'utf8')
      else if (body !== undefined) yield Buffer.from(JSON.stringify(body), 'utf8')
    },
  }
  await router.handle(req, res)
  return payload
}

const withRouter = async (fn, { resolver, service }) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-scan-routes-'))
  const router = createRouter({
    ctx: { get: () => undefined },
    name: 'run-dashboard',
    getService: async () => service,
    resolver: resolver ?? { resolve: async () => ({ ok: true, workspace: dir }), notes: () => [] },
    store: { read: async () => ({ ok: true, configs: [], revision: 0 }) },
    capabilities: () => ({}),
    dataDir: dir,
  })
  try {
    return await fn({ router, dir })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('路由:POST /configs/scan 与 /configs/import 转发到服务层', async () => {
  const calls = []
  const service = {
    scanConfigProjects: async (args) => {
      calls.push(['scan', args])
      return { ok: true, suggestions: [] }
    },
    importConfigSuggestions: async (args) => {
      calls.push(['import', args])
      return { ok: true, added: 0, skipped: 0, configIds: [], revision: 0 }
    },
  }
  await withRouter(
    async ({ router, dir }) => {
      const scanned = await call(router, ROUTES.configScan)
      assert.deepEqual(scanned, { ok: true, suggestions: [] })
      const imported = await call(router, ROUTES.configImport, { body: { keys: ['a', 'b'] } })
      assert.equal(imported.ok, true)
      assert.deepEqual(calls, [
        ['scan', { workspace: dir }],
        ['import', { workspace: dir, keys: ['a', 'b'] }],
      ])
    },
    { service },
  )
})

test('路由:/configs/import 先校验 keys 再解析工作区', async () => {
  let called = false
  const service = {
    importConfigSuggestions: async () => {
      called = true
      return { ok: true }
    },
  }
  await withRouter(
    async ({ router }) => {
      for (const body of [undefined, null, {}, { keys: [] }, { keys: 'dev' }, { keys: [1] }]) {
        const payload = await call(router, ROUTES.configImport, { body })
        assert.equal(payload.ok, false)
        assert.equal(payload.code, 'config/invalid')
        assert.equal(payload.reason, 'keys-required')
      }
      const malformed = await call(router, ROUTES.configImport, { rawBody: '{ bad json' })
      assert.equal(malformed.ok, false)
      assert.equal(malformed.code, 'config/invalid')
      assert.equal(malformed.reason, 'keys-required')
      const tooMany = await call(router, ROUTES.configImport, {
        body: { keys: Array.from({ length: SCAN_IMPORT_MAX_KEYS + 1 }, (_, index) => `scan-key-${index}`) },
      })
      assert.equal(tooMany.ok, false)
      assert.equal(tooMany.code, 'config/invalid')
      assert.equal(tooMany.reason, 'keys-limit-exceeded')
      assert.equal(called, false)
    },
    { service },
  )
})

test('路由:工作区解析失败时两条入口都回 workspace/unavailable', async () => {
  let called = false
  const service = {
    scanConfigProjects: async () => {
      called = true
      return { ok: true }
    },
    importConfigSuggestions: async () => {
      called = true
      return { ok: true }
    },
  }
  const resolver = { resolve: async () => ({ ok: false, detail: 'directory-unreadable' }), notes: () => [] }
  await withRouter(
    async ({ router }) => {
      for (const [path, body] of [[ROUTES.configScan, undefined], [ROUTES.configImport, { keys: ['a'] }]]) {
        const payload = await call(router, path, { body })
        assert.equal(payload.ok, false)
        assert.equal(payload.code, 'workspace/unavailable')
        assert.equal(payload.reason, 'directory-unreadable')
      }
      assert.equal(called, false)
    },
    { service, resolver },
  )
})

test('路由:新入口经 withRouteGate 的宿主闸门、同源与 JSON 校验', async () => {
  const calls = []
  const service = {
    scanConfigProjects: async (args) => {
      calls.push(['scan', args])
      return { ok: true, suggestions: [] }
    },
    importConfigSuggestions: async (args) => {
      calls.push(['import', args])
      return { ok: true, added: 0, skipped: 0, configIds: [], revision: 0 }
    },
  }
  const ctxWith = (admission) => ({
    get: (name) => (name === 'webServer' ? { name: 'webServer' } : undefined),
    bail: () => admission,
  })
  await withRouter(
    async ({ router, dir }) => {
      const routes = [
        [ROUTES.configScan, undefined],
        [ROUTES.configImport, { keys: ['a'] }],
      ]
      const gates = [
        {
          label: '宿主拒绝',
          ctx: ctxWith({ kind: 'deny', status: 401 }),
          status: 401,
          type: 'text/plain; charset=utf-8',
          headers: { 'content-type': 'application/json' },
          raw: 'unauthorized',
          called: false,
        },
        {
          label: '跨源',
          ctx: ctxWith(undefined),
          status: 403,
          type: 'application/json; charset=utf-8',
          headers: { origin: 'http://evil.example', host: '127.0.0.1:3080' },
          error: '跨源请求被拒绝',
          called: false,
        },
        {
          label: '非 JSON',
          ctx: ctxWith(undefined),
          status: 400,
          type: 'application/json; charset=utf-8',
          headers: { 'content-type': 'text/plain', host: '127.0.0.1:3080' },
          error: 'content-type 须为 application/json',
          called: false,
        },
        {
          label: '合法同源 JSON',
          ctx: ctxWith(undefined),
          status: 200,
          type: 'application/json; charset=utf-8',
          headers: {
            'content-type': 'application/json; charset=utf-8',
            host: '127.0.0.1:3080',
            origin: 'http://127.0.0.1:3080',
          },
          called: true,
        },
      ]
      for (const gate of gates) {
        for (const [path, body] of routes) {
          const res = {
            statusCode: 0,
            body: null,
            headers: null,
            writeHead(status, headers) {
              this.statusCode = status
              this.headers = headers
              return this
            },
            end(text) {
              this.body = text
            },
          }
          const req = {
            method: 'POST',
            url: `${API_PREFIX}${path}`,
            headers: { 'content-type': 'application/json', ...gate.headers },
            on() {},
            async *[Symbol.asyncIterator]() {
              if (body !== undefined) yield Buffer.from(JSON.stringify(body), 'utf8')
            },
          }
          const before = calls.length
          await withRouteGate(gate.ctx, (request, response) => router.handle(request, response))(req, res)
          assert.equal(res.statusCode, gate.status, `${gate.label} ${path}`)
          assert.equal(res.headers['content-type'], gate.type, `${gate.label} ${path}`)
          if (gate.raw !== undefined) assert.equal(res.body, gate.raw, `${gate.label} ${path}`)
          if (gate.error !== undefined) assert.deepEqual(JSON.parse(res.body), { error: gate.error }, `${gate.label} ${path}`)
          if (gate.called === true) {
            assert.equal(JSON.parse(res.body).ok, true, `${gate.label} ${path}`)
            assert.equal(calls.length, before + 1, `${gate.label} ${path}`)
          } else {
            assert.equal(calls.length, before, `${gate.label} ${path}`)
          }
        }
      }
      assert.equal(calls.length, 2, '只有合法同源 JSON 请求进入业务')
      assert.equal(calls[0][0], 'scan')
      assert.equal(calls[1][0], 'import')
      assert.ok(calls.every(([, args]) => args.workspace === dir))
    },
    { service },
  )
})
