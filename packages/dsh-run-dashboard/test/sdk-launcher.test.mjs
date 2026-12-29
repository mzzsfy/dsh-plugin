// Windows SDK 启动器:模板命令的固定安装解析与批处理调用物化。
// 批处理路径与参数经环境变量交给物化脚本,cmd 只解析脚本里的 "%VAR%" 引用;
// 双引号/换行在入口拒绝,不进入任何命令拼接。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { localSdkProgram, sdkInvocation, windowsProjectTool } from '../src/lib/sdk-launcher.mjs'

const WINDOWS = process.platform === 'win32'
const temp = (prefix) => mkdtempSync(join(tmpdir(), prefix))
const cleanup = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })

test('localSdkProgram:不含路径的模板命令只在 binDir 下解析', () => {
  const dir = temp('sdk program ')
  try {
    const ext = WINDOWS ? '.exe' : ''
    writeFileSync(join(dir, `tool${ext}`), 'x')
    // POSIX 侧 localSdkProgram 以 X_OK 判定可执行,补可执行位后才是程序
    if (!WINDOWS) chmodSync(join(dir, `tool${ext}`), 0o755)
    assert.equal(localSdkProgram(dir, 'tool'), join(dir, `tool${ext}`))
    assert.equal(localSdkProgram(dir, 'missing'), null)
    writeFileSync(join(dir, 'other.exe'), 'x')
    assert.equal(localSdkProgram(dir, './other'), null)
    assert.equal(localSdkProgram(dir, 'dir/other'), null)
    assert.equal(localSdkProgram(dir, ''), null)
  } finally { cleanup(dir) }
})

test('localSdkProgram:POSIX 需要 X_OK 且必须是文件', { skip: WINDOWS }, () => {
  const dir = temp('sdk posix ')
  try {
    const tool = join(dir, 'tool')
    writeFileSync(tool, '#!/bin/sh\nexit 0\n')
    chmodSync(tool, 0o755)
    assert.equal(localSdkProgram(dir, 'tool'), tool)
    chmodSync(tool, 0o644)
    assert.equal(localSdkProgram(dir, 'tool'), null)
    chmodSync(tool, 0o755)
    // 同名目录没有可执行文件语义(X_OK 对目录也可能成立),不能被当成程序。
    mkdirSync(join(dir, 'dirprog'))
    assert.equal(localSdkProgram(dir, 'dirprog'), null)
    assert.equal(localSdkProgram(join(dir, 'missing'), 'tool'), null)
  } finally { cleanup(dir) }
})

test('localSdkProgram:win32 按 .exe/.com/.cmd/.bat 查找', { skip: !WINDOWS }, () => {
  const dir = temp('sdk win ')
  try {
    writeFileSync(join(dir, 'a.cmd'), '@echo off\r\n')
    writeFileSync(join(dir, 'b.BAT'), '@echo off\r\n')
    writeFileSync(join(dir, 'c.com'), 'x')
    assert.equal(localSdkProgram(dir, 'a'), join(dir, 'a.cmd'))
    assert.equal(localSdkProgram(dir, 'b'), join(dir, 'b.BAT'))
    assert.equal(localSdkProgram(dir, 'c'), join(dir, 'c.com'))
    assert.equal(localSdkProgram(dir, 'a.cmd'), join(dir, 'a.cmd'))
    assert.equal(localSdkProgram(dir, 'missing'), null)
  } finally { cleanup(dir) }
})

test('Windows 工程工具：按最终 PATH 顺序使用准确路径，既支持包装脚本也支持原生程序', { skip: !WINDOWS }, async () => {
  const dir = temp('sdk project ')
  try {
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(join(dir, 'pnpm.cmd'), '')
    writeFileSync(join(bin, 'pnpm.exe'), '')
    assert.equal(await windowsProjectTool('pnpm', { Path: `"${dir}";${bin}` }), join(dir, 'pnpm.cmd'))
    assert.equal(await windowsProjectTool('pnpm', { PATH: `${bin};${dir}` }), join(bin, 'pnpm.exe'))
    assert.equal(await windowsProjectTool('absent', { PATH: bin }), 'absent')
  } finally { cleanup(dir) }
})

test('sdkInvocation:非批处理直接传 argv,不改环境与工作目录', () => {
  const env = { PATH: 'keep' }
  const result = sdkInvocation('node', ['-v', 'a b'], { cwd: 'work', env })
  assert.deepEqual(result, { kind: 'argv', argv: ['node', '-v', 'a b'], cwd: 'work', env })
  assert.equal(result.env, env)
  assert.equal(sdkInvocation('C:\\sdk\\node.exe', ['--version'], { cwd: '.', env }).kind, 'argv')
})

test('sdkInvocation:非 win32 不会产生 windows-script', { skip: WINDOWS }, () => {
  const result = sdkInvocation('/opt/sdk/run.cmd', ['--version'], { cwd: '/work', env: {} })
  assert.equal(result.kind, 'argv')
  assert.deepEqual(result.argv, ['/opt/sdk/run.cmd', '--version'])
})

test('sdkInvocation:双引号与换行在拼接前显式拒绝', { skip: !WINDOWS }, () => {
  const dir = temp('sdk reject ')
  try {
    const script = join(dir, 'run.cmd')
    for (const value of ['a"b', 'a"', '"', 'a\rb', 'a\nb', 'a\r\nb']) {
      assert.throws(
        () => sdkInvocation(script, ['ok', value], { cwd: dir, env: { PATH: 'x' } }),
        (error) => error.code === 'sdk-launcher/unsafe',
        `必须拒绝 ${JSON.stringify(value)}`,
      )
    }
  } finally { cleanup(dir) }
})

const runScript = (invocation) => {
  // 与产品相同的结构:物化脚本在不含空格的固定目录里,binDir 与参数才含空格与特殊字符。
  const steps = temp('sdksteps')
  try {
    const file = join(steps, 'run.cmd')
    writeFileSync(file, invocation.composed, 'utf8')
    const result = spawnSync('cmd.exe', ['/d', '/s', '/c', file], {
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      env: invocation.env,
      cwd: invocation.cwd,
    })
    return { status: result.status, stderr: result.stderr }
  } finally { cleanup(steps) }
}

test('sdkInvocation:含空格的 .cmd/.bat 路径、特殊参数与注入边界', { skip: !WINDOWS }, () => {
  const dir = temp('sdk batch ')
  const out = join(dir, 'out.json')
  const pwn = join(dir, 'pwn.txt')
  const dumper = join(dir, 'dump.mjs')
  writeFileSync(dumper, 'import fs from "node:fs"; fs.writeFileSync(process.argv[2], JSON.stringify({ args: process.argv.slice(3), path: process.env.PATH }))')
  const args = ['--version', 'C:\\a b\\c', 'a&b', '|x', 'a<b', 'a>b', 'a^b', 'a!b', '(t)', 'semi;c', 'eq=v', 'com,ma',
    '100%', '%PATH%', '%COMSPEC%', '%1', '%a%b%', '%%PATH%%', 'sp  ace', ' lead', 'trail ', 'x & echo PWN>' + pwn + ' & rem']
  try {
    for (const ext of ['.cmd', '.bat']) {
      const script = join(dir, `my sdk${ext}`)
      writeFileSync(script, `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"${process.execPath}" "${dumper}" "${out}" %*\r\n`)
      const env = { ...process.env, PATH: `${dir};${process.env.PATH}` }
      const invocation = sdkInvocation(script, args, { cwd: dir, env })
      assert.equal(invocation.kind, 'windows-script')
      assert.equal(invocation.cwd, dir)
      assert.equal(env.PATH, invocation.env.PATH, '原环境对象不被改写')
      assert.ok(invocation.env.PATH.startsWith(dir))
      assert.ok(!invocation.composed.includes(pwn), '参数不得出现在命令拼接中')
      const result = runScript(invocation)
      assert.equal(result.status, 0, result.stderr)
      const written = JSON.parse(readFileSync(out, 'utf8'))
      assert.deepEqual(written.args, args)
      assert.equal(written.path, invocation.env.PATH)
      assert.ok(!existsSync(pwn), '注入命令不得执行')
    }
  } finally { cleanup(dir) }
})

test('sdkInvocation:script 的环境变量名大小写不敏感地覆盖', { skip: !WINDOWS }, () => {
  const dir = temp('sdk env ')
  try {
    const script = join(dir, 'run.cmd')
    const invocation = sdkInvocation(script, ['--version'], { cwd: dir, env: { path: 'OLD', dsh_rd_sdk_exe: 'OLD' } })
    assert.equal(invocation.kind, 'windows-script')
    assert.equal(invocation.env.DSH_RD_SDK_EXE, script)
    assert.equal(Object.keys(invocation.env).filter((key) => key.toLowerCase() === 'dsh_rd_sdk_exe').length, 1)
    assert.equal(Object.keys(invocation.env).filter((key) => key.toLowerCase() === 'path').length, 1)
    assert.equal(invocation.env.path, 'OLD')
  } finally { cleanup(dir) }
})

test('sdkInvocation:空参数列表只带可执行文件变量', { skip: !WINDOWS }, () => {
  const dir = temp('sdk noargs ')
  try {
    const invocation = sdkInvocation(join(dir, 'run.cmd'), [], { cwd: dir, env: {} })
    assert.equal(invocation.kind, 'windows-script')
    assert.deepEqual(Object.keys(invocation.env), ['DSH_RD_SDK_EXE'])
  } finally { cleanup(dir) }
})
