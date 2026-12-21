// 配置顶层 hooks(UI-03)的集成验收:真实临时服务 + 真实子进程。
// 契约:.work/run-dashboard-reference/idea-targets/sdk-profiles.md「启动前只提供三种操作」与 ui.md UI-03。
// 守的是 start 一条链:hooks 按列表顺序串行、引用项沿用被引用配置自己的 env/cwd、
// 任一步失败即中止且主命令不启动、循环/缺失引用在启动准入即拒绝且不截断既有日志、
// hooks 存在(含空数组)时旧 build/beforeRun 一律忽略、无 hooks 时旧字段按原序转换。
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
    inspectWorkspace: (ws) => store.inspect(ws),
    settingsStore,
    workspaceStore: store,
    deepSearch,
  })
  try {
    await service.init()
    return await fn({ service, workspace, dataDir, store })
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

// 本次运行落盘的完整日志文本
const readLogText = async (service, runId, limitLines = 200) => {
  const page = await service.runAction('log', { runId, limitLines }, {})
  return page.ok === true ? page.lines.map((line) => line.text ?? '').join('\n') : ''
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
    const incomplete = await saveConfig(service, workspace, { configId: 'missing-build', label: '没有编译字段', sdkValues, sdkId: sdk.sdkId, hooks: [{ kind: 'build' }] })
    assert.equal(incomplete.ok, false)
    assert.match(incomplete.parameter, /^sdkValues\.(outDir|source)$/)
    const saved = await saveConfig(service, workspace, { configId: 'sample', label: 'sample', sdkValues, sdkId: sdk.sdkId })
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

test('内置 SDK 指定的安装目录内缺少程序时，不使用系统 PATH 的同名程序', async () => {
  await withService(async ({ service, workspace }) => {
    const sdk = { sdkId: 'node-empty', type: 'node', binDir: workspace }
    assert.ok((await service.runAction('sdk.save', { sdk }, {})).ok)
    const configId = 'no-fallback'
    const saved = await saveConfig(service, workspace, { configId, label: '空目录', sdkId: sdk.sdkId, sdkValues: { entry: 'a.js' } })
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
  await withService(async ({ service, workspace }) => {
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
      const saved = await saveConfig(service, workspace, { configId: id, label: id, sdkId, hooks })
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
    const text = await readLogText(service, started.runId)
    assert.deepEqual(text.match(/sdk-dir:bin-\w+/g), ['sdk-dir:bin-dep', 'sdk-dir:bin-app'])
    const deleted = await service.runAction('sdk.delete', { sdkId: 'bin-dep', force: true }, {})
    assert.equal(deleted.ok, true)
    const rejected = await start()
    assert.equal(rejected.ok, false)
    assert.equal(rejected.reason, 'sdk-unavailable')
    assert.equal(await readLogText(service, started.runId), text)
  })
})

test('hooks:文件脚本按解释器选项、文件、参数执行，路径含空格且保留空参数', async () => {
  await withService(async ({ service, workspace }) => {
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
    const text = await readLogText(service, started.runId)
    assert.ok(text.includes(JSON.stringify([hook.interpreterArgs, hook.args])), text)
  })
})

test('hooks:同一列表混合执行脚本、SDK 构建和引用，重新打开后仍按指定顺序', async () => {
  await withService(async ({ service, workspace }) => {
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
    const text = await readLogText(service, started.runId)
    assert.deepEqual(text.match(/initial|compiled|nested|generated|launched/g), ['initial', 'compiled', 'nested', 'generated', 'launched'])
  })
})

test('hooks:按列表顺序串行执行,主命令最后', async () => {
  await withService(async ({ service, workspace }) => {
    const saved = await saveConfig(service, workspace, {
      configId: 'orderly',
      label: '有序',
      command: process.execPath,
      args: ['-e', "console.log('main-after-hooks')"],
      hooks: [
        { kind: 'script', command: scriptLine("console.log('h1-start'); setTimeout(() => console.log('h1-end'), 300)") },
        { kind: 'script', command: scriptLine("console.log('h2')") },
      ],
    })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const started = await service.runAction('start', { configId: 'orderly' }, { workspace })
    assert.equal(started.ok, true, JSON.stringify(started))
    assert.equal(await waitTerminal(service, started.runId), 'exited')
    const text = await readLogText(service, started.runId)
    // h1-end 延迟 300ms 才出现:h2 若与 h1 并行,就会插在 start 与 end 之间
    const order = ['h1-start', 'h1-end', 'h2', 'main-after-hooks'].map((mark) => text.indexOf(mark))
    for (const [index, at] of order.entries()) {
      assert.ok(at >= 0, `日志缺 ${['h1-start', 'h1-end', 'h2', 'main-after-hooks'][index]}: ${text.slice(0, 300)}`)
    }
    assert.ok(order[0] < order[1], 'h1 自己的两行要按序')
    assert.ok(order[1] < order[2], 'h2 必须等 h1 整步结束才跑(串行)')
    assert.ok(order[2] < order[3], '主命令在全部 hooks 之后')
  })
})

test('hooks:引用项在被引用配置自己的 env 与 cwd 下执行,成功后才轮到主命令', async () => {
  await withService(async ({ service, workspace }) => {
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
    const text = await readLogText(service, started.runId)
    assert.ok(text.includes('dep-env:dep-value'), `引用项用的是被引用配置自己的 env: ${text.slice(0, 300)}`)
    assert.equal(text.includes('dep-env:owner-shadow'), false, '主配置的 env 不得渗进引用项')
    assert.ok(text.includes('dep-cwd:dep-dir'), `引用项在被引用配置自己的 cwd 里跑: ${text.slice(0, 300)}`)
    assert.ok(text.includes('app-env:owner-shadow'), '主配置的 env 归主配置自己的步骤')
    assert.ok(text.includes('app-cwd:app-dir'), '主配置的 cwd 归主配置自己的步骤')
    assert.ok(text.indexOf('app-main') > text.indexOf('dep-env:'), '引用项成功退出后才执行主命令')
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
    assert.equal(record.failureStage, 'beforeRun')
    assert.match(record.failureDetail, /退出码 3/, `失败详情带退出码: ${record.failureDetail}`)
    const text = await readLogText(service, started.runId)
    assert.ok(text.includes('first-ok'), '失败前那一步的输出保留在日志里')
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

test('hooks:空数组等于没有准备步骤且旧 build/beforeRun 被忽略;无 hooks 的旧字段按原序转换', async () => {
  await withService(async ({ service, workspace }) => {
    const legacyBuild = { command: process.execPath, args: ['-e', "console.log('legacy-build')"] }
    const legacyBeforeRun = [scriptLine("console.log('legacy-br1')"), scriptLine("console.log('legacy-br2')")]
    // hooks 存在(哪怕空数组)时旧字段一律忽略:build 与 beforeRun 都不许跑
    const bothSaved = await saveConfig(service, workspace, {
      configId: 'both',
      label: '空hooks带旧字段',
      command: process.execPath,
      args: ['-e', "console.log('both-main')"],
      build: legacyBuild,
      beforeRun: legacyBeforeRun,
      hooks: [],
    })
    assert.equal(bothSaved.ok, true, JSON.stringify(bothSaved))
    const both = await service.runAction('start', { configId: 'both' }, { workspace })
    assert.equal(both.ok, true, JSON.stringify(both))
    assert.equal(await waitTerminal(service, both.runId), 'exited', '空 hooks 不产生准备步骤,主命令直接跑')
    const bothText = await readLogText(service, both.runId)
    assert.equal(bothText.includes('legacy-build'), false, 'hooks 存在时旧 build 被忽略')
    assert.equal(bothText.includes('legacy-br1'), false, 'hooks 存在时旧 beforeRun 被忽略')
    assert.ok(bothText.includes('both-main'), `主命令照常: ${bothText.slice(0, 300)}`)

    // 没有 hooks 键的旧配置:build 一步在前,beforeRun 每个字符串一条脚本步骤,主命令最后
    const legacySaved = await saveConfig(service, workspace, {
      configId: 'legacy',
      label: '旧字段',
      command: process.execPath,
      args: ['-e', "console.log('legacy-main')"],
      build: legacyBuild,
      beforeRun: legacyBeforeRun,
    })
    assert.equal(legacySaved.ok, true, JSON.stringify(legacySaved))
    const legacy = await service.runAction('start', { configId: 'legacy' }, { workspace })
    assert.equal(legacy.ok, true, JSON.stringify(legacy))
    assert.equal(await waitTerminal(service, legacy.runId), 'exited')
    const legacyText = await readLogText(service, legacy.runId)
    const order = ['legacy-build', 'legacy-br1', 'legacy-br2', 'legacy-main'].map((mark) => legacyText.indexOf(mark))
    for (const [index, at] of order.entries()) {
      assert.ok(at >= 0, `日志缺 ${['legacy-build', 'legacy-br1', 'legacy-br2', 'legacy-main'][index]}: ${legacyText.slice(0, 300)}`)
    }
    assert.ok(order[0] < order[1] && order[1] < order[2] && order[2] < order[3], '旧字段按 build → beforeRun → 主命令的原序转换')
  })
})

test('hooks:空字符串脚本步骤保留,按成功通过不中止', async () => {
  await withService(async ({ service, workspace }) => {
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
    const text = await readLogText(service, started.runId)
    assert.ok(text.indexOf('after-blank') >= 0, `空白步之后的脚本照常执行: ${text.slice(0, 300)}`)
    assert.ok(text.indexOf('blank-main') > text.indexOf('after-blank'), '主命令最后')
  })
})
