// 测试辅助:把 Node 的 ChildProcess 包成宿主 SubprocessHandle 的形状。
//
// 宿主 @deepseek-ai/dsh-subprocess 的契约是:
//   spawn(spec) 同步返回 { stdin, stdout, stderr, done, terminate, waitForExit }
// spec 是 { argv, cwd, stdio, graceMs, env }。
// 产品代码只依赖这些,所以测试里也必须给出这份形状,否则测的不是真契约。

import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const windows = process.platform === 'win32'
let stopDir
let sequence = 0
function nextStopFile() {
  if (!stopDir) {
    stopDir = mkdtempSync(join(tmpdir(), 'rd-stop-'))
    process.once('exit', () => rmSync(stopDir, { recursive: true, force: true }))
  }
  return join(stopDir, String(++sequence))
}
const TREE_KILL_TIMEOUT_MS = 5_000
const lifetime = fileURLToPath(new URL('./fixture-lifetime.cjs', import.meta.url)).replaceAll('\\', '/')

// 只有根仍存活时才按树终止，不能事后凭旧 PID 补杀。
function killTree(child) {
  const { pid, exitCode, signalCode } = child
  if (!Number.isInteger(pid) || pid <= 0 || exitCode !== null || signalCode !== null) return
  try {
    if (windows) {
      execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: TREE_KILL_TIMEOUT_MS })
    } else {
      process.kill(-pid, 'SIGKILL')
    }
  } catch {
    // 树终止不可用时只通过本次 spawn 的句柄收根。
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
}

/**
 * 建一个假的 subprocess 服务。
 * @param options.transform 可选的 spec 变换(注入失败用)
 */
export function createFakeSubprocess({ transform } = {}) {
  const spawned = []
  return {
    spawned,
    spawn(spec) {
      const effective = transform === undefined ? spec : transform(spec)
      if (effective === null) throw new Error('spawn 被测试拒绝')
      const argv = effective.argv
      const env = effective.env ?? process.env
      const stopFile = nextStopFile()
      const child = spawn(argv[0], argv.slice(1), {
        cwd: effective.cwd,
        env: {
          ...env,
          DSH_RD_TEST_OWNER: String(process.pid),
          DSH_RD_TEST_STOP: stopFile,
          NODE_OPTIONS: `${env.NODE_OPTIONS ?? ''} --require="${lifetime}"`,
        },
        // POSIX 为夹具单独建组，终止时不波及测试进程。
        detached: !windows,
        windowsHide: true,
        // 宿主用对象形式的 stdio;这里转成 Node 的数组形式
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      spawned.push(child)
      let terminating = false
      const done = new Promise((resolve, reject) => {
        child.once('exit', (code, signal) => resolve({ exitCode: code, signal }))
        child.once('error', reject)
      })
      // close 晚于 exit，还要等继承了管道的进程释放它们。
      const closed = new Promise(resolve => child.once('close', () => resolve(true)))
      return {
        stdin: undefined,
        pid: child.pid,
        stdout: child.stdout,
        stderr: child.stderr,
        control: undefined,
        collected: {},
        done,
        terminate() {
          if (terminating) return
          terminating = true
          // 根退出或终止树枚举期间才创建的后代也能看到本次终止请求。
          writeFileSync(stopFile, '')
          killTree(child)
        },
        waitForExit: () => closed,
      }
    },
  }
}

// 只关心「起真进程」的用例用这个:它不暴露 spawned 数组
export const fakeSpawnProcess = (spec) => createFakeSubprocess().spawn(spec)
