import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

const npmStub = String.raw`
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
const [cmd, ...args] = process.argv.slice(2)
const state = JSON.parse(readFileSync(process.env.REGISTRY_FILE, 'utf8'))
const manifest = ['view', 'whoami'].includes(cmd) ? null : JSON.parse(readFileSync('package.json', 'utf8'))
const name = cmd === 'view' ? args[0] : cmd === 'whoami' ? 'whoami' : manifest.name
const gitOutput = args => execFileSync('git', args, { encoding: 'utf8' }).trim()
const commit = cmd === 'pack' ? gitOutput(['rev-parse', 'HEAD']) : undefined
const tags = cmd === 'publish' ? gitOutput(['tag', '--list']).split('\n').filter(Boolean) : undefined
appendFileSync(process.env.EVENTS_FILE, JSON.stringify({ cmd, name, args, commit, tags }) + '\n')
const readback = cmd === 'view' && state[name] && process.env.FAIL_AT === 'readback:' + name
if (readback || process.env.FAIL_AT === cmd + ':' + name) {
  console.error('fixture-failure-detail ' + cmd + ' ' + name)
  process.exit(1)
}
switch (cmd) {
  case 'view':
    if (!state[name]) { console.error('E404'); process.exit(1) }
    console.log(state[name]); break
  case 'whoami':
    if (process.env.LOGIN_FAIL === '1') { console.error('npm ERR! code ENEEDAUTH'); process.exit(1) }
    console.log('fixture-user'); break
  case 'test': execFileSync(process.execPath, ['test.mjs'], { stdio: 'inherit', env: { ...process.env, FIXTURE_PKG_NAME: name } }); break
  case 'version': {
    const [major, minor, patch] = manifest.version.split('.').map(Number)
    manifest.version = args[0] === 'major' ? [major + 1, 0, 0].join('.')
      : args[0] === 'minor' ? [major, minor + 1, 0].join('.') : [major, minor, patch + 1].join('.')
    writeFileSync('package.json', JSON.stringify(manifest, null, 2) + '\n')
    console.log('v' + manifest.version); break
  }
  case 'pack': {
    const dest = args[args.indexOf('--pack-destination') + 1]
    const filename = name.replace('@', '').replace('/', '-') + '-' + manifest.version + '.tgz'
    mkdirSync(join(dest, 'package'), { recursive: true })
    copyFileSync('package.json', join(dest, 'package', 'package.json'))
    execFileSync('tar', ['-czf', join(dest, filename), '-C', dest, 'package'])
    console.log(filename); break
  }
  case 'publish': {
    const packed = JSON.parse(execFileSync('tar', ['-xOzf', args[0], 'package/package.json'], { encoding: 'utf8' }))
    if (state[packed.name] === packed.version) throw Error('重复发布 ' + packed.name)
    state[packed.name] = packed.version
    writeFileSync(process.env.REGISTRY_FILE, JSON.stringify(state)); break
  }
  default: throw Error('未识别的 npm 命令 ' + cmd)
}
`

function fixture(t, packages = { probe: {} }, testBody = '') {
  const dir = mkdtempSync(join(tmpdir(), 'publish batch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'repo')
  const bin = join(dir, 'bin')
  const temp = join(dir, 'tmp')
  for (const path of [join(root, 'scripts'), bin, temp]) mkdirSync(path, { recursive: true })
  const eventsFile = join(dir, 'events.jsonl')
  const registryFile = join(dir, 'registry.json')
  writeFileSync(eventsFile, '')
  writeFileSync(registryFile, '{}')
  writeFileSync(join(bin, 'npm-stub.mjs'), npmStub)
  if (process.platform === 'win32') {
    writeFileSync(join(bin, 'npm.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0npm-stub.mjs" %*\r\n`)
  } else {
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\nexec node "$(dirname "$0")/npm-stub.mjs" "$@"\n', { mode: 0o755 })
  }
  for (const [shortName, props] of Object.entries(packages)) {
    const pkgDir = join(root, 'packages', shortName)
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'test.mjs'), testBody)
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
      name: `@example/${shortName}`, version: '1.0.0', scripts: { test: 'node test.mjs' }, ...props,
    }))
  }
  copyFileSync(new URL('../scripts/publish.mjs', import.meta.url), join(root, 'scripts', 'publish.mjs'))
  for (const [file, cmd] of [['check-common-tools', 'common'], ['aggregate-tests', 'aggregate']]) {
    writeFileSync(join(root, 'scripts', `${file}.mjs`), `import { appendFileSync } from 'node:fs'; appendFileSync(process.env.EVENTS_FILE, JSON.stringify({cmd: '${cmd}', args: process.argv.slice(2)}) + '\\n')`)
  }
  // Git hook 运行时会导出 GIT_DIR/GIT_INDEX_FILE，夹具不得沿用调用者的仓库或索引。
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|PATH$)/i.test(key)))
  const env = { ...inherited, TEMP: temp, TMP: temp, TMPDIR: temp, EVENTS_FILE: eventsFile, REGISTRY_FILE: registryFile,
    npm_config_offline: 'true', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(dir, 'empty.gitconfig') }
  // Git Bash 的 GNU tar 把 Windows 盘符解析为远端机器，夹具使用系统原生 tar。
  const nativeBins = process.platform === 'win32' ? [join(process.env.SystemRoot, 'System32')] : []
  env.PATH = [bin, ...nativeBins, process.env.PATH].join(delimiter)
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trimEnd()
  git('init', '-q')
  git('config', 'user.name', 'fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  git('add', '.')
  git('commit', '-qm', 'fixture')
  return {
    root, git,
    setRegistry: data => writeFileSync(registryFile, JSON.stringify(data)),
    registry: () => JSON.parse(readFileSync(registryFile, 'utf8')),
    events: () => readFileSync(eventsFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)),
    run(args, failAt = '', extraEnv = {}) {
      const r = spawnSync(process.execPath, [join(root, 'scripts', 'publish.mjs'), ...args], {
        cwd: root, env: { ...env, FAIL_AT: failAt, ...extraEnv }, encoding: 'utf8',
      })
      if (r.error) throw r.error
      return r
    },
  }
}

const consumerAndLibrary = {
  app: { dependencies: { '@example/lib': '^1.0.0' } },
  lib: {},
}

function names(events, cmd) {
  return events.filter(event => event.cmd === cmd).map(event => event.name)
}

const sortedPair = ['@example/app', '@example/lib']
for (const all of [true, false]) {
  test(`${all ? 'all' : '多位置参数'} 须在首次 publish 前完成所有 test 和 pack，最后一次 publish 后才回读`, t => {
    // 范围内 app 依赖 lib；显式范围另有一个目录内依赖 outside，必须留在范围之外。
    const dirs = all ? ['lib', 'app', 'docs', 'tools', 'client', 'ui', 'theme', 'site'] : ['lib', 'app']
    const expectedOrder = dirs.map(dir => `@example/${dir}`)
    const packages = Object.fromEntries(dirs.map((dir, i) => [dir, i === 0 ? {} : { dependencies: { [expectedOrder[i - 1]]: '^1.0.0' } }]))
    if (!all) {
      packages.lib.dependencies = { '@example/outside': '^1.0.0' }
      packages.outside = {}
    }
    const f = fixture(t, packages)
    const r = f.run(all ? ['all'] : ['app', 'lib', 'app'])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    const events = f.events()
    assert.equal(events[0].cmd, 'whoami', '登录态预检必须早于所有版本查询与准备动作')
    assert.match(r.stdout, /npm 登录身份: fixture-user/)
    const firstPublish = events.findIndex(e => e.cmd === 'publish')
    const lastPublish = events.findLastIndex(e => e.cmd === 'publish')
    assert.deepEqual(names(events, 'publish'), expectedOrder)
    const before = events.slice(0, firstPublish)
    const selected = [...expectedOrder].sort()
    for (const cmd of ['view', 'test', 'pack']) assert.deepEqual(names(before, cmd).sort(), selected, cmd)
    assert.deepEqual(events.slice(firstPublish, lastPublish + 1).map(e => e.cmd), expectedOrder.map(() => 'publish'))
    assert.deepEqual(names(events.slice(lastPublish + 1), 'view').sort(), selected)
    assert.deepEqual(events.filter(e => e.cmd === 'aggregate').map(e => e.args), all ? [['--rounds', '1']] : [])
    assert.ok(!events.some(e => e.name === '@example/outside'))
  })
}

for (const stream of ['stdout', 'stderr']) {
  test(`all 聚合门失败时透传 ${stream} 明细并阻止发布`, t => {
    const f = fixture(t)
    writeFileSync(join(f.root, 'scripts', 'aggregate-tests.mjs'), `process.${stream}.write('fixture-failure-detail\\n'); process.exit(1)`)
    const r = f.run(['all'])
    assert.equal(r.status, 1)
    assert.match(r[stream], /fixture-failure-detail/)
    assert.match(r.stderr, /聚合测试未通过/)
    assert.deepEqual(f.events().map(e => e.cmd), ['whoami', 'common'])
  })
}

test('单包测试失败透传明细且不调用全仓门', t => {
  const f = fixture(t)
  const r = f.run(['probe'], 'test:@example/probe')
  assert.equal(r.status, 1)
  assert.match(r.stdout + r.stderr, /fixture-failure-detail test @example\/probe/)
  assert.match(r.stderr, /测试未通过/)
  assert.deepEqual(f.events().map(e => e.cmd), ['whoami', 'common', 'view', 'test'])
})

test('多包独立测试真实并发重叠，不再串行等待', t => {
  const overlapBody = [
    "import { appendFileSync } from 'node:fs'",
    "appendFileSync(process.env.EVENTS_FILE, JSON.stringify({ cmd: 'active', name: process.env.FIXTURE_PKG_NAME, at: Date.now() }) + '\\n')",
    // Atomics.wait 三参为期望值,必须写 (buf, 0, 0, 时长) 才是真实睡眠
    'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000)',
    "appendFileSync(process.env.EVENTS_FILE, JSON.stringify({ cmd: 'done', name: process.env.FIXTURE_PKG_NAME, at: Date.now() }) + '\\n')",
  ].join('\n')
  const f = fixture(t, { first: {}, second: {} }, overlapBody)
  const r = f.run(['first', 'second'])
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const marks = f.events().filter(e => e.cmd === 'active' || e.cmd === 'done')
  // 墙钟时刻:后启动者的 active 必须早于先启动者的 done,证明测试区间真实重叠而非排队
  const laterStart = Math.max(...marks.filter(e => e.cmd === 'active').map(e => e.at))
  const earlierDone = Math.min(...marks.filter(e => e.cmd === 'done').map(e => e.at))
  assert.ok(laterStart !== undefined && earlierDone !== undefined && laterStart < earlierDone,
    `两包测试区间须重叠,实际事件序列: ${marks.map(e => `${e.cmd} ${e.name}@${e.at}`).join(' | ')}`)
})

test('并发包测试的 stdio 走 pipe 且输出按行带包名转发', t => {
  // 契约:publish 与子包测试之间必须是 pipe,输出由 publish 加包名前缀转发。
  // 背景:真终端下 inherit 会把 TTY 句柄传给并发的子包,经 stdio 协议通信的孙进程(esbuild 服务)
  // 与父进程互相空等,整批发版挂起。夹具的 stdout 本身是 pipe,inherit 下去不会复现该死锁,
  // 所以这里锁的是可观测契约而非死锁本身
  const esbuildPath = createRequire(import.meta.url).resolve('esbuild')
  const body = [
    `import { createRequire } from 'node:module'`,
    `const esbuild = createRequire(import.meta.url)(${JSON.stringify(esbuildPath)})`,
    `await esbuild.build({ stdin: { contents: 'export const x = 1' }, write: false })`,
    `console.log('esbuild-ok')`,
    `process.stdout.write('no-newline-tail')`,
  ].join('\n')
  const f = fixture(t, { first: {}, second: {} }, body)
  const r = f.run(['first', 'second'])
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout + r.stderr, /first esbuild-ok/)
  assert.match(r.stdout + r.stderr, /second esbuild-ok/)
  // 残行在流结束时补发,不丢尾部输出
  assert.match(r.stdout + r.stderr, /first no-newline-tail/)
})

test('任一包测试失败时等待其余在途测试完成后零上传并标明失败包', t => {
  // 库包的测试要真跑一段时间再写完成标记:被放弃的测试进程不会留下标记,
  // 这样「首败即退、不等在途」的实现会让本用例变红
  const slowLibraryBody = [
    "import { appendFileSync } from 'node:fs'",
    "if (process.env.FIXTURE_PKG_NAME === '@example/lib') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000)",
    "appendFileSync(process.env.EVENTS_FILE, JSON.stringify({ cmd: 'test-finished', name: process.env.FIXTURE_PKG_NAME }) + '\\n')",
  ].join('\n')
  const f = fixture(t, consumerAndLibrary, slowLibraryBody)
  const r = f.run(['app', 'lib'], 'test:@example/app')
  assert.equal(r.status, 1)
  const output = r.stdout + r.stderr
  assert.match(output, /fixture-failure-detail test @example\/app/)
  assert.match(r.stderr, /测试失败的包.*@example\/app/)
  const events = f.events()
  // 断言完成标记而非启动标记:启动标记在测试体执行前就落盘,放弃在途的实现也能留下它
  assert.deepEqual(names(events, 'test-finished'), ['@example/lib'], '失败包之外的在途测试须跑完而非放弃')
  assert.deepEqual(names(events, 'version'), [], '测试失败不得进入版本升位')
  assert.deepEqual(names(events, 'pack'), [], '测试失败不得打包')
  assert.deepEqual(names(events, 'publish'), [], '测试失败不得上传')
  assert.deepEqual(f.registry(), {})
  assert.equal(f.git('tag', '--list'), '')
})

test('并行测试进程剥离 NODE_TEST_CONTEXT,子包测试不被测试运行器环境误伤', t => {
  const ctxBody = [
    "import { appendFileSync } from 'node:fs'",
    // 模拟 node:test 递归检测:残留标记时包测试按被误判处理,直接失败
    'if (process.env.NODE_TEST_CONTEXT) process.exit(1)',
    "appendFileSync(process.env.EVENTS_FILE, JSON.stringify({ cmd: 'pkg-test-ctx', value: process.env.NODE_TEST_CONTEXT ?? '' }) + '\\n')",
  ].join('\n')
  const f = fixture(t, { first: {}, second: {} }, ctxBody)
  // publish 进程继承测试运行器的上下文标记,与从 node:test 环境启动发布同构
  const r = f.run(['first', 'second'], '', { NODE_TEST_CONTEXT: 'child-v8' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const events = f.events()
  assert.deepEqual(names(events, 'test').sort(), ['@example/first', '@example/second'], '两包测试都必须真实执行')
  const ctxValues = events.filter(e => e.cmd === 'pkg-test-ctx').map(e => e.value)
  assert.deepEqual(ctxValues.sort(), ['', ''], '子包测试进程必须看不到 NODE_TEST_CONTEXT')
})

for (const testScript of [undefined, '', '   ']) {
  test(`单包缺少有效 test script 时拒绝发布 (${JSON.stringify(testScript)})`, t => {
    const f = fixture(t, { probe: { scripts: testScript === undefined ? undefined : { test: testScript } } })
    const r = f.run(['probe'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /未定义有效 test script.*拒绝无目标测试发版/)
    assert.deepEqual(f.events().map(e => e.cmd), ['whoami', 'common', 'view'])
  })
}

test('all 在聚合门之后只测试有脚本的包，仍发布无脚本包', t => {
  const f = fixture(t, { probe: {}, data: { scripts: undefined } })
  const r = f.run(['all'])
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const events = f.events()
  assert.deepEqual(events.slice(0, 3).map(e => e.cmd), ['whoami', 'common', 'aggregate'])
  assert.deepEqual(names(events, 'test'), ['@example/probe'])
  assert.deepEqual(names(events, 'publish').sort(), ['@example/data', '@example/probe'])
})

for (const [targets, diagnostic] of [
  [['all', 'probe'], /all/i], [['probe', 'all'], /all/i], [['probe', 'unknown'], /unknown/],
]) {
  test(`非法目标 ${targets.join(' ')} 在副作用前失败`, t => {
    const f = fixture(t)
    const head = f.git('rev-parse', 'HEAD')
    const r = f.run([...targets, '--bump', 'patch'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, diagnostic)
    assert.deepEqual(f.events(), [])
    assert.equal(f.git('rev-parse', 'HEAD'), head)
    assert.equal(f.git('status', '--porcelain'), '')
    assert.equal(f.git('tag', '--list'), '')
  })
}

test('两个目标目录映射同一 npm 包名时，在任何门或 npm 调用前拒绝', t => {
  const name = '@example/shared'
  const f = fixture(t, { first: { name }, second: { name } })
  const r = f.run(['first', 'second'])
  assert.deepEqual(f.events(), [], '重复包名必须在执行检查门和 npm 前被发现')
  assert.equal(r.status, 1)
  assert.ok(r.stderr.includes(name), r.stderr)
})

test('dsh-common-tools 从 0.5.3 升 minor 后公共依赖门失败，整批零上传', t => {
  const name = '@mzzsfy/dsh-common-tools'
  const f = fixture(t, { app: { dependencies: { [name]: '^0.5.0' } }, 'dsh-common-tools': { name, version: '0.5.3' } })
  f.setRegistry({ [name]: '0.5.3' })
  const src = join(f.root, 'packages', 'dsh-common-tools', 'src')
  mkdirSync(src)
  writeFileSync(join(src, 'client.js'), "const VERSION = '0.5.3'\n")
  writeFileSync(join(src, 'host.js'), "const PKG_VERSION = '0.5.3'\n")
  writeFileSync(join(f.root, 'scripts', 'check-common-tools.mjs'), `
    import { appendFileSync, readFileSync } from 'node:fs'
    const { version } = JSON.parse(readFileSync('packages/dsh-common-tools/package.json', 'utf8'))
    appendFileSync(process.env.EVENTS_FILE, JSON.stringify({ cmd: 'common', version }) + '\\n')
    if (version === '0.6.0') { console.error('fixture-incompatible-common-tools 0.6.0'); process.exit(1) }
  `)
  f.git('add', 'packages/dsh-common-tools/src', 'scripts/check-common-tools.mjs')
  f.git('commit', '-qm', 'common-tools release fixture')
  const r = f.run(['app', 'dsh-common-tools', '--bump', 'minor'])
  const events = f.events()
  assert.deepEqual(names(events, 'publish'), [], '升位后公共依赖不匹配，不得上传任何包')
  assert.equal(r.status, 1)
  assert.match(r.stderr, /fixture-incompatible-common-tools 0\.6\.0/)
  assert.ok(events.some(e => e.cmd === 'common' && e.version === '0.6.0'))
  assert.deepEqual(f.registry(), { [name]: '0.5.3' })
})

test('后包准备的 pack 失败时全批零发布', t => {
  const f = fixture(t, consumerAndLibrary)
  const r = f.run(['all'], 'pack:@example/app')
  assert.equal(r.status, 1)
  assert.match(r.stderr, /fixture-failure-detail pack @example\/app/)
  const events = f.events()
  assert.deepEqual(names(events, 'pack'), ['@example/lib', '@example/app'])
  assert.deepEqual(names(events, 'publish'), [])
  assert.deepEqual(f.registry(), {})
  assert.equal(f.git('tag', '--list'), '')
})

test('指定多个包时后包缺少有效测试，零发布', t => {
  const f = fixture(t, { ...consumerAndLibrary, app: { ...consumerAndLibrary.app, scripts: { test: ' ' } } })
  const r = f.run(['app', 'lib'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /@example\/app.*test script/)
  const events = f.events()
  assert.deepEqual(names(events, 'aggregate'), [])
  assert.deepEqual(names(events, 'publish'), [])
})

test('中途 publish 失败时已有准确源码 tag，原范围去掉 --bump 只续发剩余版本', t => {
  const f = fixture(t, { ...consumerAndLibrary, final: { dependencies: { '@example/app': '^1.0.0' } } })
  const targets = ['final', 'app', 'lib']
  const baseline = { '@example/lib': '1.0.0', '@example/app': '1.0.0', '@example/final': '1.0.0' }
  f.setRegistry(baseline)
  for (const dir of targets) f.git('tag', `@example-${dir}-v1.0.0`)
  const first = f.run([...targets, '--bump', 'patch'], 'publish:@example/app')
  assert.equal(first.status, 1)
  assert.match(first.stdout + first.stderr, /fixture-failure-detail publish @example\/app/)
  const events = f.events()
  const expectedOrder = ['@example/lib', '@example/app', '@example/final']
  assert.deepEqual(names(events, 'version'), expectedOrder)
  assert.deepEqual(names(events, 'pack'), expectedOrder)
  assert.deepEqual(names(events, 'publish'), ['@example/lib', '@example/app'])
  assert.deepEqual(f.registry(), { ...baseline, '@example/lib': '1.0.1' })
  const [lib, app] = events.filter(e => e.cmd === 'publish')
  const libTag = '@example-lib-v1.0.1'
  assert.ok(app.tags.includes(libTag), '第二包开始认证前，首包必须已有本地 tag')
  assert.equal(f.git('tag', '--list', '*-v1.0.1'), libTag)
  const libRecord = JSON.parse(readFileSync(join(dirname(lib.args[0]), 'release.json'), 'utf8'))
  const libPack = events.find(e => e.cmd === 'pack' && e.name === '@example/lib')
  assert.equal(libRecord.commit, libPack.commit)
  assert.equal(f.git('rev-parse', libTag), libPack.commit)
  assert.equal(JSON.parse(f.git('show', `${libTag}:packages/lib/package.json`)).version, '1.0.1')
  const headAfterPreparation = f.git('rev-parse', 'HEAD')
  assert.notEqual(libPack.commit, headAfterPreparation, '后两包版本提交已推进 HEAD')

  const retried = f.run(targets)
  assert.equal(retried.status, 0, retried.stdout + retried.stderr)
  assert.match(retried.stdout, /SKIP\s+@example\/lib@1\.0\.1/)
  const retryEvents = f.events().slice(events.length)
  assert.deepEqual(names(retryEvents, 'version'), [])
  assert.deepEqual(names(retryEvents, 'pack'), ['@example/app', '@example/final'])
  assert.deepEqual(names(retryEvents, 'publish'), ['@example/app', '@example/final'])
  assert.deepEqual(f.registry(), { '@example/lib': '1.0.1', '@example/app': '1.0.1', '@example/final': '1.0.1' })
  assert.equal(f.git('rev-parse', 'HEAD'), headAfterPreparation)
  assert.equal(f.git('rev-parse', libTag), libPack.commit)
  assert.equal(f.git('tag', '--list', '*-v1.0.1').split('\n').length, 3)
})

for (const online of ['1.0.0', null]) {
  test(`待发版本已有 tag 且 registry 仍返回 ${online ?? 'E404'} 时拒绝再次上传`, t => {
    const f = fixture(t, { probe: { version: '1.0.1' } })
    f.git('tag', '@example-probe-v1.0.1')
    if (online) f.setRegistry({ '@example/probe': online })
    const r = f.run(['probe'])
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.match(r.stderr, /tag/)
    assert.deepEqual(names(f.events(), 'publish'), [])
    assert.deepEqual(f.registry(), online ? { '@example/probe': online } : {})
  })
}

test('发布后一个包的回读失败，整批仍有准确 tag 和成功状态', t => {
  const f = fixture(t, consumerAndLibrary)
  const r = f.run(['app', 'lib'], 'readback:@example/lib')
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const events = f.events()
  const afterPublish = events.slice(events.findLastIndex(e => e.cmd === 'publish') + 1)
  assert.deepEqual(names(afterPublish, 'view').sort(), sortedPair)
  for (const pack of events.filter(e => e.cmd === 'pack')) {
    const tag = `${pack.name.replace('/', '-')}-v1.0.0`
    assert.equal(f.git('rev-parse', tag), pack.commit)
  }
  assert.deepEqual(f.registry(), { '@example/lib': '1.0.0', '@example/app': '1.0.0' })
})

test('包测试改写已跟踪源码时中止，改动不打包也不混入版本提交', t => {
  const f = fixture(t)
  f.setRegistry({ '@example/probe': '1.0.0' })
  const pkgDir = join(f.root, 'packages', 'probe')
  writeFileSync(join(pkgDir, 'source.mjs'), 'export const value = 1\n')
  writeFileSync(join(pkgDir, 'test.mjs'), "import { writeFileSync } from 'node:fs'; writeFileSync('source.mjs', 'export const value = 2\\n')")
  f.git('add', 'packages/probe')
  f.git('commit', '-qm', 'tracked source and modifying test')
  const r = f.run(['probe', '--bump', 'patch'])
  assert.equal(r.status, 1, r.stdout + r.stderr)
  const events = f.events()
  assert.deepEqual(names(events, 'test'), ['@example/probe'])
  assert.deepEqual(names(events, 'pack'), [])
  assert.deepEqual(names(events, 'publish'), [])
  assert.equal(f.git('show', 'HEAD:packages/probe/source.mjs'), 'export const value = 1')
  assert.match(f.git('status', '--porcelain'), /M packages\/probe\/source\.mjs/)
})

test('--bump 版本提交限定包目录，保留预暂存无关改动', t => {
  const f = fixture(t)
  f.setRegistry({ '@example/probe': '1.0.0' })
  writeFileSync(join(f.root, 'unrelated.txt'), 'must stay staged\n')
  f.git('add', 'unrelated.txt')
  const r = f.run(['probe', '--bump', 'patch', '--skip-test'], 'pack:@example/probe')
  assert.equal(r.status, 1)
  assert.match(r.stderr, /npm pack 失败/)
  assert.deepEqual(f.git('log', '-1', '--name-only', '--format=%s').split(/\r?\n/).filter(Boolean), [
    'chore(probe): 发版版本号 1.0.1', 'packages/probe/package.json',
  ])
  assert.match(f.git('status', '--porcelain'), /^A  unrelated\.txt$/m)
  assert.equal(JSON.parse(f.git('show', 'HEAD:packages/probe/package.json')).version, '1.0.1')
  assert.deepEqual(f.events().map(e => e.cmd), ['whoami', 'common', 'view', 'version', 'pack'])
})

test('未登录或凭据失效时登录预检中止,不进入任何准备动作', t => {
  const f = fixture(t)
  const head = f.git('rev-parse', 'HEAD')
  const r = f.run(['probe'], '', { LOGIN_FAIL: '1' })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /npm 登录态检查失败/)
  assert.deepEqual(f.events().map(e => e.cmd), ['whoami'])
  assert.equal(f.git('rev-parse', 'HEAD'), head)
  assert.equal(f.git('status', '--porcelain'), '')
  assert.equal(f.git('tag', '--list'), '')
})

test('dry-run 同样先执行登录预检', t => {
  const f = fixture(t)
  const failed = f.run(['probe', '--dry-run'], '', { LOGIN_FAIL: '1' })
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /npm 登录态检查失败/)
  assert.deepEqual(f.events().map(e => e.cmd), ['whoami'])
  const f2 = fixture(t)
  const ok = f2.run(['probe', '--dry-run'])
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  assert.deepEqual(f2.events().map(e => e.cmd), ['whoami', 'view'])
})

for (const { title, args, packages, planned, report, absent } of [
  { title: '单包缺少 test script 时提示正式发布会拒绝', args: ['probe'], packages: { probe: { scripts: undefined } },
    planned: ['@example/probe'], report: /缺少有效 test script.*正式发布会拒绝/ },
  { title: '单包只展示该包测试', args: ['probe'], planned: ['@example/probe'], report: /npm test\(cwd:/, absent: /aggregate-tests\.mjs/ },
  { title: 'all 展示聚合门和逐包测试', args: ['all'], planned: ['@example/probe'], report: /将先运行.*aggregate-tests\.mjs[\s\S]*npm test\(cwd:/ },
  { title: 'all 加 --skip-test 明确报告跳过测试', args: ['all', '--skip-test'], planned: ['@example/probe'],
    report: /--skip-test 将跳过全仓聚合门和目标包测试/, absent: /将先运行.*aggregate-tests/ },
  { title: '多包预演统一升位', args: ['app', 'lib'], packages: consumerAndLibrary, planned: ['@example/lib', '@example/app'],
    report: /@example\/lib@1\.0\.1[\s\S]*@example\/app@1\.0\.1/, absent: /aggregate-tests\.mjs/ },
]) {
  test(`dry-run ${title}，无发布或版本改动`, t => {
    const f = fixture(t, packages)
    f.setRegistry(Object.fromEntries(planned.map(name => [name, '1.0.0'])))
    const head = f.git('rev-parse', 'HEAD')
    const r = f.run([...args, '--dry-run', '--bump', 'patch'])
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, report)
    if (absent) assert.doesNotMatch(r.stdout, absent)
    assert.deepEqual(f.events().map(e => [e.cmd, e.name]), [['whoami', 'whoami'], ...planned.map(name => ['view', name])])
    assert.equal(f.git('rev-parse', 'HEAD'), head)
    assert.equal(f.git('status', '--porcelain'), '')
    assert.equal(f.git('tag', '--list'), '')
  })
}
