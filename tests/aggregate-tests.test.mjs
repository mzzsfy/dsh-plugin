import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync, mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {namesFromLogs, unitFailCount, discoverUnits, runUnits, parseArgs, parseChangedPackages, filterTestFiles, missingBridgeDeps, nodeFlagsFromTestScript, applicableTestFiles} from '../scripts/aggregate-tests.mjs'

/**
 * aggregate-tests.mjs CI 全量测试聚合
 *
 * BDD 场景:
 *   1. 失败用例名提取 -> 删汇总行/去缩进/去耗时/按执行序去重
 *   2. 失败计数提取 -> 取 spec reporter 统计行首值;无统计行 -> 未知(null)
 *   3. 全部单元通过 -> 失败数 0,日志即时清理,输出 OK 行
 *   4. 单元失败 -> 失败数按轮累计,失败日志保留,汇总含轮次与用例锚点,summary 落失败明细
 *   5. 混合单元 -> 通过单元日志删,失败单元日志留
 *   6. 单元发现 -> 冒烟 + 仓库根测试 + 含 test 目录的包,顺序确定
 *   7. spawn 失败 -> 仍按失败计数,日志留错误锚点,与"跑了但失败"可区分
 *   8. 包 test script 的 node 运行参数(--test 前段)-> "node " 开头且 flag/值成对合法才透传
 *      进单元命令,其余形态(裸 node --test / 自定义 runner / 裸值 / 缺 --test)-> 空数组回退默认命令
 */

const repo = join(import.meta.dirname, '..')

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  return dir
}

test('namesFromLogs_混合日志_只留去重去耗时的用例名', () => {
  const logs = [
    '✖ failing tests:',
    '  ✖ 包A 用例一 (12.3ms)',
    '    ✖ 用例二 (0.5ms)',
    '  ✖ 包A 用例一 (9ms)',
    '✔ 通过行不提取',
  ]
  assert.deepEqual(namesFromLogs(logs), ['包A 用例一', '用例二'])
})

test('unitFailCount_统计行_取失败数', () => {
  assert.equal(unitFailCount('ℹ tests 10\nℹ fail 3\n'), '3')
})

test('unitFailCount_无统计行_未知', () => {
  assert.equal(unitFailCount('崩溃堆栈,无统计'), null)
})

test('runUnits_全部通过_零失败且日志清理', async t => {
  const logDir = tempDir(t, 'agg-pass-')
  const lines = []
  const result = await runUnits({
    rounds: 2,
    logDir,
    summaryPath: null,
    log: line => lines.push(line),
    units: [
      {name: 'good-a', command: [process.execPath, '-e', 'process.exit(0)'], cwd: repo},
      {name: 'good-b', command: [process.execPath, '-e', 'process.exit(0)'], cwd: repo},
    ],
  })
  assert.equal(result.failures, 0)
  assert.equal(readdirSync(logDir).length, 0)
  assert.ok(lines.includes('OK   good-a'))
  assert.ok(lines.some(line => line.startsWith('汇总: 2 轮, 失败单元累计 0')))
})

test('runUnits_单元失败_轮次累计且明细可查', async t => {
  const logDir = tempDir(t, 'agg-fail-')
  const summaryPath = join(tempDir(t, 'agg-sum-'), 'summary.md')
  const lines = []
  const failer = [
    process.execPath, '-e',
    'console.error("✖ failing tests:");console.log("  ✖ caseA%2F (1ms)");console.log("ℹ fail 1");process.exit(1)',
  ]
  const result = await runUnits({
    rounds: 2,
    logDir,
    summaryPath,
    log: line => lines.push(line),
    units: [{name: 'failer', command: failer, cwd: repo}],
  })
  assert.equal(result.failures, 2)
  assert.deepEqual(result.failedUnits.map(u => u.name), ['failer'])
  assert.deepEqual(result.failedUnits[0].rounds, ['1', '2'])
  assert.ok(readdirSync(logDir).includes('failer-1.log'))
  assert.ok(lines.some(line => line.includes('FAIL failer (失败用例 1)')))
  // 同一单元连败多轮,每轮计数各自为 1,不因去重漂移为 0
  assert.deepEqual(lines.filter(line => line.startsWith('本轮失败单元数: ')), ['本轮失败单元数: 1', '本轮失败单元数: 1'])
  assert.ok(lines.includes('失败单元清单(次数=失败轮数):'))
  const annotation = lines.find(line => line.startsWith('::error::单元失败 2/2 轮: failer'))
  assert.ok(annotation)
  // 用例名中的 % 须转义为 %25,防 runner 误解码
  assert.ok(annotation.includes('caseA%252F'))
  const summary = readFileSync(summaryPath, 'utf8')
  assert.ok(summary.includes('### failer(失败 2/2 轮:'))
  assert.ok(summary.includes('失败明细(首轮错误与堆栈)'))
})

test('runUnits_混合单元_过删败留', async t => {
  const logDir = tempDir(t, 'agg-mix-')
  const lines = []
  const result = await runUnits({
    rounds: 1,
    logDir,
    summaryPath: null,
    log: line => lines.push(line),
    units: [
      {name: 'good', command: [process.execPath, '-e', 'process.exit(0)'], cwd: repo},
      {name: 'bad', command: [process.execPath, '-e', 'process.exit(1)'], cwd: repo},
    ],
  })
  assert.equal(result.failures, 1)
  const logs = readdirSync(logDir)
  assert.deepEqual(logs, ['bad-1.log'])
})

test('runUnits_spawn失败_失败计数且日志留错误锚点', async t => {
  const logDir = tempDir(t, 'agg-spawn-')
  const result = await runUnits({
    rounds: 1,
    logDir,
    summaryPath: null,
    units: [{name: 'missing', command: ['missing-executable-xyz'], cwd: repo}],
  })
  assert.equal(result.failures, 1)
  assert.deepEqual(result.failedUnits[0].rounds, ['1'])
  const logText = readFileSync(join(logDir, 'missing-1.log'), 'utf8')
  assert.ok(logText.includes('[unit-error] spawn:'), '日志须留 spawn 错误锚点')
  assert.ok(logText.includes('ENOENT'), '锚点须携带失败原因')
})

test('runUnits_双流输出_同一日志完整留痕', async t => {
  const logDir = tempDir(t, 'agg-dual-')
  await runUnits({
    rounds: 1,
    logDir,
    summaryPath: null,
    units: [{
      name: 'dual',
      command: [process.execPath, '-e', 'console.error("stderr-mark");console.log("stdout-mark");process.exit(1)'],
      cwd: repo,
    }],
  })
  const logText = readFileSync(join(logDir, 'dual-1.log'), 'utf8')
  assert.ok(logText.includes('stderr-mark'), 'stderr 须进日志')
  assert.ok(logText.includes('stdout-mark'), 'stdout 须进日志')
})

test('nodeFlagsFromTestScript_实验flag桩预载_整段透传', () => {
  const script = 'node --experimental-test-module-mocks --import ./test/_mocks.common-tools.mjs --test "test/*.test.mjs"'
  assert.deepEqual(nodeFlagsFromTestScript(script), ['--experimental-test-module-mocks', '--import', './test/_mocks.common-tools.mjs'])
})

test('nodeFlagsFromTestScript_回退矩阵_非白名单形态一律空数组', () => {
  assert.deepEqual(nodeFlagsFromTestScript('node --test "test/*.test.mjs"'), [])
  assert.deepEqual(nodeFlagsFromTestScript('npm test'), [])
  assert.deepEqual(nodeFlagsFromTestScript('node test/run.mjs'), [])
  assert.deepEqual(nodeFlagsFromTestScript('node --import ./x.mjs "test/*.test.mjs"'), [])
  assert.deepEqual(nodeFlagsFromTestScript('node test/setup.mjs --test "test/*.test.mjs"'), [])
  assert.deepEqual(nodeFlagsFromTestScript('node --a v1 裸值 --test "g"'), [])
  // 引号出现在锚点前段 -> 不做引号解析,整段回退(防引号值内的 --test 被截断成假绿)
  assert.deepEqual(nodeFlagsFromTestScript('node --import "./a b.mjs" --test "g"'), [])
  assert.deepEqual(nodeFlagsFromTestScript(undefined), [])
})

test('nodeFlagsFromTestScript_边界锚定与空白等价_按 shell 语义采纳', () => {
  // script 以 --test 结尾(无尾随空格):词边界锚定仍命中,已有 flag 不被静默丢弃
  assert.deepEqual(nodeFlagsFromTestScript('node --flag --test'), ['--flag'])
  // 连续空格在 token 间:过滤空 token 后与单空格等价(shell 分词语义)
  assert.deepEqual(nodeFlagsFromTestScript('node  --flag v --test g'), ['--flag', 'v'])
  assert.deepEqual(nodeFlagsFromTestScript('node --flag  --test g'), ['--flag'])
})

test('nodeFlagsFromTestScript_flag带独立值_成对透传', () => {
  assert.deepEqual(nodeFlagsFromTestScript('node --import ./x.mjs --test "test/*.test.mjs"'), ['--import', './x.mjs'])
  assert.deepEqual(nodeFlagsFromTestScript('node --a v1 --b v2 --test "g"'), ['--a', 'v1', '--b', 'v2'])
})

test('discoverUnits_真实仓库_带桩包命令透传运行参数且文件仍由聚合器枚举', () => {
  const units = discoverUnits(repo)
  const tunnel = units.find(u => u.name === 'dsh-tunnel')
  assert.ok(tunnel, 'tunnel 单元应在列')
  const i = tunnel.command.indexOf('--test')
  assert.ok(i > 0, '命令须仍含 --test 文件枚举段')
  const flags = tunnel.command.slice(1, i)
  assert.deepEqual(flags, ['--experimental-test-module-mocks', '--import', './test/_mocks.common-tools.mjs'])
  // 命令重排后文件段须与聚合器枚举结果同源(平台过滤 + test/ 前缀相对路径)
  assert.deepEqual(tunnel.command.slice(i + 1), applicableTestFiles(join(repo, 'packages', 'dsh-tunnel'), 'test'))
})

test('discoverUnits_真实仓库_裸script包命令与默认形态逐字节同旧', () => {
  const unit = discoverUnits(repo).find(u => u.name === 'dsh-auto-trust-all')
  assert.ok(unit, 'auto-trust-all 单元应在列')
  assert.deepEqual(unit.command[1], '--test')
  assert.ok(!unit.command.some(arg => arg === '--experimental-test-module-mocks'))
})

test('discoverUnits_清单缺失或畸形_回退默认命令不崩红', t => {
  const root = tempDir(t, 'agg-script-')
  for (const name of ['pkg-bad', 'pkg-missing']) {
    mkdirSync(join(root, 'packages', name, 'test'), {recursive: true})
    writeFileSync(join(root, 'packages', name, 'test', 'a.test.mjs'), '')
  }
  writeFileSync(join(root, 'packages', 'pkg-bad', 'package.json'), '{oops')
  mkdirSync(join(root, 'tests'), {recursive: true})
  const units = discoverUnits(root)
  for (const name of ['pkg-bad', 'pkg-missing']) {
    const unit = units.find(u => u.name === name)
    assert.ok(unit, `${name} 单元应在列`)
    assert.deepEqual(unit.command[1], '--test')
  }
})

test('discoverUnits_真实浏览器用例独立成单元_不混入包单测', () => {
  const stock = discoverUnits(repo).find(u => u.name === 'dsh-stock-assistant')
  const e2e = discoverUnits(repo).find(u => u.name === 'dsh-stock-assistant_e2e')
  assert.ok(e2e, '真实浏览器用例须独立成 e2e 单元')
  assert.ok(stock.command.every(arg => !arg.endsWith('.e2e.test.mjs')), '包单测单元不得含真实浏览器用例')
  const e2eFiles = e2e.command.slice(e2e.command.indexOf('--test') + 1)
  assert.ok(e2eFiles.length > 0 && e2eFiles.every(arg => arg.endsWith('.e2e.test.mjs')), 'e2e 单元只含真实浏览器用例')
  // e2e 文件落在 test/e2e/ 子目录:包的顶层 glob 与裸 node --test 都不会把它吞进发布门禁
  assert.ok(e2eFiles.every(arg => arg.startsWith(join('test', 'e2e'))), `e2e 单元须从子目录发现: ${e2eFiles}`)
  // 与包单测同一套 node 运行参数,桩预载等 flag 不因拆分丢失
  const flagsOf = unit => unit.command.slice(1, unit.command.indexOf('--test'))
  assert.deepEqual(flagsOf(e2e), flagsOf(stock))
})

test('discoverUnits_e2e子目录内命名不符的用例_显式报错而非静默丢弃', t => {
  const root = tempDir(t, 'agg-e2e-')
  const testDir = join(root, 'packages', 'pkg-x', 'test')
  mkdirSync(join(testDir, 'e2e'), { recursive: true })
  writeFileSync(join(testDir, 'a.test.mjs'), '')
  writeFileSync(join(testDir, 'e2e', 'b.e2e.test.mjs'), '')
  writeFileSync(join(testDir, 'e2e', 'c.test.mjs'), '')
  writeFileSync(join(root, 'packages', 'pkg-x', 'package.json'), JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }))
  // 该文件三处入口都不跑:包单测只看顶层、e2e 单元按后缀筛、包 glob 不含子目录
  assert.throws(() => discoverUnits(root), /e2e.*c\.test\.mjs/)
})

test('discoverUnits_真实仓库_冒烟与仓库根测试在列且顺序稳定', () => {
  const units = discoverUnits(repo)
  assert.equal(units[0].name, 'smoke-load')
  const names = units.map(u => u.name)
  // echo-upstream 单元在 repo-tests 之后追加(模拟器夹具契约测试,协议面保留策略同源)
  assert.ok(names.indexOf('repo-tests') < names.indexOf('echo-upstream'))
  assert.equal(new Set(names).size, names.length)
  assert.ok(names.includes('dsh-turn-notify'))
  for (const unit of units) assert.ok(unit.command.length > 0)
})

test('discoverUnits_单包改动清单_只保留该包', () => {
  const units = discoverUnits(repo, ['packages/dsh-turn-notify/client.js', 'packages/dsh-turn-notify/package.json'])
  // turn-notify 无消费者,闭包 = 自身;compat 专项单在列(发现范围登记)
  assert.deepEqual(units.map(u => u.name), ['smoke-load', 'dsh-turn-notify', 'repo-tests', 'echo-upstream', 'compat-tests'])
  const turnNotify = units.find(u => u.name === 'dsh-turn-notify')
  assert.ok(turnNotify.command.some(arg => arg.includes('test')))
})

test('discoverUnits_共享库改动_消费者闭包入列', () => {
  const units = discoverUnits(repo, ['packages/dsh-common-tools/src/x.mjs'])
  const names = units.map(u => u.name)
  // common-tools 的直接消费者(session-manager 等)必须入列,漏消费方 = 绿测假象
  assert.ok(names.includes('dsh-session-manager'))
  assert.ok(names.includes('dsh-turn-notify'))
  assert.ok(names.includes('dsh-common-tools'))
})

test('discoverUnits_非包改动清单_全量回退', () => {
  const full = discoverUnits(repo).map(u => u.name)
  const scoped = discoverUnits(repo, ['scripts/smoke-load.mjs']).map(u => u.name)
  assert.deepEqual(scoped, full)
})

test('discoverUnits_packages直属文件改动_回退全量而非只跑少数单元', () => {
  // 现症:README.md 被解析成包名 README.md,包单元全被过滤,只剩 4 个固定单元
  const full = discoverUnits(repo).map(u => u.name)
  const scoped = discoverUnits(repo, ['packages/README.md']).map(u => u.name)
  assert.deepEqual(scoped, full)
  assert.ok(full.length > 4)
})

test('discoverUnits_null改动清单_全量回退不崩溃', () => {
  // fail-open 契约(:74-80):changedFilesList 返回 null(首推全零 SHA/浅克隆 diff 失败)
  // 时 discoverUnits 必须回退全量,而非对 null 迭代 TypeError 崩红(现症:整轮聚合 exit 1)
  const full = discoverUnits(repo).map(u => u.name)
  const scoped = discoverUnits(repo, null).map(u => u.name)
  assert.deepEqual(scoped, full)
})

test('parseArgs_默认与显式轮次_非法值拒绝', () => {
  assert.deepEqual(parseArgs([]), {rounds: 10})
  assert.deepEqual(parseArgs(['--rounds', '3']), {rounds: 3})
  assert.deepEqual(parseArgs(['--changed-since', 'abc123']), {rounds: 10, changedSince: 'abc123'})
  assert.deepEqual(parseArgs(['--rounds', '3', '--changed-since', 'abc123']), {rounds: 3, changedSince: 'abc123'})
  assert.throws(() => parseArgs(['--unknown']))
  assert.throws(() => parseArgs(['--rounds']))
  assert.throws(() => parseArgs(['--rounds', '0']))
  assert.throws(() => parseArgs(['--rounds', 'abc']))
})

test('filterTestFiles_linux_跑通用与linux专属', () => {
  const files = ['a.test.mjs', 'b.win.test.mjs', 'c.linux.test.mjs']
  assert.deepEqual(filterTestFiles(files, 'linux'), ['a.test.mjs', 'c.linux.test.mjs'])
})

test('filterTestFiles_win32_跑通用与win专属', () => {
  const files = ['a.test.mjs', 'b.win.test.mjs', 'c.linux.test.mjs']
  assert.deepEqual(filterTestFiles(files, 'win32'), ['a.test.mjs', 'b.win.test.mjs'])
})

test('filterTestFiles_其他平台_仅通用', () => {
  const files = ['a.test.mjs', 'b.win.test.mjs', 'c.linux.test.mjs']
  assert.deepEqual(filterTestFiles(files, 'darwin'), ['a.test.mjs'])
})

test('parseChangedPackages_单包改动_只报该包', () => {
  assert.deepEqual(parseChangedPackages(['packages/dsh-toast/src/index.js', 'packages/dsh-toast/README.md']), new Set(['dsh-toast']))
})

test('parseChangedPackages_多包改动_全部上报', () => {
  assert.deepEqual(parseChangedPackages(['packages/dsh-toast/src/index.js', 'packages/dsh-turn-notify/client.js']), new Set(['dsh-toast', 'dsh-turn-notify']))
})

test('parseChangedPackages_含非包路径_判全量', () => {
  assert.equal(parseChangedPackages(['packages/dsh-toast/src/index.js', 'scripts/smoke-load.mjs']), null)
  assert.equal(parseChangedPackages(['README.md']), null)
  assert.equal(parseChangedPackages(['.github/workflows/test.yml']), null)
})

test('parseChangedPackages_packages直属文件或缺包内路径_判全量', () => {
  // packages/README.md 的 segments[1] 是文件名而非包目录;缺第三段无法证明包边界
  assert.equal(parseChangedPackages(['packages/README.md']), null)
  assert.equal(parseChangedPackages(['packages/dsh-toast']), null)
  assert.equal(parseChangedPackages(['packages/README.md', 'packages/dsh-toast/src/index.js']), null)
})

test('parseChangedPackages_无改动_判全量', () => {
  assert.equal(parseChangedPackages([]), null)
})

test('parseChangedPackages_前缀相近目录_不串包', () => {
  assert.deepEqual(parseChangedPackages(['packages/dsh-maintain/src/index.js']), new Set(['dsh-maintain']))
  assert.deepEqual(parseChangedPackages(['packages/a/b/c.test.mjs']), new Set(['a']))
})

test('missingBridgeDeps_root 声明依赖缺失_逐项列出', t => {
  const root = tempDir(t, 'agg-bridge-')
  writeFileSync(join(root, 'package.json'), JSON.stringify({dependencies: {'@deepseek-ai/schemastery': '3.18.4', zod: '4.5.4'}}))
  mkdirSync(join(root, 'node_modules', '@deepseek-ai', 'schemastery'), {recursive: true})
  assert.deepEqual(missingBridgeDeps(root), ['zod'])
})

test('missingBridgeDeps_全部在场_空数组', t => {
  const root = tempDir(t, 'agg-bridge-ok-')
  writeFileSync(join(root, 'package.json'), JSON.stringify({dependencies: {'@deepseek-ai/schemastery': '3.18.4'}}))
  mkdirSync(join(root, 'node_modules', '@deepseek-ai', 'schemastery'), {recursive: true})
  assert.deepEqual(missingBridgeDeps(root), [])
})

test('missingBridgeDeps_无声明依赖_空数组', t => {
  const root = tempDir(t, 'agg-bridge-empty-')
  writeFileSync(join(root, 'package.json'), JSON.stringify({private: true}))
  assert.deepEqual(missingBridgeDeps(root), [])
})
