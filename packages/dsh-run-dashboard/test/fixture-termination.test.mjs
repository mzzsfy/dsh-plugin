import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { fakeSpawnProcess } from './helpers/subprocess.mjs'

test('测试宿主：外壳先退出时终止仍能回收本次派生的 Node 后代', async () => {
  const script = `
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'process.send(process.pid); setTimeout(() => {}, 6000)'], { detached: true, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
    child.once('message', pid => process.stdout.write(String(pid), () => process.exit(0)))`
  const handle = fakeSpawnProcess({ argv: [process.execPath, '-e', script] })
  let output = ''
  handle.stdout.on('data', chunk => { output += chunk })
  assert.equal((await handle.done).exitCode, 0)
  await handle.waitForExit()
  const pid = Number(output)
  assert.ok(Number.isInteger(pid) && pid > 0)
  assert.equal(process.kill(pid, 0), true)
  handle.terminate()
  for (let i = 0; i < 30; i++) {
    await delay(100)
    try { process.kill(pid, 0) } catch (error) {
      assert.equal(error.code, 'ESRCH')
      return
    }
  }
  assert.fail('外壳退出后，独立后代未收到终止请求')
})
