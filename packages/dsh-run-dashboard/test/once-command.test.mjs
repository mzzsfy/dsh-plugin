// 一次性命令:在当前会话工作区本机执行,不保存配置、不创建持久运行记录。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createActionTools } from '../src/tool.mjs'
import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { PAGE_BYTE_BUDGET } from '../src/lib/log-reader.mjs'
import { createFakeSubprocess } from './helpers/subprocess.mjs'

const NODE_COMMAND = process.execPath
const WAIT_EXIT_MS = 5_000
const STOP_WAIT_MS = 100

async function safeRm(dir) {
  for (let i = 0; i < 20; i += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch {
      await delay(50)
    }
  }
}

async function withOnce(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-once-'))
  const workspace = join(dir, 'ws')
  await mkdir(join(workspace, 'sub'), { recursive: true })
  await mkdir(join(workspace, '.vscode'), { recursive: true })
  const dataDir = join(dir, 'data')
  const settingsStore = createSettingsStore({ dataDir })
  const store = createWorkspaceStore({ dataDir, settingsStore })
  const fake = createFakeSubprocess()
  const service = createService({
    dataDir,
    spawnProcess: (spec) => fake.spawn(spec),
    loadWorkspace: (ws) => store.read(ws),
    scanWorkspace: (ws) => store.scan(ws),
    inspectWorkspace: (ws) => store.inspect(ws),
    settingsStore,
    workspaceStore: store,
  })
  const context = { workspace, workspaceReason: null }
  const [run, config] = createActionTools({
    call: (action, args, exec) => service.runAction(action, args, { ...context, exec }),
  })
  try {
    await service.init()
    return await fn({ run, config, service, workspace, fake })
  } finally {
    await service.shutdown()
    await delay(STOP_WAIT_MS)
    await safeRm(dir)
  }
}

test('exec: 本机当前工作区执行并返回退出码、stdout/stderr、参数与环境，不写配置和运行记录', async () => {
  await withOnce(async ({ run, service, workspace, fake }) => {
    const script = 'process.stdout.write(JSON.stringify({cwd:process.cwd(),env:process.env.RUN_ONCE_TEST,argv:process.argv.slice(1)})); process.stderr.write("warn\\n"); process.exit(3)'
    const args = ['-e', script, 'one', 'two']
    const result = await run.execute(
      {
        action: 'exec',
        data: {
          command: NODE_COMMAND,
          args,
          options: { cwd: 'sub', env: { RUN_ONCE_TEST: '${workspaceFolderBasename}' } },
          timeoutMs: 30_000,
        },
      },
      {},
    )
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.exitCode, 3)
    assert.equal(result.signal, null)
    assert.equal(result.timedOut, false)
    assert.equal(result.command, NODE_COMMAND)
    assert.deepEqual(result.args, args)
    assert.equal(result.stderr, 'warn\n')
    assert.equal(result.stdoutTruncated, false)
    assert.equal(result.stderrTruncated, false)
    assert.equal(result.stdoutBytes, Buffer.byteLength(result.stdout))
    assert.equal(result.stderrBytes, Buffer.byteLength(result.stderr))
    assert.equal(result.elapsedMs >= 0, true)
    const observed = JSON.parse(result.stdout)
    assert.equal(resolve(observed.cwd), resolve(workspace, 'sub'))
    assert.equal(observed.env, basename(workspace))
    assert.deepEqual(observed.argv, ['one', 'two'])
    assert.equal(fake.spawned.length, 1)
    assert.equal(service.store.all().length, 0, '一次性命令不产生持久运行记录')
    assert.equal(service.recordOf(result.runId)?.ephemeral, true)
    assert.deepEqual(await readdir(join(workspace, '.vscode')), [], '一次性命令不写配置或任务文件')
  })
})

test('exec: data 字段非法以 run/invalid 拒绝且不启动进程', async () => {
  await withOnce(async ({ run, fake }) => {
    const cases = [
      [{}, 'data.command', 'not-string'],
      [{ command: 7 }, 'data.command', 'not-string'],
      [{ command: '   ' }, 'data.command', 'empty'],
      [{ command: 'node', args: 'x' }, 'data.args', 'not-string-array'],
      [{ command: 'node', args: ['ok', 1] }, 'data.args', 'not-string-array'],
      [{ command: 'node', options: [] }, 'data.options', 'not-object'],
      [{ command: 'node', options: { cwd: 1 } }, 'data.options.cwd', 'not-string'],
      [{ command: 'node', options: { env: { A: 'ok', B: 2 } } }, 'data.options.env', 'not-string-map'],
      [{ command: 'node', options: { targetId: 'x' } }, 'data.options.targetId', 'unknown-field'],
      [{ command: 'node', timeoutMs: 0 }, 'data.timeoutMs', 'not-positive-integer'],
      [{ command: 'node', timeoutMs: 1.5 }, 'data.timeoutMs', 'not-positive-integer'],
      [{ command: 'node', timeoutMs: '1000' }, 'data.timeoutMs', 'not-positive-integer'],
      [{ command: 'node', label: 'svc' }, 'data.label', 'unknown-field'],
    ]
    for (const [data, parameter, reason] of cases) {
      const result = await run.execute({ action: 'exec', data }, {})
      assert.equal(result.ok, false, JSON.stringify(data))
      assert.equal(result.code, 'run/invalid', JSON.stringify(data))
      assert.equal(result.parameter, parameter, JSON.stringify(data))
      assert.equal(result.reason, reason, JSON.stringify(data))
      assert.equal(typeof result.message, 'string', JSON.stringify(data))
      assert.ok(result.message.length > 0, JSON.stringify(data))
    }
    const missing = await run.execute({ action: 'exec' }, {})
    assert.equal(missing.ok, false)
    assert.equal(missing.code, 'run/invalid')
    assert.equal(missing.parameter, 'data')
    assert.equal(fake.spawned.length, 0, '被拒绝的请求不启动进程')
  })
})

test('exec: 无工作区时返回 workspace/unavailable 且不启动进程', async () => {
  await withOnce(async ({ service, fake }) => {
    const result = await service.runAction(
      'exec',
      { configuration: { command: NODE_COMMAND, args: ['-e', '0'] } },
      { workspace: null, workspaceReason: 'no-workspace' },
    )
    assert.equal(result.ok, false, JSON.stringify(result))
    assert.equal(result.code, 'workspace/unavailable')
    assert.equal(result.reason, 'no-workspace')
    assert.equal(fake.spawned.length, 0)
  })
})

test('exec: timeoutMs 到点终止进程并返回 timedOut', async () => {
  await withOnce(async ({ run, service, fake }) => {
    const timeoutMs = 250
    const result = await run.execute(
      {
        action: 'exec',
        data: {
          command: NODE_COMMAND,
          args: ['-e', 'setInterval(() => {}, 1000)'],
          timeoutMs,
        },
      },
      {},
    )
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.timedOut, true)
    assert.equal(result.elapsedMs >= timeoutMs, true, `elapsedMs=${result.elapsedMs}`)
    const child = fake.spawned[0]
    const deadline = Date.now() + WAIT_EXIT_MS
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) await delay(25)
    assert.equal(child.exitCode !== null || child.signalCode !== null, true, '超时后进程必须被终止')
    assert.equal(service.store.all().length, 0)
  })
})

test('exec: 超过 Node 计时器上限的 timeoutMs 不溢出为立即超时', async () => {
  await withOnce(async ({ run }) => {
    const result = await run.execute(
      {
        action: 'exec',
        data: {
          command: NODE_COMMAND,
          args: ['-e', 'console.log("still-waiting")'],
          timeoutMs: 2 ** 31,
        },
      },
      {},
    )
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.timedOut, false)
    assert.equal(result.exitCode, 0)
    assert.equal(result.stdout.trim(), 'still-waiting')
  })
})

test('exec: 输出超过上限时保留末尾并标记截断', async () => {
  await withOnce(async ({ run }) => {
    const tail = 'TAIL'
    const total = PAGE_BYTE_BUDGET + tail.length
    const script = `process.stdout.write('a'.repeat(${PAGE_BYTE_BUDGET}) + '${tail}')`
    const result = await run.execute(
      {
        action: 'exec',
        data: { command: NODE_COMMAND, args: ['-e', script], timeoutMs: 30_000 },
      },
      {},
    )
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.stdoutBytes, total)
    assert.equal(result.stdoutTruncated, true)
    assert.equal(result.stderrTruncated, false)
    assert.equal(Buffer.byteLength(result.stdout), PAGE_BYTE_BUDGET)
    assert.equal(result.stdout.endsWith(tail), true)
  })
})
