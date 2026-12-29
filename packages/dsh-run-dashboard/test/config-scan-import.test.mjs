// 工作区扫描与批量导入:真实临时工作区,不碰宿主。
// 扫描结果的具体命名由 project-scan 决定,这里按它返回的建议对象断言落盘结果。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createConfigEditor, generateConfigId, SCAN_IMPORT_MAX_KEYS } from '../src/lib/config-editor.mjs'
import { digestOfConfig, semanticKeyOf, semanticKeyOfConfig, semanticKeyOfTask } from '../src/lib/config-task.mjs'
import { emptyLedger, writeSupplement } from '../src/lib/ledger.mjs'
import { SCAN_PROGRESS_INTERVAL_MS, scanProject } from '../src/lib/project-scan.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { resolveProfileRun } from '../src/model/sdk-profile.js'
import { withRouteGate } from '../src/route-gate.mjs'
import { API_PREFIX, createRouter, ROUTES } from '../src/routes.mjs'

const packageJsonOf = (scripts) =>
  `${JSON.stringify({ name: 'scan-fixture', version: '1.0.0', private: true, scripts }, null, 2)}\n`

const withWorkspace = async (fn, { scripts, settings, onWorkspace, orphanIds } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-scan-import-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  if (scripts !== undefined) await writeFile(join(workspace, 'package.json'), packageJsonOf(scripts), 'utf8')
  onWorkspace?.(workspace)
  const orphans = new Set()
  const editor = createConfigEditor({
    workspace,
    store: createWorkspaceStore(),
    settings: settings ?? (async () => ({
      ok: true,
      settings: { targets: [{ targetId: 't-local', type: 'local', name: '本机' }], sdks: [] },
    })),
    orphanIds: orphanIds ?? (() => orphans),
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
const raceWithTimeout = (promise, ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms)
  const done = () => {
    clearTimeout(timer)
    resolve()
  }
  promise.then(done, done)
})

const scripts = { dev: 'node server.js', build: 'node build.js' }
const ID_CANDIDATE_LIMIT = 10000
const exhaustedIdsOf = (label) => {
  const exhausted = new Set()
  const first = generateConfigId(label, { taken: new Set() })
  assert.equal(first.ok, true)
  exhausted.add(first.configId)
  for (let serial = 1; serial < ID_CANDIDATE_LIMIT; serial += 1) {
    exhausted.add(`${first.configId}-${serial + 1}`)
  }
  assert.equal(generateConfigId(label, { taken: exhausted }).ok, false)
  return exhausted
}
const importWithInjectedCommit = async (injected) => {
  const settings = async () => ({
    ok: true,
    settings: { targets: [{ targetId: 't-local', type: 'local', name: '本机' }], sdks: [] },
  })
  let outcome = null
  await withWorkspace(
    async ({ workspace }) => {
      const store = createWorkspaceStore({ dataDir: join(workspace, '.scan-data'), settings })
      const wrapped = {
        inspectLocked: (ws, fn) => store.inspectLocked(ws, fn),
        transact: (ws, fn) => store.transact(ws, async ({ snapshot }) => await fn({ snapshot, commit: async () => injected })),
      }
      const editor = createConfigEditor({ workspace, settings, orphanIds: () => new Set(), store: wrapped })
      const scanned = await editor.scanProjects()
      const result = await editor.importScan({ keys: scanned.suggestions.map((suggestion) => suggestion.key) })
      const existsOf = async (path) => {
        try {
          await readFile(path, 'utf8')
          return true
        } catch {
          return false
        }
      }
      outcome = {
        result,
        tasksExists: await existsOf(join(workspace, '.vscode', 'tasks.json')),
        supplementExists: await existsOf(join(workspace, '.vscode', 'dsh-tasks.json')),
      }
    },
    { scripts, settings },
  )
  return outcome
}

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

test('扫描:诊断、摘要与预算字段在标注后仍原样保留', async () => {
  await withWorkspace(
    async ({ editor, workspace }) => {
      const raw = await scanProject(workspace, { maxSuggestions: 1 })
      const result = await editor.scanProjects({ options: { maxSuggestions: 1 } })
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(result.truncated, true)
      assert.equal(result.limits.maxSuggestions, 1)
      assert.deepEqual(result.summary, raw.summary)
      assert.equal(result.suggestions.length, 1)
      assert.equal(result.workspace, raw.workspace)
    },
    { scripts },
  )
})

test('扫描与导入并发:扫描不读到半成品,最终标注收敛为已存在', async () => {
  let releaseSettings
  let notifyEntered
  const enteredSettings = new Promise((resolve) => {
    notifyEntered = resolve
  })
  const settingsGate = new Promise((resolve) => {
    releaseSettings = resolve
  })
  let delayed = false
  const settings = async () => {
    if (delayed === false) {
      delayed = true
      notifyEntered()
      await settingsGate
    }
    return {
      ok: true,
      settings: { targets: [{ targetId: 't-local', type: 'local', name: '本机' }], sdks: [] },
    }
  }
  await withWorkspace(
    async ({ editor }) => {
      const scanned = await editor.scanProjects()
      const keys = scanned.suggestions.map((suggestion) => suggestion.key)
      const importing = editor.importScan({ keys })
      await enteredSettings
      const scanning = editor.scanProjects()
      await new Promise((resolve) => setTimeout(resolve, 10))
      releaseSettings()
      const [imported, during] = await Promise.all([importing, scanning])
      assert.equal(imported.ok, true, JSON.stringify(imported))
      assert.equal(imported.added, keys.length)
      assert.equal(during.ok, true, JSON.stringify(during))
      assert.equal(during.suggestions.length, keys.length)
      for (const suggestion of during.suggestions) {
        assert.equal(typeof suggestion.existing, 'boolean')
        assert.equal(suggestion.selected, suggestion.existing === false)
      }
      const final = await editor.scanProjects()
      for (const suggestion of final.suggestions) {
        assert.equal(suggestion.existing, true)
        assert.equal(suggestion.selected, false)
      }
    },
    { scripts, settings },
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

test('导入:账本损坏时按 config/corrupted 拒绝且不写补充文件', async () => {
  await withWorkspace(
    async ({ editor, workspace }) => {
      const raw = await scanProject(workspace)
      await writeFile(join(workspace, '.vscode', 'tasks.json'), '{ invalid', 'utf8')
      const result = await editor.importScan({ keys: [raw.suggestions[0].key] })
      assert.equal(result.ok, false)
      assert.equal(result.code, 'config/corrupted')
      await assert.rejects(readFile(join(workspace, '.vscode', 'dsh-tasks.json')))
    },
    { scripts },
  )
})

test('扫描与导入:工作区不可用时返回 workspace/unavailable', async () => {
  await withWorkspace(async ({ editor, workspace }) => {
    const missing = join(workspace, 'missing-workspace')
    const scanned = await editor.scanProjects({ workspace: missing })
    assert.equal(scanned.ok, false)
    assert.equal(scanned.code, 'workspace/unavailable')
    const imported = await editor.importScan({ workspace: missing, keys: ['missing-workspace-key'] })
    assert.equal(imported.ok, false)
    assert.equal(imported.code, 'workspace/unavailable')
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

test('导入:工程类型跟随识别结果，默认本机，重开保存仍执行原命令，重扫不重复', async () => {
  await withWorkspace(async ({ editor, workspace }) => {
    await mkdir(join(workspace, 'api'))
    await writeFile(join(workspace, 'api/go.mod'), 'module example.org/api')
    await writeFile(join(workspace, 'api/main.go'), 'package main\nfunc main() {}')
    await writeFile(join(workspace, 'pnpm-lock.yaml'), '')
    await writeFile(join(workspace, 'deno.json'), JSON.stringify({ tasks: { check: 'deno check' } }))
    await writeFile(join(workspace, 'pyproject.toml'), '[project]\nname = "example"')
    await writeFile(join(workspace, '__main__.py'), '')
    await writeFile(join(workspace, 'Web.fsproj'), '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>')
    const { suggestions } = await editor.scanProjects()
    assert.deepEqual(suggestions.map(item => item.kind).sort(), ['deno', 'dotnet', 'go', 'node', 'python'])
    const keys = suggestions.map(item => item.key)
    assert.equal((await editor.importScan({ keys })).added, keys.length)
    const { configs } = await editor.openEditor()
    for (const item of suggestions) {
      const config = configs.find(row => row.label === item.label)
      assert.equal(config.sdkProfileId, item.kind, item.label)
      assert.equal(config.targetId, null)
      assert.equal(config.sdkId, undefined)
      assert.equal(config.runnable, true, config.reason)
      const run = resolveProfileRun(config, {})
      assert.equal(run.ok, true, run.reason)
      assert.deepEqual([run.config.command, ...run.config.args], [item.command, ...item.args])
      const saved = await editor.saveConfiguration({ configuration: { configId: config.configId, group: '工程' } })
      assert.equal(saved.ok, true, JSON.stringify(saved))
      assert.equal(saved.config.sdkProfileId, item.kind)
      assert.equal(semanticKeyOfConfig(saved.config), semanticKeyOfConfig(item))
    }
    assert.ok((await tasksOf(workspace)).tasks.every(task => task.type === 'process'))
    assert.equal((await editor.importScan({ keys })).skipped, keys.length)
  }, { scripts: { 'dev server': 'node server.js' }, settings: async () => ({ ok: true, settings: {
    targets: [{ targetId: 'remote', type: 'ssh', name: '远程' }], sdks: [{ sdkId: 'installed', type: 'node', targetId: 'remote' }],
  } }) })
})

test('导入:外部修改任务后，重扫、编辑、改组和运行采用同一套新参数，不兼容的工具拒绝启动', async () => {
  await withWorkspace(async ({ editor, workspace }) => {
    const { suggestions } = await editor.scanProjects()
    const { configIds: [configId] } = await editor.importScan({ keys: [suggestions[0].key] })
    const change = async (command, args) => {
      const tasks = await tasksOf(workspace)
      Object.assign(tasks.tasks[0], { command, args })
      await writeFile(join(workspace, '.vscode', 'tasks.json'), JSON.stringify(tasks))
    }
    await change('pnpm', ['run', 'preview'])
    const { configs: [row] } = await editor.openEditor()
    assert.equal(row.sdkProfileId, 'node')
    const run = resolveProfileRun(row, {})
    assert.deepEqual([run.config.command, ...run.config.args], ['pnpm', 'run', 'preview'])
    assert.equal((await editor.scanProjects()).suggestions[0].existing, false)
    const saved = await editor.saveConfiguration({ configuration: { configId, group: '开发' } })
    assert.equal(saved.ok, true, saved.reason)
    assert.deepEqual(saved.config.sdkValues, { projectTool: 'pnpm', projectArgs: ['run', 'preview'] })
    assert.deepEqual((await tasksOf(workspace)).tasks[0].args, ['run', 'preview'])
    await change('other', ['run', 'preview'])
    const { configs: [invalid] } = await editor.openEditor()
    assert.equal(invalid.runnable, false)
    assert.equal(resolveProfileRun(invalid, {}).ok, false)
  }, { scripts: { dev: 'node dev.js' } })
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
      assert.equal(imported.revision, 1)

      const tasks = await tasksOf(workspace)
      const supplement = await supplementOf(workspace)
      assert.equal(tasks.tasks.length, keys.length)
      assert.equal(supplement.configs.length, keys.length)
      assert.equal(supplement.txn.seq, imported.revision)
      assert.equal(supplement.txn.state, 'committed')
      assert.equal(typeof supplement.txn.tasksDigest, 'string')
      assert.equal(typeof supplement.txn.configsDigest, 'string')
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

test('导入:批量新增不补建其他配置的任务且 revision 只增加一次', async () => {
  const seedLabel = '种子配置'
  await withWorkspace(
    async ({ editor, workspace }) => {
      const seeded = await editor.saveConfiguration({
        mode: 'create',
        configuration: { label: seedLabel, command: 'echo', args: ['seed'] },
      })
      assert.equal(seeded.ok, true, JSON.stringify(seeded))
      const tasksPath = join(workspace, '.vscode', 'tasks.json')
      const tasksBefore = await tasksOf(workspace)
      await writeFile(tasksPath, `${JSON.stringify({ ...tasksBefore, tasks: [] }, null, 2)}\n`, 'utf8')
      assert.equal((await tasksOf(workspace)).tasks.length, 0)

      const scanned = await editor.scanProjects()
      const keys = scanned.suggestions.map((suggestion) => suggestion.key)
      const imported = await editor.importScan({ keys })
      assert.equal(imported.ok, true, JSON.stringify(imported))
      assert.equal(imported.added, keys.length)
      assert.equal(imported.revision, seeded.revision + 1)

      const tasks = await tasksOf(workspace)
      assert.equal(tasks.tasks.length, keys.length)
      assert.equal(tasks.tasks.some(task => task.label === seedLabel), false)

      const supplement = await supplementOf(workspace)
      assert.equal(supplement.configs.length, keys.length + 1)
      assert.equal(supplement.txn.seq, imported.revision)
    },
    { scripts },
  )
})

test('导入:既有任务缺失时批量提交冲突不补建任务且两个文件零写入', async () => {
  let workspaceRef = null
  let settingsCalls = 0
  const settings = async () => {
    settingsCalls += 1
    if (settingsCalls === 2) {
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
      const seeded = await editor.saveConfiguration({
        mode: 'create',
        configuration: { label: '种子配置', command: 'echo', args: ['seed'] },
      })
      assert.equal(seeded.ok, true, JSON.stringify(seeded))
      const tasksPath = join(workspace, '.vscode', 'tasks.json')
      const tasksPathSupplement = join(workspace, '.vscode', 'dsh-tasks.json')
      const tasksBefore = await tasksOf(workspace)
      const removedText = `${JSON.stringify({ ...tasksBefore, tasks: [] }, null, 2)}\n`
      await writeFile(tasksPath, removedText, 'utf8')
      const supplementBefore = await readFile(tasksPathSupplement, 'utf8')

      const scanned = await editor.scanProjects()
      const result = await editor.importScan({ keys: scanned.suggestions.map((suggestion) => suggestion.key) })
      assert.equal(settingsCalls, 2)
      assert.equal(result.ok, false)
      assert.equal(result.code, 'config/conflict')
      assert.equal(result.reason, 'tasks-changed')
      assert.equal(result.added, 0)
      assert.deepEqual(result.configIds, [])
      assert.equal(await readFile(tasksPath, 'utf8'), `${removedText} `)
      assert.equal(await readFile(tasksPathSupplement, 'utf8'), supplementBefore)
      assert.equal((await tasksOf(workspace)).tasks.length, 0)
      assert.equal((await supplementOf(workspace)).txn.seq, seeded.revision)
    },
    { scripts, settings, onWorkspace: (workspace) => { workspaceRef = workspace } },
  )
})

test('导入:无 txn 账本的首次写入不带版本检查,成功后产生 txn', async () => {
  await withWorkspace(
    async ({ editor, workspace }) => {
      const scanned = await editor.scanProjects()
      const imported = await editor.importScan({ keys: [scanned.suggestions[0].key] })
      assert.equal(imported.ok, true, JSON.stringify(imported))
      assert.equal(imported.added, 1)
      assert.equal(imported.revision, 1)
      assert.equal((await supplementOf(workspace)).txn.seq, imported.revision)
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

test('导入:设置读取期间外部改任务文件时整批零写入', async () => {
  let workspaceRef = null
  let settingsCalls = 0
  const settings = async () => {
    settingsCalls += 1
    if (settingsCalls === 2) {
      // 种子保存之后、批量提交之前改盘:外部修改必须让整批失败,不能只落一部分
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
      const seeded = await editor.saveConfiguration({
        mode: 'create',
        configuration: { label: '种子配置', command: 'echo', args: ['seed'] },
      })
      assert.equal(seeded.ok, true, JSON.stringify(seeded))
      const scanned = await editor.scanProjects()
      const keys = scanned.suggestions.map((suggestion) => suggestion.key)
      const beforeSupplement = await supplementOf(workspace)
      const result = await editor.importScan({ keys })
      assert.equal(result.ok, false)
      assert.equal(result.code, 'config/conflict')
      assert.equal(result.reason, 'tasks-changed')
      assert.equal(result.added, 0)
      assert.equal(result.skipped, 0)
      assert.equal(result.label, null)
      assert.deepEqual(result.configIds, [])
      assert.equal(settingsCalls, 2)
      assert.deepEqual(await supplementOf(workspace), beforeSupplement)
      assert.equal((await tasksOf(workspace)).tasks.length, 1)
    },
    { scripts, settings, onWorkspace: (workspace) => { workspaceRef = workspace } },
  )
})

test('导入:批量中途 ID 校验失败时两个文件零写入', async () => {
  let blockedLabel = null
  let idChecks = 0
  const exhausted = new Set()
  const orphanIds = () => {
    idChecks += 1
    if (blockedLabel !== null && idChecks >= 2) return exhausted
    return new Set()
  }
  await withWorkspace(
    async ({ editor, workspace }) => {
      const scanned = await editor.scanProjects()
      const keys = scanned.suggestions.map((suggestion) => suggestion.key)
      blockedLabel = scanned.suggestions[1].label
      for (const id of exhaustedIdsOf(blockedLabel)) exhausted.add(id)
      const result = await editor.importScan({ keys })
      assert.equal(result.ok, false)
      assert.equal(result.code, 'config/invalid')
      assert.equal(result.reason, 'config-id-exhausted')
      assert.equal(result.parameter, 'configId')
      assert.equal(result.label, blockedLabel)
      assert.equal(result.added, 0)
      assert.equal(result.skipped, 0)
      assert.deepEqual(result.configIds, [])
      assert.equal(idChecks >= 2, true)
      await assert.rejects(readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'))
      await assert.rejects(readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
    },
    { scripts, orphanIds },
  )
})

test('导入:补充文件不可读时整批不写', async () => {
  let supplementPath = null
  let arm = false
  let swapped = false
  const settings = async () => {
    if (arm === true && swapped === false) {
      swapped = true
      await rm(supplementPath, { recursive: true, force: true })
      await mkdir(supplementPath, { recursive: true })
    }
    return {
      ok: true,
      settings: { targets: [{ targetId: 't-local', type: 'local', name: '本机' }], sdks: [] },
    }
  }
  await withWorkspace(
    async ({ editor, workspace }) => {
      supplementPath = join(workspace, '.vscode', 'dsh-tasks.json')
      await writeSupplement(workspace, emptyLedger())
      const scanned = await editor.scanProjects()
      arm = true
      const result = await editor.importScan({ keys: scanned.suggestions.map((suggestion) => suggestion.key) })
      assert.equal(result.ok, false)
      assert.equal(result.added, 0)
      assert.deepEqual(result.configIds, [])
      assert.equal(swapped, true)
      await assert.rejects(readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'))
    },
    { scripts, settings },
  )
})

test('导入:设置读取期间外部改补充文件时按 revision-mismatch 冲突且整批零写入', async () => {
  let workspaceRef = null
  let settingsCalls = 0
  const settings = async () => {
    settingsCalls += 1
    if (settingsCalls === 2) {
      const supplementPath = join(workspaceRef, '.vscode', 'dsh-tasks.json')
      const ledger = JSON.parse(await readFile(supplementPath, 'utf8'))
      ledger.txn = { ...ledger.txn, seq: (ledger.txn?.seq ?? 0) + 1 }
      await writeFile(supplementPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
    }
    return {
      ok: true,
      settings: { targets: [{ targetId: 't-local', type: 'local', name: '本机' }], sdks: [] },
    }
  }
  await withWorkspace(
    async ({ editor, workspace }) => {
      const seeded = await editor.saveConfiguration({
        mode: 'create',
        configuration: { label: '种子配置', command: 'echo', args: ['seed'] },
      })
      assert.equal(seeded.ok, true, JSON.stringify(seeded))
      const beforeTasks = await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8')
      const scanned = await editor.scanProjects()
      const result = await editor.importScan({ keys: scanned.suggestions.map((suggestion) => suggestion.key) })
      assert.equal(settingsCalls, 2)
      assert.equal(result.ok, false)
      assert.equal(result.code, 'config/conflict')
      assert.equal(result.reason, 'revision-mismatch')
      assert.equal(result.added, 0)
      assert.deepEqual(result.configIds, [])
      assert.equal(await readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8'), beforeTasks)
      const ledger = await supplementOf(workspace)
      assert.equal(ledger.txn.seq, seeded.revision + 1)
      assert.equal(ledger.configs.length, 1)
    },
    { scripts, settings, onWorkspace: (workspace) => { workspaceRef = workspace } },
  )
})

test('导入:storeCommit 回滚失败时透传 restoreFailed/inconsistent 与 detail', async () => {
  const injected = {
    ok: false,
    code: 'internal',
    reason: 'save-failed',
    restoreFailed: true,
    inconsistent: true,
    detail: 'restore-failed-detail',
  }
  const { result, tasksExists, supplementExists } = await importWithInjectedCommit(injected)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'internal')
  assert.equal(result.reason, 'save-failed')
  assert.equal(result.restoreFailed, true)
  assert.equal(result.inconsistent, true)
  assert.equal(result.keptExternal, undefined)
  assert.equal(result.detail, 'restore-failed-detail')
  assert.equal(result.added, 0)
  assert.deepEqual(result.configIds, [])
  assert.equal(tasksExists, false)
  assert.equal(supplementExists, false)
})

test('导入:storeCommit 保留外部改动时透传 keptExternal/inconsistent 与 detail', async () => {
  const injected = {
    ok: false,
    code: 'internal',
    reason: 'save-failed',
    keptExternal: true,
    inconsistent: true,
    detail: 'kept-external-detail',
  }
  const { result, tasksExists, supplementExists } = await importWithInjectedCommit(injected)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'internal')
  assert.equal(result.reason, 'save-failed')
  assert.equal(result.keptExternal, true)
  assert.equal(result.inconsistent, true)
  assert.equal(result.restoreFailed, undefined)
  assert.equal(result.detail, 'kept-external-detail')
  assert.equal(result.added, 0)
  assert.deepEqual(result.configIds, [])
  assert.equal(tasksExists, false)
  assert.equal(supplementExists, false)
})

test('导入:快照后外部并发写入时按 revision-mismatch 冲突且不写入', async () => {
  const settings = async () => ({
    ok: true,
    settings: { targets: [{ targetId: 't-local', type: 'local', name: '本机' }], sdks: [] },
  })
  await withWorkspace(
    async ({ workspace }) => {
      const store = createWorkspaceStore({ dataDir: join(workspace, '.scan-data'), settings })
      const external = createConfigEditor({ workspace, settings, orphanIds: () => new Set(), store })
      const seeded = await external.saveConfiguration({
        mode: 'create',
        configuration: { label: '种子配置', command: 'echo', args: ['seed'] },
      })
      assert.equal(seeded.ok, true, JSON.stringify(seeded))
      assert.equal(typeof seeded.revision, 'number')

      const target = (await scanProject(workspace)).suggestions[0]
      let injected = false
      const wrapped = {
        inspectLocked: async (ws, fn) => {
          const snapshot = await store.inspectLocked(ws, fn)
          if (injected === false) {
            injected = true
            const saved = await external.saveConfiguration({
              mode: 'create',
              configuration: { label: '外部并发写入', command: 'echo', args: ['external'] },
            })
            assert.equal(saved.ok, true, JSON.stringify(saved))
          }
          return snapshot
        },
        transact: (ws, fn) => store.transact(ws, fn),
      }
      const editor = createConfigEditor({ workspace, settings, orphanIds: () => new Set(), store: wrapped })
      const imported = await editor.importScan({ keys: [target.key] })
      assert.equal(injected, true)
      assert.equal(imported.ok, false, JSON.stringify(imported))
      assert.equal(imported.code, 'config/conflict')
      assert.equal(imported.reason, 'revision-mismatch')
      assert.equal(imported.added, 0)
      assert.deepEqual(imported.configIds, [])
      const configs = (await supplementOf(workspace)).configs
      assert.equal(configs.length, 2)
      assert.equal(configs.some((config) => config.label === target.label), false)
    },
    { scripts },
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

test('导入:并发导入相同 keys 串行执行,一次新增一次跳过', async () => {
  await withWorkspace(
    async ({ editor, workspace }) => {
      const scanned = await editor.scanProjects()
      const keys = scanned.suggestions.map((suggestion) => suggestion.key)
      const results = await Promise.all([
        editor.importScan({ keys }),
        editor.importScan({ keys }),
      ])
      for (const result of results) assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(results.reduce((sum, result) => sum + result.added, 0), keys.length)
      assert.equal(results.reduce((sum, result) => sum + result.skipped, 0), keys.length)
      assert.equal((await tasksOf(workspace)).tasks.length, keys.length)
      assert.equal((await supplementOf(workspace)).configs.length, keys.length)
    },
    { scripts },
  )
})

test('导入:并发导入重叠 keys 时按先完成者新增,后完成者跳过重叠项', async () => {
  await withWorkspace(
    async ({ editor, workspace }) => {
      const scanned = await editor.scanProjects()
      const [first, second] = scanned.suggestions
      const results = await Promise.all([
        editor.importScan({ keys: [first.key, second.key] }),
        editor.importScan({ keys: [second.key] }),
      ])
      for (const result of results) assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(results.reduce((sum, result) => sum + result.added, 0), 2)
      assert.equal(results.reduce((sum, result) => sum + result.skipped, 0), 1)
      assert.equal((await tasksOf(workspace)).tasks.length, 2)
      assert.equal((await supplementOf(workspace)).configs.length, 2)
    },
    { scripts },
  )
})

test('导入:同进程不同编辑器对同一工作区串行,不并发进入写入', async () => {
  let active = 0
  let maxActive = 0
  let entered = 0
  let secondEntered
  const secondEnteredPromise = new Promise((resolve) => {
    secondEntered = resolve
  })
  const settings = async () => {
    active += 1
    maxActive = Math.max(maxActive, active)
    entered += 1
    if (entered === 1) {
      await raceWithTimeout(secondEnteredPromise, 200)
    } else {
      secondEntered()
    }
    active -= 1
    return {
      ok: true,
      settings: { targets: [{ targetId: 't-local', type: 'local', name: '本机' }], sdks: [] },
    }
  }
  await withWorkspace(
    async ({ workspace }) => {
      const first = createConfigEditor({ workspace, settings, store: createWorkspaceStore() })
      const second = createConfigEditor({ workspace, settings, store: createWorkspaceStore() })
      const scanned = await first.scanProjects()
      const key = scanned.suggestions[0].key
      const results = await Promise.all([
        first.importScan({ keys: [key] }),
        second.importScan({ keys: [key] }),
      ])
      for (const result of results) assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(entered, 1)
      assert.equal(maxActive, 1)
      assert.equal(results.reduce((sum, result) => sum + result.added, 0), 1)
      assert.equal(results.reduce((sum, result) => sum + result.skipped, 0), 1)
    },
    { scripts },
  )
})

test('导入:同一工作区的 ws 与 ws/. 视为同键并串行导入', async () => {
  let active = 0
  let maxActive = 0
  let entered = 0
  let secondEntered
  const secondEnteredPromise = new Promise((resolve) => {
    secondEntered = resolve
  })
  const settings = async () => {
    active += 1
    maxActive = Math.max(maxActive, active)
    entered += 1
    if (entered === 1) {
      await raceWithTimeout(secondEnteredPromise, 200)
    } else {
      secondEntered()
    }
    active -= 1
    return {
      ok: true,
      settings: { targets: [{ targetId: 't-local', type: 'local', name: '本机' }], sdks: [] },
    }
  }
  await withWorkspace(
    async ({ workspace }) => {
      const first = createConfigEditor({ workspace, settings, store: createWorkspaceStore() })
      const second = createConfigEditor({ workspace: `${workspace}/.`, settings, store: createWorkspaceStore() })
      const scanned = await first.scanProjects()
      const key = scanned.suggestions[0].key
      const results = await Promise.all([
        first.importScan({ keys: [key] }),
        second.importScan({ keys: [key] }),
      ])
      for (const result of results) assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(entered, 1)
      assert.equal(maxActive, 1)
      assert.equal(results.reduce((sum, result) => sum + result.added, 0), 1)
      assert.equal(results.reduce((sum, result) => sum + result.skipped, 0), 1)
      assert.equal((await supplementOf(workspace)).configs.length, 1)
    },
    { scripts },
  )
})

test('导入:注入工作区存储时并发导入相同 keys 仍串行', async () => {
  const settings = async () => ({
    ok: true,
    settings: { targets: [{ targetId: 't-local', type: 'local', name: '本机' }], sdks: [] },
  })
  await withWorkspace(
    async ({ workspace }) => {
      const store = createWorkspaceStore({ dataDir: join(workspace, '.scan-data'), settings })
      const first = createConfigEditor({ workspace, settings, orphanIds: () => new Set(), store })
      const second = createConfigEditor({ workspace, settings, orphanIds: () => new Set(), store })
      const scanned = await first.scanProjects()
      const keys = scanned.suggestions.map((suggestion) => suggestion.key)
      const results = await Promise.all([
        first.importScan({ keys }),
        second.importScan({ keys }),
      ])
      for (const result of results) assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(results.reduce((sum, result) => sum + result.added, 0), keys.length)
      assert.equal(results.reduce((sum, result) => sum + result.skipped, 0), keys.length)
      assert.deepEqual(results.map((result) => result.revision), [1, 1])
      assert.equal((await supplementOf(workspace)).configs.length, keys.length)
      assert.equal((await supplementOf(workspace)).txn.seq, 1)
    },
    { scripts },
  )
})

test('导入:不同工作区的导入不互相排队', async () => {
  let active = 0
  let maxActive = 0
  let entered = 0
  let releaseBoth
  const bothEntered = new Promise((resolve) => {
    releaseBoth = resolve
  })
  const settings = async () => {
    active += 1
    maxActive = Math.max(maxActive, active)
    entered += 1
    if (entered === 2) releaseBoth()
    await raceWithTimeout(bothEntered, 1000)
    active -= 1
    return {
      ok: true,
      settings: { targets: [{ targetId: 't-local', type: 'local', name: '本机' }], sdks: [] },
    }
  }
  await withWorkspace(
    async ({ workspace }) => {
      const secondWorkspace = join(workspace, '..', 'ws-second')
      await mkdir(join(secondWorkspace, '.vscode'), { recursive: true })
      await writeFile(join(secondWorkspace, 'package.json'), packageJsonOf(scripts), 'utf8')
      const first = createConfigEditor({ workspace, settings, store: createWorkspaceStore() })
      const second = createConfigEditor({ workspace: secondWorkspace, settings, store: createWorkspaceStore() })
      const firstScanned = await first.scanProjects()
      const secondScanned = await second.scanProjects()
      const results = await Promise.all([
        first.importScan({ keys: [firstScanned.suggestions[0].key] }),
        second.importScan({ keys: [secondScanned.suggestions[0].key] }),
      ])
      for (const result of results) assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(entered, 2)
      assert.equal(maxActive, 2)
    },
    { scripts },
  )
})

test('导入:上一次导入抛错后链不堵死,后续导入继续执行', async () => {
  let settingsCalls = 0
  const settings = async () => {
    settingsCalls += 1
    if (settingsCalls === 1) throw new Error('settings failed')
    return {
      ok: true,
      settings: { targets: [{ targetId: 't-local', type: 'local', name: '本机' }], sdks: [] },
    }
  }
  await withWorkspace(
    async ({ editor, workspace }) => {
      const scanned = await editor.scanProjects()
      const key = scanned.suggestions[0].key
      const failed = await editor.importScan({ keys: [key] })
      assert.equal(failed.code, 'internal')
      assert.equal(failed.reason, 'callback-failed')
      assert.match(failed.detail, /settings failed/)
      const retry = await editor.importScan({ keys: [key] })
      assert.equal(retry.ok, true, JSON.stringify(retry))
      assert.equal(retry.added, 1)
      assert.equal((await supplementOf(workspace)).configs.length, 1)
    },
    { scripts, settings },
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

const callStream = async (router, path, { headers = {}, resInit = {}, onChunk } = {}) => {
  const chunks = []
  let endCalls = 0
  const res = {
    statusCode: 0,
    headers: null,
    writableEnded: false,
    destroyed: false,
    writeHead(status, responseHeaders) {
      this.statusCode = status
      this.headers = responseHeaders
      this.headersSent = true
      return this
    },
    flushHeaders() {},
    write(chunk) {
      const text = String(chunk)
      chunks.push(text)
      onChunk?.(text)
      return true
    },
    end(text) {
      endCalls += 1
      if (text !== undefined) chunks.push(String(text))
      this.writableEnded = true
    },
    ...resInit,
  }
  const req = {
    method: 'POST',
    url: `${API_PREFIX}${path}`,
    headers: { 'content-type': 'application/json', ...headers },
    on() {},
    async *[Symbol.asyncIterator]() {},
  }
  await router.handle(req, res)
  const text = chunks.join('')
  const frames = text === '' ? [] : text.slice(0, -1).split('\n').map((line) => JSON.parse(line))
  return { res, text, frames, endCalls }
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
  const scanPayload = {
    ok: true,
    suggestions: [],
    summary: {},
    truncated: false,
    limits: { maxDepth: 8 },
  }
  const service = {
    scanConfigProjects: async (args) => {
      calls.push(['scan', args])
      return scanPayload
    },
    importConfigSuggestions: async (args) => {
      calls.push(['import', args])
      return { ok: true, added: 0, skipped: 0, configIds: [], revision: 0 }
    },
  }
  await withRouter(
    async ({ router, dir }) => {
      const scanned = await call(router, ROUTES.configScan)
      assert.deepEqual(scanned, scanPayload)
      const imported = await call(router, ROUTES.configImport, { body: { keys: ['a', 'b'] } })
      assert.equal(imported.ok, true)
      assert.deepEqual(calls, [
        ['scan', { workspace: dir }],
        ['import', { workspace: dir, keys: ['a', 'b'] }],
      ])
      assert.equal(calls[0][1].options, undefined)
    },
    { service },
  )
})

test('路由:Accept 含 application/x-ndjson 时逐帧转发扫描进度与结果', async () => {
  const progressEvents = [
    { dir: 'src', scannedDirs: 1, discovered: 2, elapsedMs: 5 },
    { dir: 'test', scannedDirs: 2, discovered: 4, elapsedMs: 9 },
  ]
  const scanPayload = {
    ok: true,
    suggestions: [],
    summary: {},
    truncated: false,
    limits: { maxDepth: 8 },
  }
  const calls = []
  const service = {
    scanConfigProjects: async (args) => {
      calls.push(args)
      for (const progress of progressEvents) args.options.onProgress(progress)
      return scanPayload
    },
  }
  await withRouter(
    async ({ router, dir }) => {
      const { res, text, frames } = await callStream(router, ROUTES.configScan, {
        headers: { accept: 'application/json, application/x-ndjson' },
      })
      assert.equal(res.statusCode, 200)
      assert.equal(res.headers['content-type'], 'application/x-ndjson; charset=utf-8')
      assert.equal(res.headers['cache-control'], 'no-store')
      assert.equal(res.headers['x-accel-buffering'], 'no')
      assert.equal(res.writableEnded, true)
      const expected = [
        { kind: 'progress', progress: { dir: '', scannedDirs: 0, discovered: 0, elapsedMs: 0 } },
        ...progressEvents.map((progress) => ({ kind: 'progress', progress })),
        { kind: 'result', result: scanPayload },
      ]
      assert.deepEqual(frames, expected)
      assert.equal(text, expected.map((frame) => `${JSON.stringify(frame)}\n`).join(''))
      assert.equal(calls.length, 1)
      assert.equal(calls[0].workspace, dir)
      assert.equal(typeof calls[0].options.onProgress, 'function')
      assert.deepEqual(Object.keys(calls[0].options), ['onProgress'])
    },
    { service },
  )
})

test('路由:Accept 不含 application/x-ndjson 时仍返回普通 JSON 响应', async () => {
  const scanPayload = { ok: true, suggestions: [], summary: {}, truncated: false }
  const calls = []
  const service = {
    scanConfigProjects: async (args) => {
      calls.push(args)
      return scanPayload
    },
  }
  await withRouter(
    async ({ router, dir }) => {
      const scanned = await call(router, ROUTES.configScan, { headers: { accept: 'application/json' } })
      assert.deepEqual(scanned, scanPayload)
      assert.deepEqual(calls, [{ workspace: dir }])
      assert.equal(calls[0].options, undefined)
    },
    { service },
  )
})

test('路由:流式扫描抛错时写 scan-failed result 并结束', async () => {
  const progress = { dir: 'src', scannedDirs: 1, discovered: 1, elapsedMs: 2 }
  const service = {
    scanConfigProjects: async (args) => {
      args.options.onProgress(progress)
      throw new Error('scan exploded')
    },
  }
  await withRouter(
    async ({ router }) => {
      const { res, text, frames } = await callStream(router, ROUTES.configScan, {
        headers: { accept: 'application/x-ndjson' },
      })
      assert.equal(res.statusCode, 200)
      assert.equal(res.headers['content-type'], 'application/x-ndjson; charset=utf-8')
      assert.equal(res.writableEnded, true)
      assert.equal(text.endsWith('\n'), true)
      assert.equal(text.includes('scan exploded'), false)
      assert.deepEqual(frames, [
        { kind: 'progress', progress: { dir: '', scannedDirs: 0, discovered: 0, elapsedMs: 0 } },
        { kind: 'progress', progress },
        { kind: 'result', result: { ok: false, code: 'internal', reason: 'scan-failed' } },
      ])
    },
    { service },
  )
})

test('路由:扫描器长时间无回调时按间隔补发心跳并在结束后收尾', async () => {
  let releaseScan
  const scanGate = new Promise((resolve) => {
    releaseScan = resolve
  })
  let timeoutHandle = null
  let resolveHeartbeat
  const heartbeatSeen = new Promise((resolve, reject) => {
    timeoutHandle = setTimeout(() => reject(new Error('等待心跳超时')), SCAN_PROGRESS_INTERVAL_MS * 5)
    resolveHeartbeat = resolve
  })
  const notice = (frame) => {
    if (frame.kind !== 'progress') return
    if (frame.progress.dir !== 'src' || frame.progress.scannedDirs !== 3 || frame.progress.discovered !== 7) return
    if (frame.progress.elapsedMs <= 250) return
    clearTimeout(timeoutHandle)
    resolveHeartbeat(frame)
  }
  const service = {
    scanConfigProjects: async (args) => {
      args.options.onProgress({ dir: 'src', scannedDirs: 3, discovered: 7, elapsedMs: 250 })
      return await scanGate
    },
  }
  await withRouter(
    async ({ router }) => {
      const streamPromise = callStream(router, ROUTES.configScan, {
        headers: { accept: 'application/x-ndjson' },
        onChunk: (chunk) => {
          for (const line of chunk.split('\n')) {
            if (line !== '') notice(JSON.parse(line))
          }
        },
      })
      let heartbeat = null
      let completed = null
      try {
        heartbeat = await heartbeatSeen
        assert.equal(heartbeat.kind, 'progress')
        assert.equal(heartbeat.progress.dir, 'src')
        assert.equal(heartbeat.progress.scannedDirs, 3)
        assert.equal(heartbeat.progress.discovered, 7)
        assert.ok(heartbeat.progress.elapsedMs > 250)
      } finally {
        clearTimeout(timeoutHandle)
        releaseScan({ ok: true, suggestions: [] })
        completed = await streamPromise
      }
      assert.equal(completed.res.writableEnded, true)
      assert.equal(completed.endCalls, 1)
      assert.equal(completed.text.endsWith('\n'), true)
      const progressFrames = completed.frames.filter((frame) => frame.kind === 'progress')
      assert.equal(progressFrames.length, 3)
      assert.deepEqual(progressFrames[0], {
        kind: 'progress',
        progress: { dir: '', scannedDirs: 0, discovered: 0, elapsedMs: 0 },
      })
      assert.deepEqual(progressFrames[1], {
        kind: 'progress',
        progress: { dir: 'src', scannedDirs: 3, discovered: 7, elapsedMs: 250 },
      })
      assert.deepEqual(progressFrames[2], heartbeat)
      assert.deepEqual(completed.frames.at(-1), { kind: 'result', result: { ok: true, suggestions: [] } })
    },
    { service },
  )
})

test('路由:流式连接已结束或销毁时不再 write/end', async () => {
  for (const flag of ['writableEnded', 'destroyed']) {
    const service = {
      scanConfigProjects: async (args) => {
        args.options.onProgress({ dir: 'src', scannedDirs: 1, discovered: 1, elapsedMs: 1 })
        return { ok: true, suggestions: [] }
      },
    }
    await withRouter(
      async ({ router }) => {
        const { res, text, endCalls } = await callStream(router, ROUTES.configScan, {
          headers: { accept: 'application/x-ndjson' },
          resInit: { [flag]: true },
        })
        assert.equal(text, '', flag)
        assert.equal(endCalls, 0, flag)
        assert.equal(res.writableEnded, flag === 'writableEnded', flag)
      },
      { service },
    )
  }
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
  const ctxWith = (admission = { kind: 'allow', peer: { signal: { aborted: false } } }) => ({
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
          ctx: ctxWith(),
          status: 403,
          type: 'application/json; charset=utf-8',
          headers: { origin: 'http://evil.example', host: '127.0.0.1:3080' },
          error: '跨源请求被拒绝',
          called: false,
        },
        {
          label: '非 JSON',
          ctx: ctxWith(),
          status: 400,
          type: 'application/json; charset=utf-8',
          headers: { 'content-type': 'text/plain', host: '127.0.0.1:3080' },
          error: 'content-type 须为 application/json',
          called: false,
        },
        {
          label: '合法同源 JSON',
          ctx: ctxWith(),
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
