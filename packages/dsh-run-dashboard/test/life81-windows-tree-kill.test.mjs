// ACC-LIFE-81: Windows 本地目标：主命令拉起脱离父进程的子进程时 DSH 杀树将其一并结束。
//
// 主命令用 detached 起一个孙进程并写 PID；结束后用 process.kill(pid, 0) 证明孙进程也已死。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { createService } from '../src/lib/service.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createFakeSubprocess } from './helpers/subprocess.mjs'

const CONFIG_ID = 'c-life81'
const pidAlive = (pid) => {
  try { process.kill(pid, 0); return true } catch { return false }
}

test('ACC-LIFE-81 Windows 本地目标：杀树一并结束脱离父进程的子进程', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-life81-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  const vscode = join(workspace, '.vscode')
  await mkdir(vscode, { recursive: true })
  await mkdir(dataDir, { recursive: true })
  const pidFile = join(workspace, 'grandchild.pid')
  const grandchildFile = join(workspace, 'grandchild.js')
  const parentFile = join(workspace, 'parent.js')
  await writeFile(grandchildFile, `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(()=>{},1000)`, 'utf8')
  await writeFile(parentFile, [
    "const { spawn } = require('node:child_process')",
    `spawn(process.execPath, [${JSON.stringify(grandchildFile)}], { detached: true, stdio: 'ignore' }).unref()`,
    'setInterval(()=>{},1000)',
  ].join('\n'), 'utf8')
  const args = ['-e', '1']
  const command = `"${process.execPath}" "${parentFile}"`
  await writeFile(join(vscode, 'tasks.json'), JSON.stringify({
    version: '2.0.0', tasks: [{ label: 'life81', type: 'process', command, args: [] }],
  }), 'utf8')
  await writeFile(join(vscode, 'dsh-tasks.json'), JSON.stringify({
    version: 1, txn: { seq: 1, state: 'committed', tasksDigest: null, configsDigest: null },
    migration: null, groups: [], retiredIds: [],
    configs: [{ configId: CONFIG_ID, label: 'life81', task: { taskLabel: 'life81', command, args: [] }, order: 0 }],
  }), 'utf8')
  const settingsStore = createSettingsStore({ dataDir })
  const workspaceStore = createWorkspaceStore({ dataDir, settingsStore })
  const fake = createFakeSubprocess()
  const service = createService({
    dataDir, settingsStore, workspaceStore,
    loadWorkspace: (ws) => workspaceStore.read(ws),
    spawnProcess: (spec) => fake.spawn(spec),
    timings: () => ({ local: { gracefulMs: 200, forceMs: 2000 } }),
  })
  await service.init()
  t.after(async () => {
    await service.shutdown().catch(() => {})
    await delay(50)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const started = await service.start({ configId: CONFIG_ID, workspace })
  assert.equal(started.ok, true, JSON.stringify(started))
  // 等孙进程启动
  let grandchildPid = null
  for (let i = 0; i < 200; i += 1) {
    try { grandchildPid = Number((await readFile(pidFile, 'utf8')).trim()); break } catch { await delay(50) }
  }
  assert.equal(Number.isInteger(grandchildPid) && grandchildPid > 0, true, '孙进程必须已经启动')
  assert.equal(pidAlive(grandchildPid), true, '前置:孙进程活着')
  // 停止主命令(优雅→强停→杀树)
  await service.stop({ runId: started.runId })
  // 杀树后孙进程必须不再存活(给收尾一点时间)
  let alive = true
  for (let i = 0; i < 100 && alive; i += 1) {
    await delay(50)
    alive = pidAlive(grandchildPid)
  }
  assert.equal(alive, false, '杀树必须结束脱离父进程的孙进程')
})
