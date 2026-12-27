import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { windowsScriptOf } from '../src/lib/targets.mjs'
import { initStep } from '../src/lib/project-init.mjs'

const windows = process.platform === 'win32'
const cacheKey = 'a'.repeat(64)
const input = (policy = 'auto', options = {}) => ({
  plan: { kind: 'node', cacheKey, strategy: 'local', init: { policy, command: 'node install.cjs', watch: ['package.json'] }, ...options },
  target: { type: 'local' },
})

async function project(t) {
  const root = await mkdtemp(join(tmpdir(), 'rd-init-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  const path = name => join(root, name)
  const write = (name, text) => writeFile(path(name), text)
  const read = name => readFile(path(name), 'utf8')
  const run = async (request = input(), exit = 0) => {
    const { command } = initStep(request)
    const batch = windows && request.target.type === 'local'
    if (batch) await write('run.cmd', windowsScriptOf(command))
    const result = batch
      ? spawnSync('cmd', ['/d', '/s', '/c', path('run.cmd')], { cwd: root, encoding: 'utf8', timeout: 15000 })
      : spawnSync('sh', ['-c', command], { cwd: root, encoding: 'utf8', timeout: 15000 })
    assert.equal(result.status, exit, result.error?.message ?? result.stderr + result.stdout)
    return result
  }
  await write('package.json', '{}')
  await write('install.cjs', `const fs = require('node:fs')
    fs.appendFileSync('runs', 'x')
    fs.mkdirSync('node_modules', { recursive: true })
    if (fs.existsSync('fail')) process.exit(7)`)
  return { path, write, read, run }
}

test('P7：禁用、未请求的手动初始化和空命令均不产生脚本', () => {
  assert.equal(initStep(input('off', { force: true })), null)
  assert.equal(initStep(input('manual')), null)
  assert.equal(initStep(input('auto', { init: { policy: 'always', command: '   ', watch: [] } })), null)
  assert.equal(initStep(input('auto', { init: null })), null)
})

function shared(policy, options) {
  const request = input(policy, { strategy: 'shared', ...options })
  request.target.type = 'docker-wsl'
  return request
}

test('P2/P5：目标按内容复用安装结果，改入口不重装，改监听内容或丢失依赖则重做', async t => {
  const { run, write, read, path } = await project(t)
  await run(shared())
  await write('index.js', 'console.log(2)')
  await run(shared())
  assert.equal(await read('runs'), 'x')
  await write('package.json', '{"version":"1"}')
  await run(shared())
  assert.equal(await read('runs'), 'xx')
  await rm(path('node_modules'), { recursive: true })
  await run(shared())
  assert.equal(await read('runs'), 'xxx')
})

test('P5：共享目录有宿主或另一身份的依赖，即使强制也不允许安装器覆盖', async t => {
  const { run, path, write, read } = await project(t)
  await mkdir(path('node_modules'))
  await write('node_modules/host', 'keep')
  for (const key of ['', 'b'.repeat(64) + ':pending']) {
    if (key) await write('node_modules/.dsh-rd-init', key)
    const result = await run(shared('auto', { force: true }), 1)
    assert.match(result.stderr, /node_modules/)
    assert.equal(existsSync(path('runs')), false)
    assert.equal(await read('node_modules/host'), 'keep')
  }
})

async function interrupt({ path, read }) {
  const request = shared()
  request.plan.init.command = '[ "$PPID" = "$testWrapper" ] && mkdir -p node_modules && rm -f node_modules/.dsh-rd-init && printf partial > node_modules/item && kill -9 "$testWrapper"'
  const script = 'export testWrapper=$$; ' + initStep(request).command
  const interrupted = spawnSync('sh', ['-c', script], { cwd: path('.'), timeout: 15000 })
  assert.equal(interrupted.error, undefined)
  assert.notEqual(interrupted.status, 0)
  assert.equal(await read('node_modules/item'), 'partial')
}

test('P5：安装清空目录内标记并中断后，仅原配置可在同一目录重试', async t => {
  const { run, path, read } = await project(t)
  await interrupt({ path, read })
  await run(shared('auto', { cacheKey: 'b'.repeat(64) }), 1)
  await rename(path('node_modules'), path('original'))
  await mkdir(path('node_modules'))
  await run(shared(), 1)
  assert.equal(existsSync(path('runs')), false)
  await rm(path('node_modules'), { recursive: true })
  await rename(path('original'), path('node_modules'))
  await run(shared())
  await run(shared())
  assert.equal(await read('runs'), 'x')
  await rm(path('node_modules/.dsh-rd-init'))
  await run(shared(), 1)
})

test('P5：中断后的依赖目录整体移走，原配置可以从空目录重建', async t => {
  const { run, path, read } = await project(t)
  await interrupt({ path, read })
  await rename(path('node_modules'), path('partial'))
  await run(shared())
  assert.equal(await read('runs'), 'x')
  assert.equal(await read('partial/item'), 'partial')
})

test('P7：本机自动模式按身份复用，强制执行失败后不能复用上次成功状态', async t => {
  const { run, write, read, path } = await project(t)
  await run()
  await run()
  assert.equal(await read('runs'), 'x')
  await run(input('auto', { cacheKey: 'b'.repeat(64) }))
  await run()
  assert.equal(await read('runs'), 'xxx')
  await write('fail', '')
  await run(input('auto', { force: true }), 7)
  await rm(path('fail'))
  await run()
  await run()
  assert.equal(await read('runs'), 'xxxxx')
})

function python(policy = 'auto', force = false) {
  return shared(policy, { kind: 'python', force, init: {
    policy, command: `mkdir -p .venv/bin && printf '#!/bin/sh\\nprintf x >> runs\\n' > .venv/bin/python && chmod +x .venv/bin/python && .venv/bin/python`, watch: ['requirements.txt'],
  } })
}

test('P3：Python 在项目虚拟环境中复用，解释器丢失或依赖变化即重做，手动仅返回解释器', async t => {
  const { run, read, write, path } = await project(t)
  assert.equal(initStep(python()).python, '.venv/bin/python')
  assert.deepEqual(initStep(python('manual')), { command: '', python: '.venv/bin/python' })
  await run(python())
  await run(python())
  assert.equal(await read('runs'), 'x')
  await rm(path('.venv/bin/python'))
  await run(python())
  assert.equal(await read('runs'), 'xx')
  await write('requirements.txt', '')
  await run(python())
  assert.equal(await read('runs'), 'xxx')
})

test('P7：自定义命令无标准依赖目录也按内容复用，每次、单次强制和命令变化均会执行', async t => {
  const { run, read, write } = await project(t)
  const custom = (policy, force = false, command = 'printf x >> runs') => ({
    ...shared(policy, { force, kind: 'custom', init: { policy, command, watch: ["ab' $(touch injected)"] } }),
    target: { type: 'wsl-bare' },
  })
  await write("ab' $(touch injected)", '')
  await run(custom('auto'))
  await run(custom('auto'))
  assert.equal(await read('runs'), 'x')
  await run(custom('auto', false, 'printf y >> runs'))
  await run(custom('manual', true))
  await run(custom('always'))
  await run(custom('always'))
  assert.equal(await read('runs'), 'xyxxx')
  await assert.rejects(read('injected'), { code: 'ENOENT' })
})

test('P6：拒绝越界、替换成链接的监听目录和依赖目录，不触发命令', async t => {
  const { run, path } = await project(t)
  const request = shared()
  request.plan.init.watch = ['../package.json']
  assert.throws(() => initStep(request))
  request.plan.init.watch = ['linked/package.json']
  const link = name => symlink(path('.'), path(name), windows ? 'junction' : 'dir')
  await link('linked')
  await run(request, 1)
  await link('node_modules')
  await run(shared(), 1)
  assert.equal(existsSync(path('runs')), false)
})

test('P6：本机拒绝监听目录中的联接点，不执行初始化', async t => {
  const { run, path } = await project(t)
  const request = input()
  request.plan.init.watch = ['linked/package.json']
  await symlink(path('.'), path('linked'), windows ? 'junction' : 'dir')
  await run(request, 1)
  assert.equal(existsSync(path('runs')), false)
})

const stamp = new URL('../src/lib/project-init-stamp.mjs', import.meta.url)
test('P7：导入 Windows 初始化工具不会执行入口或更改退出状态', async t => {
  const { path } = await project(t)
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `await import('${stamp.href}')`], { cwd: path('.'), encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
})

if (windows) test('P7：Windows 检查工具加载异常的退出码不能被当成安装请求', async t => {
  const { path, write } = await project(t)
  const script = windowsScriptOf(initStep(input()).command).replaceAll('project-init-stamp.mjs', 'missing-stamp.mjs')
  await write('run.cmd', script)
  const result = spawnSync('cmd', ['/d', '/s', '/c', path('run.cmd')], { cwd: path('.'), encoding: 'utf8' })
  assert.equal(result.status, 1, result.stderr)
  assert.equal(existsSync(path('runs')), false)
})
