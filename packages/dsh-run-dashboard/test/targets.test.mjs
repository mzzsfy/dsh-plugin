// 五种执行目标的真实拉起。跑真的容器与真的 SSH,不是替身。
//
// 这些用例会起真实承载环境,耗时较长;探测不到对应能力时如实跳过并写明原因,
// 不伪装成通过。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { localDockerPrefix } from './helpers/local-docker.mjs'
import { buildInvocation, carrierInspectArgv, composeCommand, containerNameOf, resolveTarget, stopCarrierArgv, windowsScriptOf } from '../src/lib/targets.mjs'
import { normalizeSdk, normalizeTarget } from '../src/lib/settings.mjs'

// 把 invocation 物化成可执行的形式。Windows 本地目标是一段临时 .cmd 脚本,
// 这里自己落盘执行,和产品里 process.mjs 的做法一致。
const materialize = async (invocation) => {
  if (invocation.kind !== 'windows-script') return invocation
  const dir = await mkdtemp(join(tmpdir(), 'dsh-step-'))
  const file = join(dir, 'step.cmd')
  await writeFile(file, windowsScriptOf(invocation.composed), 'utf8')
  return { kind: 'direct', argv: ['cmd', '/d', '/s', '/c', file], env: invocation.env, cwd: invocation.cwd }
}

// 按调用描述真跑一次,返回标准输出
const runInvocation = async (invocation, timeoutMs = 120000) => {
  const ready = await materialize(invocation)
  return execFileSync(ready.argv[0], ready.argv.slice(1), {
    encoding: 'utf8',
    timeout: timeoutMs,
    env: Object.keys(ready.env ?? {}).length > 0 ? ready.env : process.env,
    cwd: ready.cwd,
  })
}

const withWorkspace = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-target-'))
  try {
    return await fn(dir)
  } finally {
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    } catch {
      // Windows 偶尔来不及释放句柄
    }
  }
}

test('目标解析:没有 targetId 时按不绑 SDK 的 local 跑', () => {
  const resolved = resolveTarget({ targets: [], sdks: [] }, null)
  assert.equal(resolved.ok, true)
  assert.equal(resolved.target.type, 'local')
  assert.equal(resolved.target.sdkId, null)
})

test('目标解析:引用不存在的目标返回 target-deleted', () => {
  const resolved = resolveTarget({ targets: [], sdks: [] }, 'no-such')
  assert.equal(resolved.ok, false)
  assert.equal(resolved.reason, 'target-deleted')
})

test('目标解析:SDK 条目被删后目标不可用', () => {
  // 第 12 节 `target/unavailable` 的 reason 是封闭三值,sdk-unavailable 同时覆盖
  // 「条目被删」与「bin 路径此刻不存在」,不另立 sdk-deleted
  const target = normalizeTarget({ type: 'local', sdkId: 'gone' })
  const resolved = resolveTarget({ targets: [target], sdks: [] }, target.targetId)
  assert.equal(resolved.ok, false)
  assert.equal(resolved.reason, 'sdk-unavailable')
})

test('目标解析:显式本机目标不绑 SDK 时用本机系统环境', () => {
  const target = normalizeTarget({ type: 'local', sdkId: null })
  const resolved = resolveTarget({ targets: [target], sdks: [] }, target.targetId)
  assert.equal(resolved.ok, true, JSON.stringify(resolved))
  assert.equal(resolved.target.type, 'local')
  assert.equal(resolved.sdk ?? null, null)
})

test('目标解析:存在 localTarget 字段时不绕过无绑定规则', () => {
  const resolved = resolveTarget({ targets: [], sdks: [], localTarget: { ok: false, reason: 'sdk-unavailable' } }, null)
  assert.equal(resolved.ok, true)
  assert.equal(resolved.target.type, 'local')
  assert.equal(resolved.target.sdkId, null)
})

test('目标解析:容器类目标缺必填参数时不可用', () => {
  // 每种类型都有自己的必填字段,缺一个就不能带着空值去拉起。
  // 文档把「缺项的目标」归到占位那一格,所以 reason 是 placeholder
  const required = {
    wslc: { image: 'img' },
    'docker-local': { image: 'img' },
    'wsl-bare': { distro: 'Ubuntu' },
    'docker-remote': { sshHost: 'box', image: 'img' },
  }
  for (const [type, params] of Object.entries(required)) {
    for (const key of Object.keys(params)) {
      const partial = normalizeTarget({ type, ...params, [key]: null })
      assert.notEqual(partial, null, `${type} 规范化不该失败`)
      const resolved = resolveTarget({ targets: [partial], sdks: [] }, partial.targetId)
      assert.equal(resolved.ok, false, `${type} 缺 ${key} 却放行了`)
      assert.equal(resolved.reason, 'placeholder', `${type} 缺 ${key} 的原因不对`)
    }
  }
})

test('目标解析:必填参数齐了就能用', () => {
  const full = normalizeTarget({ type: 'docker-remote', sshHost: 'box', image: 'img', cwd: '/w' })
  const resolved = resolveTarget({ targets: [full], sdks: [] }, full.targetId)
  assert.equal(resolved.ok, true, JSON.stringify(resolved))
})

test('承载类:必须保留宿主 PATH,否则连 wslc / docker / ssh 都找不到', () => {
  for (const type of ['wslc', 'docker-local', 'docker-remote', 'wsl-bare']) {
    const target = normalizeTarget({ type, image: 'img', cwd: '/w', distro: 'Ubuntu', sshHost: 'h' })
    const invocation = buildInvocation({
      target,
      sdk: null,
      composed: 'echo x',
      cwd: '/ws',
      envOverrides: {},
      platform: 'posix',
      hostEnv: { PATH: '/usr/bin:/bin' },
    })
    assert.equal(invocation.kind, 'carrier')
    assert.equal(invocation.env.PATH, '/usr/bin:/bin', `${type} 丢了宿主 PATH`)
  }
})

test('RUN-02 容器停止:必须按完整引擎 ID 销毁，已退出残留不用强制标志', () => {
  const dockerLocal = normalizeTarget({ type: 'docker-local', image: 'alpine', cwd: '/w' })
  const containerId = 'a'.repeat(64)
  for (const target of [dockerLocal, { type: 'wslc' }]) {
    const prefix = target.type === 'wslc' ? ['wslc'] : localDockerPrefix
    const options = { target, instance: 'a-b-c', containerId }
    assert.deepEqual(carrierInspectArgv(options), [...prefix, 'inspect', 'dsh-rd-abc'])
    assert.deepEqual(stopCarrierArgv(options), [...prefix, 'rm', '-f', containerId])
    assert.deepEqual(stopCarrierArgv({ ...options, force: false }), [...prefix, 'rm', containerId])
    for (const bad of [undefined, '', 'a', 'x'.repeat(64), containerId + 'a']) assert.equal(stopCarrierArgv({ ...options, containerId: bad }), null)
  }

  const remote = normalizeTarget({ type: 'docker-remote', sshHost: 'dev17', image: 'alpine', cwd: '/w' })
  const remoteArgv = stopCarrierArgv({ target: remote, instance: 'x', containerId })
  assert.equal(remoteArgv[0], 'ssh')
  assert.equal(remoteArgv.at(-1), `docker rm -f '${containerId}'`)

  // local 与 wsl-bare 没有承载要销毁
  assert.equal(stopCarrierArgv({ target: { type: 'local' }, instance: 'x' }), null)
  assert.equal(stopCarrierArgv({ target: { type: 'wsl-bare' }, instance: 'x' }), null)
})

test('容器命名:同名 runId 得到同一个名字,字符被收敛', () => {
  assert.equal(containerNameOf('a-b-c'), containerNameOf('a-b-c'))
  assert.ok(/^dsh-rd-[a-zA-Z0-9]+$/.test(containerNameOf('x/y-z')), containerNameOf('x/y-z'))
})

test('容器目标:启动时带上名字,停止才找得回来', () => {
  const target = normalizeTarget({ type: 'docker-local', image: 'alpine', cwd: '/w' })
  const invocation = buildInvocation({
    target,
    sdk: null,
    composed: 'echo x',
    cwd: '/ws',
    envOverrides: {},
    platform: 'posix',
    hostEnv: { PATH: '/bin' },
    runId: 'run-1',
  })
  assert.deepEqual(invocation.argv.slice(0, 4), ['docker', '--host', 'unix:///var/run/docker.sock', 'run'])
  const nameIndex = invocation.argv.indexOf('--name')
  assert.ok(nameIndex > 0, invocation.argv.join(' '))
  assert.equal(invocation.argv[nameIndex + 1], containerNameOf('run-1'))
})

test('Windows 脚本:管道与 && 都能用,退出码如实', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('只有 Windows 本地目标走这条路径')
    return
  }
  await withWorkspace(async (dir) => {
    const make = (composed) =>
      buildInvocation({
        target: { type: 'local', sdkId: null },
        sdk: null,
        composed,
        cwd: dir,
        envOverrides: {},
        platform: 'windows',
        hostEnv: process.env,
      })
    // 管道成功
    const piped = await runInvocation(make('echo hello | findstr hello'))
    assert.equal(piped.trim(), 'hello')
    // 管道失败:没有匹配时 findstr 退出码 1
    await assert.rejects(async () => runInvocation(make('echo hello | findstr zzz')), (error) => error.status === 1)
    // && 短路:前一段失败,后一段不执行
    await assert.rejects(
      async () => runInvocation(make('node -e "process.exit(2)" && echo should-not-run')),
      (error) => error.status === 2,
    )
  })
})

test('Windows 脚本:内容关掉回显,命令行原样执行', () => {
  const text = windowsScriptOf('node -e "process.exit(7)"')
  assert.ok(text.startsWith('@echo off'), '必须关掉回显,否则日志里混进 cmd 自己的提示')
  assert.ok(text.includes('node -e "process.exit(7)"'), '命令行要原样保留')
  assert.ok(text.endsWith('\r\n'), '批处理要带行尾')
})

test('本地目标:compose 后能跑通一条命令行并拿到退出码', async () => {
  await withWorkspace(async (dir) => {
    const platform = process.platform === 'win32' ? 'windows' : 'posix'
    const composed = composeCommand({ command: process.execPath, args: ['-e', 'console.log("local-ok")'], platform })
    const invocation = buildInvocation({
      target: { type: 'local', sdkId: null },
      sdk: null,
      composed,
      cwd: dir,
      envOverrides: {},
      platform,
      hostEnv: process.env,
    })
    // Windows 上一律经临时脚本交给 cmd:宿主 spawn 不支持 verbatim,直接传命令行会丢退出码
    assert.equal(invocation.kind, process.platform === 'win32' ? 'windows-script' : 'direct')
    const out = await runInvocation(invocation)
    assert.ok(out.includes('local-ok'), out)
  })
})

test('本地目标:绑定的 SDK bin 前置进 PATH', async () => {
  await withWorkspace(async (dir) => {
    const platform = process.platform === 'win32' ? 'windows' : 'posix'
    const sdk = normalizeSdk({ sdkId: 's1', name: 's1', binDir: dir })
    const composed = composeCommand({
      command: process.execPath,
      args: ['-e', `console.log(process.env.PATH.split(require("path").delimiter)[0])`],
      platform,
    })
    const invocation = buildInvocation({
      target: { type: 'local', sdkId: 's1' },
      sdk,
      composed,
      cwd: dir,
      envOverrides: {},
      platform,
      hostEnv: process.env,
    })
    const out = (await runInvocation(invocation)).trim()
    assert.equal(out, dir, `PATH 第一段应是 SDK bin,实际 ${out}`)
  })
})

test('本地目标:退出码 3 能被如实拿到', async () => {
  await withWorkspace(async (dir) => {
    const platform = process.platform === 'win32' ? 'windows' : 'posix'
    const composed = composeCommand({ command: process.execPath, args: ['-e', 'process.exit(3)'], platform })
    const invocation = buildInvocation({
      target: { type: 'local', sdkId: null },
      sdk: null,
      composed,
      cwd: dir,
      envOverrides: {},
      platform,
      hostEnv: process.env,
    })
    await assert.rejects(async () => runInvocation(invocation), (error) => error.status === 3, '退出码必须原样传出来')
  })
})

test('Windows 本地命令:引号、空格与 %PATH% 由子进程原样接收', { skip: process.platform !== 'win32' }, async () => {
  await withWorkspace(async (dir) => {
    const ready = await materialize(buildInvocation({
      target: { type: 'local', sdkId: null }, sdk: null,
      composed: composeCommand({
        command: process.execPath,
        args: ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', '"quoted"', 'one two', '%PATH%', 'a&b'],
        platform: 'windows',
      }),
      cwd: dir, envOverrides: {}, platform: 'windows',
      hostEnv: { ...process.env, DSH_PROBE: 'literal-value' },
    }))
    const out = execFileSync(ready.argv[0], ready.argv.slice(1), {
      encoding: 'utf8', cwd: ready.cwd, env: ready.env, timeout: 15000,
    })
    assert.deepEqual(JSON.parse(out), ['"quoted"', 'one two', '%PATH%', 'a&b'])
  })
})

test('远程容器:回环端点断开时 OpenSSH 自行退出，不把程序或命令构造错误当作连接失败', async t => {
  const sshHost = '127.0.0.1'
  let reached = false
  const listener = createServer(socket => {
    reached = true
    socket.destroy()
  })
  listener.listen(0, sshHost)
  await once(listener, 'listening')
  t.after(() => listener.close())
  await withWorkspace(async (dir) => {
    const target = normalizeTarget({ type: 'docker-remote', sshHost, image: 'alpine' })
    target.server = { transport: 'ssh', sshHost, auth: 'key', port: listener.address().port, username: 'test' }
    const composed = composeCommand({ command: 'echo', args: ['x'], platform: 'posix' })
    const { argv } = buildInvocation({ target, sdk: null, composed, cwd: dir, targetCwd: '/work', envOverrides: {}, platform: 'posix', hostEnv: process.env })
    await assert.rejects(promisify(execFile)(argv[0], argv.slice(1), { timeout: 15000, cwd: dir, windowsHide: true }),
      error => error.code === 255 && !error.killed)
    assert.equal(reached, true, '真实客户端必须访问夹具，不访问外部主机')
  })
})

// 真机容器用例在 containers.test.mjs:它们要起真容器,与主测试并发跑会互抢会话盘
