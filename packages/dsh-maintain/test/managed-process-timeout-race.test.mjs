import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runProcess, terminateProcessTree } from '../src/managed-process.mjs'

const root = { pid: 9001, ppid: 1, name: 'root', startedAt: 1000, commandLine: 'root' }
const child = { pid: 9002, ppid: 9001, name: 'child', startedAt: 1010, commandLine: 'child' }
const rowsOf = (list) => list.map((row) => ({ pid: row.pid, ppid: row.ppid, name: row.name, startedAt: row.startedAt, commandLine: row.commandLine }))
const readTree = (pid, { rows }) => {
  const found = rows.find((row) => row.pid === pid)
  if (!found) return { rootPid: pid, root: null, processes: [] }
  return { rootPid: pid, root: found, processes: rows.filter((row) => row.pid === pid || row.ppid === pid) }
}
const hanging = ['-e', 'setInterval(() => {}, 1000)']

test('超时 close 竞态: root 已退出但子进程仍存活时不得误判退出', async t => {
  let current = [root, child]
  let terminated = 0
  const result = await runProcess({
    executable: process.execPath,
    args: hanging,
    timeoutMs: 150,
    stage: 'install',
    query: {
      listProcesses: async () => rowsOf(current),
      readProcessTree: readTree,
      terminate: () => { terminated++; current = [] },
    },
  })
  t.after(() => terminateProcessTree(null))
  assert.equal(result.timedOut, true)
  assert.equal(result.ok, false)
  assert.ok(terminated >= 1)
  assert.equal(result.stillRunning, false)
  assert.equal(result.stillRunningConfirmed, false)
  assert.deepEqual(result.residualPids, [])
  assert.match(result.error.message, /超时|无法确认/)
})

test('查询失败无法确认写入者退出时必须标记 unknown 并要求隔离', async () => {
  const result = await runProcess({
    executable: process.execPath,
    args: hanging,
    timeoutMs: 150,
    stage: 'install',
    query: {
      listProcesses: async () => null,
      readProcessTree: readTree,
      terminate: () => {
        current = []
      },
    },
  })
  assert.equal(result.ok, false)
  assert.equal(result.timedOut, true)
  assert.equal(result.stillRunning, false)
  assert.equal(result.stillRunningConfirmed, false)
  assert.match(result.error.message, /超时|无法确认/)
})

test('超时后 close 不能提前结算: 查询仍在进行时保持统一核验路径', async () => {
  let queryCount = 0
  const result = await runProcess({
    executable: process.execPath,
    args: hanging,
    timeoutMs: 120,
    stage: 'install',
    query: {
      listProcesses: async () => {
        queryCount++
        await new Promise((resolve) => setTimeout(resolve, 80))
        return rowsOf([root])
      },
      readProcessTree: readTree,
      terminate: () => {},
    },
  })
  assert.equal(result.ok, false)
  assert.equal(result.timedOut, true)
  assert.equal(result.stillRunning, false)
  assert.equal(result.residualPids.length, 0)
  assert.ok(queryCount >= 1)
})

test('close 早于超时: 不误触发超时结算或误杀', async () => {
  let terminated = 0
  const result = await runProcess({
    executable: process.execPath,
    args: ['-e', 'console.log("ok")'],
    timeoutMs: 3000,
    stage: 'validate',
    query: {
      listProcesses: async () => rowsOf([root]),
      readProcessTree: readTree,
      terminate: () => { terminated++ },
    },
  })
  assert.equal(result.ok, true)
  assert.equal(result.timedOut, false)
  assert.equal(terminated, 0)
})
