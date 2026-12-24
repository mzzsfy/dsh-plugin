import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sshHostControl, sshHostProbe, sshHostRun } from '../src/lib/ssh-host.mjs'
import { buildInvocation, carrierInspectArgv, newCarrierInstance, stopCarrierArgv } from '../src/lib/targets.mjs'

const instance = newCarrierInstance()
const cwd = "/opt/project's demo"
const command = { instance, cwd, composed: 'echo hello' }

test('SSH 主机探测只读，运行跟随前台，不查找其他进程的环境或创建项目目录', () => {
  const probe = sshHostProbe(cwd)
  assert.match(probe, /ready/)
  assert.doesNotMatch(probe, /mkdir|docker/)
  const run = sshHostRun(command)
  assert.match(run, /echo hello/)
  for (const text of [run, ...['inspect', 'stop', 'kill'].map(action => sshHostControl(instance, action))]) {
    assert.doesNotMatch(text, /\/proc\/|nohup|docker|\/var\/log|\$!|pkill/)
    assert.ok(text.includes(instance))
  }
})

test('SSH 主机拒绝无效实例、路径、命令和环境名', () => {
  for (const key of ['instance', 'cwd', 'composed']) assert.throws(() => sshHostRun({ ...command, [key]: '' }))
  for (const value of [undefined, 0, 'relative', 'D:/local', '/bad\0cwd', '/line\nbreak']) assert.throws(() => sshHostProbe(value))
  for (const env of [{ 'X;echo': 'no' }, { X: 'bad\0arg' }]) assert.throws(() => sshHostRun({ ...command, env }))
  assert.throws(() => sshHostControl(instance, 'restart'))
  assert.throws(() => sshHostControl('../other', 'stop'))
})

test('SSH 主机两种传输共用控制语义，配置环境不影响本机 SSH 启动器', () => {
  for (const server of [{ sshHost: 'test-alias' }, { sshHost: 'test-host', auth: 'password' }]) {
    const target = { type: 'ssh', cwd, server }
    const spec = buildInvocation({ instance, targetCwd: cwd, composed: command.composed, target, hostEnv: { LOCAL: 'host-only' }, sdk: { binDir: '/my bin', env: { X: 'default' } }, envOverrides: { X: 'configured' } })
    assert.equal(spec.kind, server.auth === 'password' ? 'ssh' : 'carrier')
    const remote = spec.command ?? spec.argv.at(-1)
    assert.ok(remote.includes('configured') && remote.includes('/my bin'))
    assert.doesNotMatch(remote, /host-only|default/)
    assert.equal(spec.env?.X, undefined)
    assert.equal(spec.cwd, undefined)
    assert.equal(carrierInspectArgv({ target, instance }).at(-1), sshHostControl(instance, 'inspect'))
    assert.equal(stopCarrierArgv({ target, instance, force: false }).at(-1), sshHostControl(instance, 'stop'))
    assert.equal(stopCarrierArgv({ target, instance }).at(-1), sshHostControl(instance, 'kill'))
  }
})

test('Linux 前台真实执行：输出、退出码、目录与参数保真，消失有独立回执', { skip: process.platform !== 'linux' }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "rd user's work-"))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const run = line => spawnSync('sh', ['-c', line], { encoding: 'utf8', timeout: 5000 })
  assert.equal(run(sshHostProbe(cwd)).stdout.trim(), 'ready')
  assert.notEqual(run(sshHostProbe(join(cwd, 'missing'))).status, 0)
  const result = run(sshHostRun({ ...command, cwd, composed: 'printf "%s|%s|%s" "$PWD" "$X" "$PATH"; echo warn >&2; exit 7', env: { X: "a ' $(false)", PATH: '/bin' }, binDir: '/my bin' }))
  assert.equal(result.status, 7, result.stderr)
  assert.equal(result.stdout, `${cwd}|a ' $(false)|/my bin:/bin`)
  assert.equal(result.stderr.trim(), 'warn')
  const after = run(sshHostControl(instance, 'inspect'))
  assert.equal(after.status, 3)
  assert.equal(after.stderr.trim(), 'dsh-rd: absent')
})
