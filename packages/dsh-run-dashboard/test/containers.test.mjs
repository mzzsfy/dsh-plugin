// 承载类目标的真机测试。单独成一个文件:它们要起真实容器,
// 与主测试并发跑会互相抢 wslc / docker 的会话盘与端口,单独串行才稳定。
// 真机探测与容器运行只允许显式 opt-in:默认 node --test 不做任何 SSH / wslc 探测。
// opt-in 后环境不具备时逐条 skip,不伪装通过。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { buildInvocation, composeCommand, CONTAINER_MEMORY, posixQuote } from '../src/lib/targets.mjs'
import { normalizeTarget } from '../src/lib/settings.mjs'

const run = promisify(execFile)
const NODE_IMAGE = 'dockerproxy.net/library/node:24-alpine'
const CONTAINER_TIMEOUT_MS = 180 * 1000
// 真实容器测试的显式开关,未置为 1 时连探测命令都不执行
const WSLC_OPT_IN = process.env.DSH_TEST_WSLC_CONTAINERS === '1'
const REMOTE_OPT_IN = process.env.DSH_TEST_REMOTE_CONTAINERS === '1'
const WSLC_OPT_IN_REASON = '真实 wslc 容器测试未启用:需设置 DSH_TEST_WSLC_CONTAINERS=1 显式 opt-in'
const REMOTE_OPT_IN_REASON = '真实 SSH 远程容器测试未启用:需设置 DSH_TEST_REMOTE_CONTAINERS=1 显式 opt-in'

const has = async (command) => {
  try {
    await run(command, ['--version'], { windowsHide: true })
    return true
  } catch {
    return false
  }
}

const sshWorks = async (host) => {
  try {
    await run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', host, 'true'], { windowsHide: true, timeout: 15000 })
    return true
  } catch {
    return false
  }
}

const withWorkspace = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-container-'))
  await mkdir(dir, { recursive: true })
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

// 跑一条承载命令,拿 stdout;非零退出码按 status 抛出
const runInvocation = async (invocation) => {
  const env = { ...process.env, ...(invocation.env ?? {}) }
  try {
    const { stdout } = await run(invocation.argv[0], invocation.argv.slice(1), {
      cwd: invocation.cwd ?? process.cwd(),
      env,
      windowsHide: true,
      timeout: CONTAINER_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
    })
    return stdout
  } catch (error) {
    const failure = new Error(String(error?.stderr ?? error?.message ?? error))
    failure.status = error?.code
    throw failure
  }
}

const platformOf = async () => ((await has('wslc')) === true ? true : false)

// 显式 opt-in 后才探测,否则返回不可用原因;探测只在开关打开时发生
const wslcUnavailableReason = async () => {
  if (!WSLC_OPT_IN) return WSLC_OPT_IN_REASON
  if (process.platform !== 'win32' || (await platformOf()) === false) return '本机没有 wslc,该形态不可在此机器验证'
  return null
}

const sshUnavailableReason = async (host, missingReason) => {
  if (!REMOTE_OPT_IN) return REMOTE_OPT_IN_REASON
  if ((await sshWorks(host)) === false) return missingReason
  return null
}

// 所有真实容器配置都限定内存:本机承载直接带 --memory,远程检查 SSH 命令里的 docker run
const assertMemoryLimit = (invocation) => {
  if (invocation.argv[0] === 'ssh') {
    const remote = invocation.argv.at(-1) ?? ''
    assert.ok(remote.startsWith(['docker', 'run', '--rm', '--memory', CONTAINER_MEMORY].map(posixQuote).join(' ') + ' '), '远程容器运行命令必须限定内存')
    return
  }
  const memoryIndex = invocation.argv.indexOf('--memory')
  assert.ok(memoryIndex >= 0, `容器配置必须限定内存: ${invocation.argv.join(' ')}`)
  assert.equal(invocation.argv[memoryIndex + 1], CONTAINER_MEMORY)
}

test('容器目标:本机 wslc 真的跑起来', async (t) => {
  const reason = await wslcUnavailableReason()
  if (reason !== null) {
    t.skip(reason)
    return
  }
  await withWorkspace(async (dir) => {
    const target = normalizeTarget({ type: 'wslc', image: NODE_IMAGE })
    const composed = composeCommand({ command: 'node', args: ['-e', 'console.log("wslc-container-ok")'], platform: 'posix' })
    // 与生产调用一致:targetCwd/mountRoot 是目标内路径,宿主工作区经 cwd 挂载进去
    const invocation = buildInvocation({ target, sdk: null, composed, cwd: dir, hostWorkspace: dir, targetCwd: '/work', mountRoot: '/work', envOverrides: {}, platform: 'posix', hostEnv: process.env })
    assertMemoryLimit(invocation)
    const out = await runInvocation(invocation)
    assert.ok(out.includes('wslc-container-ok'), out)
  })
})

test('容器目标:wslc 里工作目录挂进容器的就是配置的目录', async (t) => {
  const reason = await wslcUnavailableReason()
  if (reason !== null) {
    t.skip(reason)
    return
  }
  await withWorkspace(async (dir) => {
    const target = normalizeTarget({ type: 'wslc', image: NODE_IMAGE })
    const composed = composeCommand({ command: 'pwd', args: [], platform: 'posix' })
    const invocation = buildInvocation({ target, sdk: null, composed, cwd: dir, hostWorkspace: dir, targetCwd: '/work', mountRoot: '/work', envOverrides: {}, platform: 'posix', hostEnv: process.env })
    assertMemoryLimit(invocation)
    const out = (await runInvocation(invocation)).trim()
    assert.equal(out, '/work', out)
  })
})

test('容器目标:wslc 里跑非零退出,退出码传得出来', async (t) => {
  const reason = await wslcUnavailableReason()
  if (reason !== null) {
    t.skip(reason)
    return
  }
  await withWorkspace(async (dir) => {
    const target = normalizeTarget({ type: 'wslc', image: NODE_IMAGE })
    const composed = composeCommand({ command: 'node', args: ['-e', 'process.exit(5)'], platform: 'posix' })
    const invocation = buildInvocation({ target, sdk: null, composed, cwd: dir, hostWorkspace: dir, targetCwd: '/work', mountRoot: '/work', envOverrides: {}, platform: 'posix', hostEnv: process.env })
    assertMemoryLimit(invocation)
    await assert.rejects(async () => runInvocation(invocation), (error) => Number(error.status) === 5, '容器内退出码要原样传出')
  })
})

test('远程容器:dev17 经 SSH 跑 docker', async (t) => {
  const reason = await sshUnavailableReason('dev17', 'dev17 不可达,该形态不可在此机器验证')
  if (reason !== null) {
    t.skip(reason)
    return
  }
  await withWorkspace(async (dir) => {
    const target = normalizeTarget({ type: 'docker-remote', sshHost: 'dev17', image: 'node:24-alpine', volumes: ['/tmp/dsh-target-test:/work:rw'] })
    const composed = composeCommand({ command: 'node', args: ['-e', 'console.log("remote-container-ok")'], platform: 'posix' })
    const invocation = buildInvocation({ target, sdk: null, composed, cwd: dir, hostWorkspace: dir, targetCwd: '/work', mountRoot: '/work', envOverrides: {}, platform: 'posix', hostEnv: process.env })
    assertMemoryLimit(invocation)
    const out = await runInvocation(invocation)
    assert.ok(out.includes('remote-container-ok'), out)
  })
})

test('远程容器:dev17 上非零退出码传得出来', async (t) => {
  const reason = await sshUnavailableReason('dev17', 'dev17 不可达')
  if (reason !== null) {
    t.skip(reason)
    return
  }
  await withWorkspace(async (dir) => {
    const target = normalizeTarget({ type: 'docker-remote', sshHost: 'dev17', image: 'node:24-alpine', volumes: ['/tmp/dsh-target-test:/work:rw'] })
    const composed = composeCommand({ command: 'node', args: ['-e', 'process.exit(6)'], platform: 'posix' })
    const invocation = buildInvocation({ target, sdk: null, composed, cwd: dir, hostWorkspace: dir, targetCwd: '/work', mountRoot: '/work', envOverrides: {}, platform: 'posix', hostEnv: process.env })
    assertMemoryLimit(invocation)
    await assert.rejects(async () => runInvocation(invocation), (error) => Number(error.status) === 6, '远程容器退出码要原样传出')
  })
})
