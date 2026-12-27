import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runProcess } from '../src/managed-process.mjs'
import { readProcessTree } from '../src/managed-process-query.mjs'

// 父测试被强停时仍能自行退出；不占用正常用例的事件循环。
const fixtureDeadline = 'setTimeout(() => process.exit(1), 30 * 1000).unref()'

async function temp(t, prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('结构化证据: 成功退出携带阶段/时长/输出与最后进度', async t => {
  const root = await temp(t, 'maintain-proc-evidence-')
  const outputPath = join(root, 'install.log')
  const sampled = join(root, 'sampled')
  const updates = []
  const result = await runProcess({
    executable: process.execPath,
    // 等系统实际采到进程，而不是用固定存活时间猜测 Windows 查询速度。
    args: ['-e', `
      ${fixtureDeadline}
      const fs = require('node:fs')
      console.log('npm notice installing')
      const timer = setInterval(() => {
        if (fs.existsSync(process.argv[1])) {
          console.error('npm warn deprec')
          clearInterval(timer)
        }
      }, 25)
    `, sampled],
    query: {
      async readProcessTree(pid, options) {
        const tree = await readProcessTree(pid, options)
        if (tree?.root) await writeFile(sampled, '')
        return tree
      },
    },
    timeoutMs: 10 * 1000,
    stage: 'install', operationId: 'op-1', outputPath,
    onProgress: (event) => updates.push(event),
  })
  assert.equal(result.ok, true)
  assert.equal(result.code, 0)
  assert.equal(result.stage, 'install')
  assert.equal(result.timeoutMs, 10 * 1000)
  assert.ok(Number.isFinite(result.processStartedAt))
  assert.ok(result.startedAt <= result.endedAt)
  assert.match(result.stdoutTail, /npm notice installing/)
  assert.match(result.stderrTail, /npm warn deprec/)
  assert.deepEqual(result.error, null)
  assert.ok(result.progress.length >= 2)
  assert.equal(result.progress.at(-1).text, 'npm warn deprec')
  assert.equal(result.lastProgressAt, result.progress.at(-1).at)
  assert.equal(updates.at(-1).stage, 'install')
  assert.equal(await readFile(outputPath, 'utf8'), 'npm notice installing\nnpm warn deprec\n')
})

test('结构化证据: 非零退出有明确阶段/时长/退出码/最后进展和输出', async t => {
  const result = await runProcess({
    executable: process.execPath,
    args: ['-e', 'console.error("last line"); process.exit(7)'],
    timeoutMs: 10 * 1000, stage: 'install',
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 7)
  assert.equal(result.error.code, 'PROCESS_EXIT')
  assert.equal(result.error.phase, 'install')
  assert.match(result.error.message, /阶段 install/)
  assert.match(result.error.message, /退出码 7/)
  assert.equal(result.lastProgressText, 'last line')
  assert.ok(result.durationMs >= 0)
})

test('结构化证据: 超时终止进程树, 确认无残留时不伪装仍存活', async t => {
  const result = await runProcess({
    executable: process.execPath,
    args: ['-e', `${fixtureDeadline}; console.log("start"); setInterval(() => { console.log("tick") }, 200)`],
    timeoutMs: 300, stage: 'install',
  })
  assert.equal(result.ok, false)
  assert.equal(result.timedOut, true)
  assert.equal(result.error.code, 'PROCESS_TIMEOUT')
  assert.equal(result.stillRunning, false)
  assert.equal(result.stillRunningConfirmed, false)
  assert.deepEqual(result.residualPids, [])
  assert.match(result.lastProgressText, /start|tick/)
  assert.ok(result.roots.every((root) => Number.isInteger(root.pid)))
})

test('结构化证据: 不可执行错误包含 spawn 诊断而非空输出', async () => {
  const result = await runProcess({ executable: 'missing-maintain-executable-xyz', args: [], timeoutMs: 1000, stage: 'validate' })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'PROCESS_SPAWN')
  assert.equal(result.stage, 'validate')
  assert.match(result.error.message, /ENOENT/)
})
