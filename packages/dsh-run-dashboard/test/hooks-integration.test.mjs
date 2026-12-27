// 配置顶层 hooks(UI-03)的集成验收:真实临时服务 + 真实子进程。
// 契约:.work/run-dashboard-reference/idea-targets/sdk-profiles.md「启动前只提供三种操作」与 ui.md UI-03。
// 守的是 start 一条链:hooks 按列表顺序串行、引用项沿用被引用配置自己的 env/cwd、
// 任一步失败即中止且主命令不启动、循环/缺失引用在启动准入即拒绝且不截断既有日志、
// 有序步骤是唯一入口，顶层旧字段必须拒绝，不能静默丢步骤。
// 夹具与 test/integration.test.mjs 的 withService 同一套接线:设置存储 + 工作区 store + 假宿主 subprocess。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createFakeSubprocess } from './helpers/subprocess.mjs'
import { createService, logPathIn } from '../src/lib/service.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createDeepSearch } from '../src/lib/deep-search.mjs'
import { isConfirmedTerminal } from '../src/lib/state.mjs'

// 与同组进程集成测试一致，仅用于防止终态缺失时挂起。
const WAIT_EXIT_MS = 15_000

const safeRm = async (dir) => {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  } catch {
    // Windows 偶尔来不及释放句柄,收尾失败不影响结论
  }
}

const withService = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-hooks-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  const dataDir = join(dir, 'data')
  // 与生产装配同一套入口:设置存储 + 工作区 store,读走锁内 read、Agent 面走 scan
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ dataDir, settingsStore })
  const fake = createFakeSubprocess()
  // 深搜与 index.js 同一套接线;本组用例只走 start/log,但夹具保持与集成面同形
  let service = null
  const deepSearch = createDeepSearch({
    lookup: (runId) => service?.store?.byRunId(runId) ?? null,
    corrupted: () => service?.store?.isCorrupted() === true,
    logPathOf: (record) => logPathIn(dataDir, record.workspace, record.configId),
    limitBytes: () => 8 * 1024 * 1024,
    windowOf: (record) => service?.windowOfResolved?.(record) ?? { startByte: 0, writtenPos: 0 },
    windowOfResolved: async (record, consume = null) =>
      service?.windowOfResolved?.(record, consume) ?? { startByte: 0, writtenPos: 0 },
    deletedOf: () => false,
  })
  service = createService({
    dataDir,
    spawnProcess: (spec) => fake.spawn(spec),
    loadWorkspace: (ws) => store.read(ws),
    scanWorkspace: (ws) => store.scan(ws),
    settingsStore,
    workspaceStore: store,
    deepSearch,
  })
  try {
    await service.init()
    const output = []
    service.events.on('output', (runId, chunk) => output.push({ runId, buffer: chunk.buffer }))
    const outputOf = (runId) => Buffer.concat(output.filter(item => item.runId === runId).map(item => item.buffer))
    return await fn({ service, workspace, dataDir, store, outputOf })
  } finally {
    await service.shutdown()
    await delay(100)
    await safeRm(dir)
  }
}

const saveConfig = (service, workspace, configuration) =>
  service.runAction('config.save', { configuration }, { workspace })

// 准备失败也会发布记录变更，但不发主进程的 terminal 事件。
const waitTerminal = async (service, runId) => {
  const stateOf = () => service.recordOf(runId)?.state
  const initial = stateOf()
  if (isConfirmedTerminal(initial)) return initial
  const { promise, resolve, reject } = Promise.withResolvers()
  const check = (changedId) => {
    if (changedId !== runId) return
    const state = stateOf()
    if (isConfirmedTerminal(state)) resolve(state)
  }
  const timer = setTimeout(() => reject(new Error(`等待 ${runId} 终态超时，当前状态：${stateOf()}`)), WAIT_EXIT_MS)
  try {
    service.events.on('record-changed', check)
    check(runId)
    return await promise
  } finally {
    clearTimeout(timer)
    service.events.off('record-changed', check)
  }
}

// 只读当前代，准备时的完整输出另从事件核对。
const readLogText = async (service, runId, limitLines = 200) => {
  const page = await service.runAction('log', { runId, limitLines }, {})
  assert.equal(page.ok, true, JSON.stringify(page))
  return page.lines.map((line) => line.text ?? '').join('\n')
}

const assertMainLog = async (service, runId, text) => {
  const record = service.recordOf(runId)
  assert.equal(record.runSeq, 2)
  assert.equal(await readLogText(service, runId), text)
  assert.equal(await readFile(service.logPathOf(record), 'utf8'), `${text}\n`)
}

// script 步骤的命令是交给目标内外壳的整条命令行:可执行文件带引号,路径含空格不被拆
const scriptLine = (body) => `"${process.execPath}" -e "${body}"`

test('容器 SDK 只存实例引用，读取时派生环境且不把容器路径解析成宿主路径', async () => {
  await withService(async ({ service, workspace, store }) => {
    const result = await service.runAction('target.save', { target: { type: 'docker', serverId: 'local', name: 'dev11', image: 'test', cwd: '/app' } }, {})
    assert.equal(result.ok, true)
    const [targetId] = result.targetIds
    const sdk = { sdkId: 'java-dev', type: 'java', binDir: '/opt/jdk 8/bin', targetId }
    assert.equal((await service.runAction('sdk.save', { sdk }, {})).ok, true)
    const listed = await service.runAction('sdks', {}, {})
    assert.equal(listed.items.find(item => item.id === sdk.sdkId).targetId, targetId)
    const sdkValues = { classpath: './compiled classes', mainClass: 'Example' }
    const incomplete = await saveConfig(service, workspace, { configId: 'missing-build', label: '没有编译字段', sdkValues, sdkProfileId:'java', sdkId: sdk.sdkId, hooks: [{ kind: 'build' }] })
    assert.equal(incomplete.ok, false)
    assert.match(incomplete.parameter, /^sdkValues\.(outDir|source)$/)
    const saved = await saveConfig(service, workspace, { configId: 'sample', label: 'sample', sdkValues, sdkProfileId:'java', sdkId: sdk.sdkId })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const opened = await service.openEditor({ workspace })
    assert.equal(opened.sdks[0].targetId, targetId)
    assert.equal(opened.sdks[0].binDir, sdk.binDir)
    assert.equal(opened.configs[0].command, 'java')
    assert.deepEqual(opened.configs[0].args, ['-cp', sdkValues.classpath, sdkValues.mainClass])
    const disk = JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
    assert.equal(disk.configs[0].sdkId, sdk.sdkId)
    assert.equal(Object.hasOwn(disk.configs[0], 'targetId'), false)
    assert.equal((await store.read(workspace)).configs[0].targetId, targetId)
    await service.runAction('target.delete', { targetId }, {})
    const rejected = await service.start({ workspace, configId: 'sample' })
    assert.equal(rejected.reason, 'target-deleted')
  })
})

test('同步模板：保存重开保留参数，拒绝把同步任务本身放到远端执行', async () => {
  await withService(async ({ service, workspace }) => {
    const sync = { configId: 'sync', label: '同步', sdkProfileId: 'rsync',
      sdkValues: { source: './src/', destination: 'build-box:/srv/app/', exclude: ['*.log'] } }
    const saved = await saveConfig(service, workspace, sync)
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const opened = await service.openEditor({ workspace })
    assert.deepEqual(opened.configs[0].sdkValues, sync.sdkValues)
    assert.equal(opened.configs[0].command, 'rsync')
    const invalid = await saveConfig(service, workspace, { ...sync, sdkValues: { ...sync.sdkValues, destination: '/tmp' } })
    assert.equal(invalid.parameter, 'sdkValues.destination')
    const target = await service.runAction('target.save', { target: { type: 'docker', serverId: 'local', name: '构建', image: 'test' } }, {})
    assert.equal(target.ok, true)
    const rejected = await saveConfig(service, workspace, { ...sync, targetId: target.targetIds[0] })
    assert.equal(rejected.ok, false)
    assert.match(rejected.reason, /本机/)
  })
})

test('内置 SDK 指定的安装目录内缺少程序时，不使用系统 PATH 的同名程序', async () => {
  await withService(async ({ service, workspace }) => {
    const sdk = { sdkId: 'node-empty', type: 'node', binDir: workspace }
    assert.ok((await service.runAction('sdk.save', { sdk }, {})).ok)
    const configId = 'no-fallback'
    const saved = await saveConfig(service, workspace, { configId, label: '空目录', sdkProfileId:'node', sdkId: sdk.sdkId, sdkValues: { entry: 'a.js' } })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const opened = await service.openEditor({ workspace })
    assert.equal(opened.configs[0].runnable, false)
    assert.equal(opened.configs[0].reason, 'sdk-unavailable')
    const rejected = await service.start({ workspace, configId })
    assert.equal(rejected.reason, 'sdk-unavailable')
    assert.equal(service.store.all().length, 0)
  })
})

test('SDK 实例：保存重开后主配置和引用分别使用所选安装目录，删除引用版本不截断日志', async () => {
  await withService(async ({ service, workspace, outputOf }) => {
    const run = { executable: process.execPath, args: ['-e', `console.log('sdk-dir:' + require('path').basename(process.env.PATH.split(require('path').delimiter)[0]))`] }
    const profile = { schemaVersion: 1, id: 'tool', name: '工具', run }
    assert.equal((await service.saveSdkProfile(profile)).ok, true)
    for (const id of ['dep', 'app']) {
      const sdkId = `bin-${id}`
      const binDir = join(workspace, sdkId)
      await mkdir(binDir)
      const sdk = { sdkId, binDir, type: profile.id, name: sdkId }
      const added = await service.runAction('sdk.save', { sdk }, {})
      assert.equal(added.ok, true, JSON.stringify(added))
      const hooks = id === 'app' ? [{ kind: 'reference', configId: 'dep' }] : []
      const saved = await saveConfig(service, workspace, { configId: id, label: id, sdkId, sdkProfileId:profile.id, hooks })
      assert.equal(saved.ok, true, JSON.stringify(saved))
    }
    const opened = await service.openEditor({ workspace })
    for (const config of opened.configs) {
      assert.equal(config.sdkId, `bin-${config.configId}`)
      assert.equal(config.sdkProfileId, profile.id)
    }
    const start = () => service.start({ workspace, configId: 'app' })
    const started = await start()
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.equal(await waitTerminal(service, started.runId), 'exited')
    assert.deepEqual(outputOf(started.runId).toString().match(/^sdk-dir:bin-\w+$/gm), ['sdk-dir:bin-dep', 'sdk-dir:bin-app'])
    await assertMainLog(service, started.runId, 'sdk-dir:bin-app')
    const deleted = await service.runAction('sdk.delete', { sdkId: 'bin-dep', force: true }, {})
    assert.equal(deleted.ok, true)
    const rejected = await start()
    assert.equal(rejected.ok, false)
    assert.equal(rejected.reason, 'sdk-unavailable')
    await assertMainLog(service, started.runId, 'sdk-dir:bin-app')
  })
})

test('hooks:文件脚本按解释器选项、文件、参数执行，路径含空格且保留空参数', async () => {
  await withService(async ({ service, workspace, outputOf }) => {
    const file = 'setup file.cjs'
    await writeFile(join(workspace, file), `console.log(JSON.stringify([process.execArgv,process.argv.slice(2)]))`)
    const hook = { kind: 'script', interpreter: process.execPath, interpreterArgs: ['--no-warnings'], file, args: ['two words', '', 'end'] }
    const configId = 'script-file'
    const saved = await saveConfig(service, workspace, { configId, label: '执行文件', command: process.execPath, args: ['-e', 'console.log(123)'], hooks: [hook] })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const opened = await service.openEditor({ workspace })
    assert.deepEqual(opened.configs[0].hooks, [hook])
    const started = await service.start({ workspace, configId })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.equal(await waitTerminal(service, started.runId), 'exited')
    const [title, ...lines] = outputOf(started.runId).toString().split(/\r?\n/)
    assert.equal(title, '执行前置步骤 1/1：脚本 执行文件')
    assert.deepEqual(lines, [JSON.stringify([hook.interpreterArgs, hook.args]), '123', ''])
    await assertMainLog(service, started.runId, '123')
  })
})

test('hooks:同一列表混合执行脚本、SDK 构建和引用，重新打开后仍按指定顺序', async () => {
  await withService(async ({ service, workspace, outputOf }) => {
    const command = mark => ({ executable: process.execPath, args: ['-e', `console.log('${mark}')`] })
    const profile = { schemaVersion: 1, id: 'ordered-cli', name: '准备顺序', build: command('compiled'), run: command('launched') }
    assert.equal((await service.saveSdkProfile(profile)).ok, true)
    const dependency = await saveConfig(service, workspace, {
      configId: 'generate', label: '生成', command: process.execPath, args: ['-e', "console.log('generated')"],
      hooks: [{ kind: 'script', command: scriptLine("console.log('nested')") }],
    })
    assert.equal(dependency.ok, true, JSON.stringify(dependency))
    const hooks = [{ kind: 'script', command: scriptLine("console.log('initial')") }, { kind: 'build' }, { kind: 'reference', configId: 'generate' }]
    const saved = await saveConfig(service, workspace, { configId: 'mixed', label: '混合', sdkProfileId: profile.id, sdkValues: {}, hooks })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const opened = await service.openEditor({ workspace })
    assert.deepEqual(opened.configs.find(item => item.configId === 'mixed').hooks, hooks)
    const started = await service.start({ workspace, configId: 'mixed' })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.equal(await waitTerminal(service, started.runId), 'exited')
    assert.deepEqual(outputOf(started.runId).toString().split(/\r?\n/), [
      '执行前置步骤 1/4：脚本 混合', 'initial',
      '执行前置步骤 2/4：编译 混合', 'compiled',
      '执行前置步骤 3/4：脚本 生成', 'nested',
      '执行前置步骤 4/4：运行配置 生成', 'generated',
      'launched', '',
    ])
    await assertMainLog(service, started.runId, 'launched')
  })
})

test('hooks:按列表顺序串行执行,主命令最后', async () => {
  await withService(async ({ service, workspace, outputOf }) => {
    const saved = await saveConfig(service, workspace, {
      configId: 'orderly',
      label: '有序',
      command: process.execPath,
      args: ['-e', "console.log('main-after-hooks')"],
      hooks: [
        { kind: 'script', command: scriptLine("console.log('h1-start'); setTimeout(() => process.stdout.write('h1-end'), 300)") },
        { kind: 'script', command: scriptLine("console.log('h2')") },
      ],
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const started = await service.runAction('start', { configId: 'orderly' }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.equal(await waitTerminal(service, started.runId), 'exited')
    // 第一步延迟输出且末尾没有换行，第二步的标题仍须另起一行。
    assert.deepEqual(outputOf(started.runId).toString().split(/\r?\n/), [
      '执行前置步骤 1/2：脚本 有序', 'h1-start', 'h1-end',
      '执行前置步骤 2/2：脚本 有序', 'h2', 'main-after-hooks', '',
    ])
    await assertMainLog(service, started.runId, 'main-after-hooks')
  })
})

test('hooks:引用项在被引用配置自己的 env 与 cwd 下执行,成功后才轮到主命令', async () => {
  await withService(async ({ service, workspace, outputOf }) => {
    await mkdir(join(workspace, 'dep-dir'), { recursive: true })
    await mkdir(join(workspace, 'app-dir'), { recursive: true })
    const depSaved = await saveConfig(service, workspace, {
      configId: 'dep',
      label: '被引用',
      command: process.execPath,
      args: [
        '-e',
        "console.log('dep-env:' + (process.env.DEP_MARK === undefined ? 'none' : process.env.DEP_MARK)); " +
          "console.log('dep-cwd:' + require('path').basename(process.cwd()))",
      ],
      options: { cwd: join(workspace, 'dep-dir'), env: { DEP_MARK: 'dep-value' } },
    })
    assert.equal(depSaved.ok, true, JSON.stringify(depSaved))
    // 主配置自己的 env 把 DEP_MARK 改写:引用项必须读到被引用配置的值,不吃主配置的覆盖
    const saved = await saveConfig(service, workspace, {
      configId: 'app',
      label: '主配置',
      command: process.execPath,
      args: [
        '-e',
        "console.log('app-env:' + (process.env.DEP_MARK === undefined ? 'none' : process.env.DEP_MARK)); " +
          "console.log('app-cwd:' + require('path').basename(process.cwd())); " +
          "console.log('app-main')",
      ],
      options: { cwd: join(workspace, 'app-dir'), env: { DEP_MARK: 'owner-shadow' } },
      hooks: [{ kind: 'reference', configId: 'dep' }],
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const started = await service.runAction('start', { configId: 'app' }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.equal(await waitTerminal(service, started.runId), 'exited', '引用成功后主命令照常运行')
    const [title, ...lines] = outputOf(started.runId).toString().split(/\r?\n/)
    assert.equal(title, '执行前置步骤 1/1：运行配置 被引用')
    const main = ['app-env:owner-shadow', 'app-cwd:app-dir', 'app-main']
    assert.deepEqual(lines, ['dep-env:dep-value', 'dep-cwd:dep-dir', ...main, ''], '引用项和主命令按顺序各自使用自己的 env 与 cwd')
    await assertMainLog(service, started.runId, main.join('\n'))
  })
})

test('hooks:任一步失败即中止,后续步骤与主命令都不执行', async () => {
  await withService(async ({ service, workspace }) => {
    const saved = await saveConfig(service, workspace, {
      configId: 'fragile',
      label: '中途失败',
      command: process.execPath,
      args: ['-e', "console.log('main-never')"],
      hooks: [
        { kind: 'script', command: scriptLine("console.log('first-ok')") },
        { kind: 'script', command: scriptLine('process.exit(3)') },
        { kind: 'script', command: scriptLine("console.log('never')") },
      ],
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const started = await service.runAction('start', { configId: 'fragile' }, { workspace })
    assert.equal(started.ok, true, '失败中止发生在受理之后的执行段,start 本身受理')
    assert.equal(await waitTerminal(service, started.runId), 'failed-beforeRun', '脚本步失败落 failed-beforeRun')
    const record = service.recordOf(started.runId)
    assert.equal(record.runSeq, 1)
    assert.equal(record.failureStage, 'beforeRun')
    assert.match(record.failureDetail, /退出码 3/, `失败详情带退出码: ${record.failureDetail}`)
    const text = await readLogText(service, started.runId)
    assert.deepEqual(text.split('\n'), ['执行前置步骤 1/3：脚本 中途失败', 'first-ok', '执行前置步骤 2/3：脚本 中途失败'])
    assert.equal(text.includes('never'), false, '失败之后的步骤不执行')
    assert.equal(text.includes('main-never'), false, '主命令不启动')
  })
})

test('hooks:循环引用在启动时拒绝,不产生记录,既有日志不截断', async () => {
  await withService(async ({ service, workspace, dataDir }) => {
    const plain = { command: process.execPath, args: ['-e', '1'] }
    assert.equal((await saveConfig(service, workspace, { configId: 'a', label: '甲', ...plain, hooks: [{ kind: 'reference', configId: 'b' }] })).ok, true)
    assert.equal((await saveConfig(service, workspace, { configId: 'b', label: '乙', ...plain, hooks: [{ kind: 'reference', configId: 'a' }] })).ok, true)
    assert.equal((await saveConfig(service, workspace, { configId: 'self', label: '自引用', ...plain, hooks: [{ kind: 'reference', configId: 'self' }] })).ok, true)
    const logFile = logPathIn(dataDir, workspace, 'a')
    await mkdir(dirname(logFile), { recursive: true })
    const before = 'FIRST-GENERATION\n'
    await writeFile(logFile, before, 'utf8')

    const rejected = await service.runAction('start', { configId: 'a' }, { workspace })
    assert.equal(rejected.ok, false, JSON.stringify(rejected))
    assert.equal(rejected.code, 'config/invalid', '计划期拒绝按 config/invalid')
    assert.equal(rejected.reason, 'reference-cycle')
    assert.equal(rejected.runId, undefined, '拒绝不创建记录,不给 runId')
    // 完整引用链直接从服务入口看:runAction 面只透传 code/reason,链路在 start 返回值里
    const direct = await service.start({ configId: 'a', workspace })
    assert.equal(direct.ok, false)
    assert.equal(direct.detail, 'a → b → a', `拒绝要带完整引用链: ${direct.detail}`)
    const selfDirect = await service.start({ configId: 'self', workspace })
    assert.equal(selfDirect.ok, false)
    assert.equal(selfDirect.reason, 'reference-cycle', '自引用同样按循环拒绝')
    assert.equal(selfDirect.detail, 'self → self')
    assert.equal(service.list().length, 0, '被拒绝的启动不留下任何运行记录')
    assert.equal(await readFile(logFile, 'utf8'), before, '拒绝发生在清空点之前,既有日志一个字节不动')
  })
})

test('hooks:缺失引用在启动时拒绝,不产生记录,既有日志不截断', async () => {
  await withService(async ({ service, workspace, dataDir }) => {
    const saved = await saveConfig(service, workspace, {
      configId: 'ghosted',
      label: '引用不存在',
      command: process.execPath,
      args: ['-e', '1'],
      hooks: [{ kind: 'reference', configId: 'ghost' }],
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const logFile = logPathIn(dataDir, workspace, 'ghosted')
    await mkdir(dirname(logFile), { recursive: true })
    const before = 'FIRST-GENERATION\n'
    await writeFile(logFile, before, 'utf8')

    const rejected = await service.runAction('start', { configId: 'ghosted' }, { workspace })
    assert.equal(rejected.ok, false, JSON.stringify(rejected))
    assert.equal(rejected.code, 'config/invalid')
    assert.equal(rejected.reason, 'reference-missing')
    assert.equal(rejected.runId, undefined, '拒绝不创建记录')
    const direct = await service.start({ configId: 'ghosted', workspace })
    assert.equal(direct.ok, false)
    assert.equal(direct.detail, 'ghosted → ghost', `缺失引用也要给完整链: ${direct.detail}`)
    assert.equal(service.list().length, 0, '被拒绝的启动不留下任何运行记录')
    assert.equal(await readFile(logFile, 'utf8'), before, '拒绝发生在清空点之前,既有日志一个字节不动')
  })
})

test('hooks:拒绝旧字段；空数组直接启动；显式构建和脚本按列表执行', async () => {
  await withService(async ({ service, workspace, outputOf }) => {
    const legacyBuild = { command: process.execPath, args: ['-e', "console.log('legacy-build')"] }
    const legacyBeforeRun = [scriptLine("console.log('legacy-br1')"), scriptLine("console.log('legacy-br2')")]
    for (const extra of [{build:legacyBuild},{beforeRun:legacyBeforeRun},{hooks:[],build:legacyBuild}]) {
      const rejected = await saveConfig(service,workspace,{configId:'both',label:'旧输入',command:process.execPath,...extra})
      assert.equal(rejected.reason, 'unsupported-field')
      assert.equal(rejected.parameter, extra.build ? 'build' : 'beforeRun')
    }
    const bothSaved = await saveConfig(service, workspace, {
      configId: 'both',
      label: '空步骤',
      command: process.execPath,
      args: ['-e', "console.log('both-main')"],
      hooks: [],
    })
    assert.equal(bothSaved.ok, true, JSON.stringify(bothSaved))
    const both = await service.runAction('start', { configId: 'both' }, { workspace })
    assert.equal(both.ok, true, JSON.stringify(both))
    assert.equal(await waitTerminal(service, both.runId), 'exited', '空 hooks 不产生准备步骤,主命令直接跑')
    const bothText = await readLogText(service, both.runId)
    assert.equal(service.recordOf(both.runId).runSeq, 1)
    assert.equal(outputOf(both.runId).toString(), 'both-main\n')
    assert.equal(bothText.includes('legacy-build'), false)
    assert.equal(bothText.includes('legacy-br1'), false)
    assert.ok(bothText.includes('both-main'), `主命令照常: ${bothText.slice(0, 300)}`)

    // 构建一步在前，每个脚本一条，主命令最后。
    const legacySaved = await saveConfig(service, workspace, {
      configId: 'legacy',
      label: '旧字段',
      command: process.execPath,
      args: ['-e', "console.log('legacy-main')"],
      hooks: [{kind:'build',...legacyBuild}, ...legacyBeforeRun.map(command => ({kind:'script',command}))],
    })
    assert.equal(legacySaved.ok, true, JSON.stringify(legacySaved))
    const legacy = await service.runAction('start', { configId: 'legacy' }, { workspace })
    assert.equal(legacy.ok, true, JSON.stringify(legacy))
    assert.equal(await waitTerminal(service, legacy.runId), 'exited')
    const legacyText = outputOf(legacy.runId).toString()
    assert.deepEqual(legacyText.match(/^legacy-\w+$/gm), ['legacy-build', 'legacy-br1', 'legacy-br2', 'legacy-main'])
    await assertMainLog(service, legacy.runId, 'legacy-main')
  })
})

test('hooks:空字符串脚本步骤保留,按成功通过不中止', async () => {
  await withService(async ({ service, workspace, outputOf }) => {
    const saved = await saveConfig(service, workspace, {
      configId: 'blank',
      label: '空白脚本',
      command: process.execPath,
      args: ['-e', "console.log('blank-main')"],
      hooks: [{ kind: 'script', command: '' }, { kind: 'script', command: scriptLine("console.log('after-blank')") }],
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const started = await service.runAction('start', { configId: 'blank' }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.equal(await waitTerminal(service, started.runId), 'exited', '空脚本按成功退出,不落失败')
    assert.deepEqual(outputOf(started.runId).toString().split(/\r?\n/), [
      '执行前置步骤 1/2：脚本 空白脚本', '执行前置步骤 2/2：脚本 空白脚本', 'after-blank', 'blank-main', '',
    ])
    await assertMainLog(service, started.runId, 'blank-main')
  })
})
