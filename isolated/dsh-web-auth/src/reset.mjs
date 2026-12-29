import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, unlinkSync } from 'node:fs'
import { Socket } from 'node:net'
import { join } from 'node:path'
import { checkNewPassword, openAccounts, usernameOf } from './accounts.mjs'
import { isolationDirectory } from './isolation.mjs'

const MAX_INPUT = 4 * 1024
const lockError = () => Object.assign(new Error('隔离工位正在使用或不可写'), { status: 503 })

// 在线宿主和离线重置共用独占锁。异常退出留锁，禁止按时间或进程号抢占。
export function acquireLock(directory) {
  const path = join(directory, 'accounts.lock')
  let fd
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    fd = openSync(path, 'wx', 0o600)
  } catch { throw lockError() }
  return () => {
    if (fd === undefined) return
    const owner = fd
    fd = undefined
    try {
      const expected = fstatSync(owner, { bigint: true })
      const actual = lstatSync(path, { bigint: true })
      if (expected.dev !== actual.dev || expected.ino !== actual.ino) throw lockError()
      unlinkSync(path)
    } catch { throw lockError() } finally { closeSync(owner) }
  }
}

function requireStore(directory) {
  for (const name of ['accounts.initialized', 'accounts.sqlite']) {
    const file = lstatSync(join(directory, name))
    if (!file.isFile() || !file.size || file.nlink !== 1) throw new Error()
  }
}

async function readCredentials() {
  // Windows 管道的 stat.isFIFO() 不可靠；Node 将管道绑定为 Socket，文件重定向则是 ReadStream。
  if (process.stdin.isTTY || !(process.stdin instanceof Socket)) throw new Error()
  let size = 0
  const chunks = []
  for await (const chunk of process.stdin) {
    size += chunk.length
    if (size > MAX_INPUT) throw new Error()
    chunks.push(chunk)
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
  const input = JSON.parse(text)
  if (!input || typeof input.username !== 'string' || typeof input.password !== 'string' ||
      Object.keys(input).length !== 2) throw new Error()
  return input
}

async function prepareReset(env, args) {
  if (args.length !== 1 || args[0] !== '--confirm-stopped') throw new Error()
  const directory = isolationDirectory(env, { host: '127.0.0.1', port: Number(env.DSH_WEB_AUTH_LAB_PORT) })
  requireStore(directory)
  const input = await readCredentials()
  usernameOf(input.username)
  checkNewPassword(input.password)
  return { directory, input }
}

if (import.meta.main) {
  let committed = false
  try {
    const { directory, input } = await prepareReset(process.env, process.argv.slice(2))
    const release = acquireLock(directory)
    try {
      requireStore(directory)
      const accounts = openAccounts({ directory })
      try {
        await accounts.reset(input)
        committed = true
      } finally { accounts.close() }
    } finally { release() }
    process.stdout.write('账号重置成功，旧会话已撤销。\n')
  } catch {
    process.stderr.write(committed
      ? '账号已重置，旧会话已撤销，但清理失败。请保持停机，检查账号库和工位锁。\n'
      : '重置失败。请核实工位已停机、隔离配置、存储及管道输入。\n')
    process.exitCode = 1
  }
}
