// SSH 密码只在协议客户端内使用。OpenSSH 处理配置别名、代理和用户证书。
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { access, readFile, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { dockerServerInvalidField, validHost, hasIdentityFile } from './docker-servers.mjs'

const TIMEOUT = 5000
const VERSION = "docker version --format '{{.Server.Version}}'"
const exec = promisify(execFile)
const filePath = value => value.startsWith('~/') ? homedir().replaceAll('\\', '/') + value.slice(1) : value

// ssh2 不读 OpenSSH 用户配置,密码直连前按其 config 把别名解析成真实主机名;解析不了按字面连接
export function resolveSshHostAlias(host, text) {
  if (typeof text !== 'string') return host
  let matched = false
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const pair = line.match(/^(\S+)\s*(.*)$/)
    const keyword = pair[1].toLowerCase()
    const rest = pair[2].trim()
    if (keyword === 'host') {
      matched = rest.split(/\s+/).some(pattern => pattern !== '*' && fnmatchLike(pattern, host))
      continue
    }
    if (matched && keyword === 'hostname') return rest
  }
  return host
}

const readSshHostAlias = async host => {
  try {
    return resolveSshHostAlias(host, await readFile(join(homedir(), '.ssh', 'config'), 'utf8'))
  } catch { return host }
}

const fnmatchLike = (pattern, value) => new RegExp('^' + pattern.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll('\\*', '.*').replaceAll('\\?', '.') + '$', 'i').test(value)

export function sshArgv(server, command) {
  if (!validHost(server.sshHost) || server.auth === 'password' || (server.auth && dockerServerInvalidField({ name: 'ssh', transport: 'ssh', ...server }))) {
    throw new Error('SSH 连接方式无效')
  }
  const argv = ['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', `ConnectTimeout=${TIMEOUT / 1000}`]
  if (server.auth) {
    argv.push('-F', 'none', '-o', 'PreferredAuthentications=publickey', '-p', String(server.port), '-l', server.username)
    if (server.auth === 'key') {
      argv.push('-o', 'IdentitiesOnly=yes')
      if (hasIdentityFile(server.identityFile)) argv.push('-i', filePath(server.identityFile))
      if (hasIdentityFile(server.certificateFile)) argv.push('-o', `CertificateFile="${filePath(server.certificateFile)}"`)
    } else argv.push('-o', 'IdentityFile=none')
  }
  return [...argv, '--', server.sshHost, command]
}

async function readableFile(path) {
  try {
    const file = filePath(path)
    await access(file, constants.R_OK)
    return (await stat(file)).isFile()
  } catch { return false }
}

// 与宿主进程一样同步返回两条可背压管道和退出事实。握手超时不能限制长任务运行时间。
export function spawnSshCommand(server, command, passwordOf, input) {
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const done = Promise.withResolvers()
  let connection, channel, failure
  let ended = false
  const finish = (exitCode, signal, reason) => {
    if (ended) return
    ended = true
    clearTimeout(timer)
    if (!channel || reason) { stdout.end(); stderr.end() }
    connection?.destroy()
    done.resolve({ exitCode, signal, ...reason })
  }
  const fail = reason => finish(null, reason, { reason })
  const timer = setTimeout(() => fail('ssh-unreachable'), TIMEOUT)
  const open = async () => {
    const { default: ssh2 } = await import('ssh2')
    const password = server.hostFingerprint ? await passwordOf(server) : undefined
    if (server.hostFingerprint && !password) return fail('credentials-unavailable')
    if (ended) return
    const host = server.auth === 'password' ? await readSshHostAlias(server.sshHost) : server.sshHost
    connection = new ssh2.Client()
    connection.on('error', error => {
      if (failure) finish(null, failure.reason, failure)
      else fail(error.level === 'client-authentication' ? 'ssh-auth-failed' : 'ssh-unreachable')
    })
    connection.once('close', () => {
      if (!ended) finish(null, 'ssh-unreachable', failure ?? { reason: 'ssh-unreachable' })
    })
    connection.once('ready', () => {
      if (ended) return
      connection.exec(command, (error, stream) => {
        if (error) return fail('ssh-unreachable')
        if (ended) return stream.close()
        channel = stream
        clearTimeout(timer)
        stream.on('error', () => fail('ssh-unreachable'))
        stream.stderr.on('error', () => fail('ssh-unreachable'))
        stream.pipe(stdout)
        stream.stderr.pipe(stderr)
        stream.once('close', (code, signal) => {
          if (code == null && !signal) return fail('ssh-unreachable')
          finish(code ?? null, signal ?? null)
        })
        stream.end(input)
      })
    })
    connection.connect({ host, port: server.port, username: server.username,
      password, authHandler: password ? ['password'] : ['none'], readyTimeout: TIMEOUT,
      hostVerifier(key) {
        const hostFingerprint = 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
        if (server.hostFingerprint === hostFingerprint) return true
        failure = server.hostFingerprint ? { reason: 'host-key-changed' } : { reason: 'host-key-untrusted', hostFingerprint }
        return false
      },
    })
  }
  void open().catch(() => fail('ssh-unreachable'))
  return { stdout, stderr, done: done.promise, terminate: () => fail('terminated') }
}

// 管理命令输出仅用于判别结果，不能把对端诊断原文当作面板提示。
export async function sshControl(server, command, passwordOf, input) {
  const timeout = input ? 60 * 1000 : TIMEOUT
  if (server.auth !== 'password') {
    const [file, ...args] = sshArgv(server, command)
    const result = exec(file, args, { timeout, windowsHide: true, maxBuffer: 1024 * 1024 })
    // 回执由接收端校验完整内容后发出；提前关闭输入由退出码和缺失回执处理。
    result.child.stdin?.on('error', () => {}).end(input)
    return result
  }
  const child = spawnSshCommand(server, command, passwordOf, input)
  const timer = setTimeout(() => child.terminate(), timeout)
  const collect = async stream => {
    let text = ''
    for await (const part of stream) if (text.length < 4096) text += part.toString('utf8')
    return text
  }
  try {
    const [result, stdout, stderr] = await Promise.all([child.done, collect(child.stdout), collect(child.stderr)])
    if (result.exitCode !== 0) throw Object.assign(new Error('SSH 远程命令失败'), { code: result.exitCode, stderr, reason: result.reason, hostFingerprint: result.hostFingerprint })
    return { stdout, stderr }
  } finally { clearTimeout(timer) }
}

export async function probeDockerServer(server, passwordOf, { direct = false, command } = {}) {
  if (server.auth === 'key' && hasIdentityFile(server.identityFile)) {
    if (!await readableFile(server.identityFile)) return { ok: false, reason: 'identity-file-unreadable' }
    if (hasIdentityFile(server.certificateFile) && !await readableFile(server.certificateFile)) return { ok: false, reason: 'certificate-file-unreadable' }
  }
  if (server.auth === 'agent' && process.platform !== 'win32' && !process.env.SSH_AUTH_SOCK) return { ok: false, reason: 'ssh-agent-unavailable' }
  try {
    const { stdout } = await sshControl(server, direct ? command ?? 'printf dsh-ssh-ready' : VERSION, passwordOf)
    const version = stdout.trim().split(/\r?\n/).at(-1)
    if (direct) return version === (command ? 'ready' : 'dsh-ssh-ready') ? { ok: true } : { ok: false, reason: 'ssh-execution-unavailable' }
    if (!/^\d[\w.+-]{0,79}$/.test(version)) return { ok: false, reason: 'docker-missing' }
    return { ok: true, version }
  } catch (error) {
    if (error.hostFingerprint) return { ok: false, reason: 'host-key-untrusted', hostFingerprint: error.hostFingerprint }
    if (error.reason && error.reason !== 'terminated') return { ok: false, reason: error.reason }
    if (direct && Number.isInteger(error.code) && error.code !== 255) return { ok: false, reason: 'ssh-execution-unavailable' }
    const text = String(error.stderr ?? '')
    const reason = /host identification has changed/i.test(text) ? 'host-key-changed'
      : /host key verification failed|no .+ host key is known/i.test(text) ? 'host-key-unknown'
        : /docker.*not found|command not found|docker daemon|docker\.sock/i.test(text) ? 'docker-missing'
          : /permission denied|authentication|signing failed/i.test(text) ? 'ssh-auth-failed' : 'ssh-unreachable'
    return { ok: false, reason }
  }
}
