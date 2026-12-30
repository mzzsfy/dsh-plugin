// ACC-LIFE-79: Windows 本地目标：args 含空格与 %PATH% 时目标进程收到原样参数、日志里 %PATH% 没有被展开
// ACC-LIFE-80: Windows 本地目标：主命令由 cmd /c 启动时日志里没有 cmd 自己的提示行、没有通配符展开
//
// 走真实 cmd 路径（windows-script → cmd /d /s /c 临时脚本），用 node 子进程回显 argv 与 glob。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createFakeSubprocess } from './helpers/subprocess.mjs'

const CONFIG_ID = 'c-life79'

async function withWorkspace(t, { args }) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life79-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  const vscode = join(workspace, '.vscode')
  await mkdir(vscode, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const task = { label: 'life79', type: 'process', command: process.execPath, args }
  await writeFile(join(vscode, 'tasks.json'), JSON.stringify({ version: '2.0.0', tasks: [task] }, null, 2), 'utf8')
  await writeFile(join(vscode, 'dsh-tasks.json'), JSON.stringify({
    version: 1, txn: { seq: 1, state: 'committed', tasksDigest: null, configsDigest: null },
    migration: null, groups: [], retiredIds: [],
    configs: [{ configId: CONFIG_ID, label: 'life79', task: { taskLabel: 'life79', command: process.execPath, args }, order: 0 }],
  }, null, 2), 'utf8')
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const fake = createFakeSubprocess()
  const service = createService({
    dataDir, settingsStore, workspaceStore,
    loadWorkspace: (ws) => workspaceStore.read(ws),
    spawnProcess: (spec) => fake.spawn(spec),
  })
  await service.init()
  t.after(async () => {
    await service.shutdown().catch(() => {})
    await delay(50)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  return { service, workspace }
}

test('ACC-LIFE-79 Windows 本地目标：args 含空格与 %PATH% 时目标进程收到原样参数且日志不展开', { skip: process.platform !== 'win32' }, async (t) => {
  const args = ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', 'hello world', '%PATH%']
  const fx = await withWorkspace(t, { args })
  const started = await fx.service.start({ configId: CONFIG_ID, workspace: fx.workspace })
  assert.equal(started.ok, true, JSON.stringify(started))
  for (let i = 0; i < 500; i += 1) {
    const state = fx.service.recordOf(started.runId)?.state
    if (state === 'exited' || state === 'failed-exit') break
    await delay(20)
  }
  const record = fx.service.recordOf(started.runId)
  assert.equal(record.state, 'exited', JSON.stringify(record))
  const page = await fx.service.readLog({ runId: started.runId, limitLines: 100 })
  const text = (page.lines ?? []).map((line) => line.text ?? line).join('\n')
  const echoed = JSON.parse(text.split('\n').find((line) => line.trim().startsWith('[')))
  assert.deepEqual(echoed, ['hello world', '%PATH%'], '目标进程收到原样参数')
  assert.ok(text.includes('%PATH%'), '日志里 %PATH% 没有被展开')
  assert.ok(!/Program Files|WindowsPowerShell/i.test(text), '日志里不得出现被展开的 PATH 内容')
})

test('ACC-LIFE-80 Windows 本地目标：日志里没有 cmd 自己的提示行、没有通配符展开', { skip: process.platform !== 'win32' }, async (t) => {
  // 目标: 打印一个通配符参数原样回显, 并在工作区里放两个匹配文件; 若 cmd 展开会看到两个参数
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life80-'))
  const globDir = join(dir, 'glob')
  await mkdir(globDir, { recursive: true })
  await writeFile(join(globDir, 'a.txt'), 'a', 'utf8')
  await writeFile(join(globDir, 'b.txt'), 'b', 'utf8')
  const args = ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', join(globDir, '*.txt')]
  const fx = await withWorkspace(t, { args })
  const started = await fx.service.start({ configId: CONFIG_ID, workspace: fx.workspace })
  assert.equal(started.ok, true, JSON.stringify(started))
  for (let i = 0; i < 500; i += 1) {
    const state = fx.service.recordOf(started.runId)?.state
    if (state === 'exited' || state === 'failed-exit') break
    await delay(20)
  }
  const record = fx.service.recordOf(started.runId)
  assert.equal(record.state, 'exited', JSON.stringify(record))
  const page = await fx.service.readLog({ runId: started.runId, limitLines: 100 })
  const text = (page.lines ?? []).map((line) => line.text ?? line).join('\n')
  const echoed = JSON.parse(text.split('\n').find((line) => line.trim().startsWith('[')))
  assert.deepEqual(echoed, [join(globDir, '*.txt')], '通配符参数没有被 cmd 展开')
  assert.ok(!/\bC:\Windows\system32\cmd\.exe>/.test(text), '没有 cmd 自己的提示行')
  assert.ok(!text.includes('@echo off'), '没有批处理回显')
  await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
})

test('Windows 本地目标：服务启动后能读到顶层 PID 并可强制停止', { skip: process.platform !== 'win32' }, async (t) => {
  const fx = await withWorkspace(t, { args: ['-e', 'setInterval(()=>{},1000)'] })
  const started = await fx.service.start({ configId: CONFIG_ID, workspace: fx.workspace })
  assert.equal(started.ok, true, JSON.stringify(started))
  let pid = null
  for (let i = 0; i < 100 && pid === null; i += 1) {
    const result = await fx.service.pidOf(started.runId)
    if (result.ok) pid = result.pid
    else await delay(50)
  }
  assert.ok(Number.isInteger(pid) && pid > 0, '服务能读到本轮顶层 PID')
  const stopped = await fx.service.stop({ runId: started.runId, force: true })
  assert.equal(stopped.ok, true, JSON.stringify(stopped))
  assert.equal((await fx.service.pidOf(started.runId)).ok, false, '退出后不再返回旧 PID')
})
