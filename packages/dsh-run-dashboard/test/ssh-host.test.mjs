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

// 在本机测实际下发的监护程序。替身只扮演系统调用，不访问端点、进程组或远端。
const python = process.platform === 'win32' ? 'python' : 'python3'
const hasPython = spawnSync(python, ['-I', '-c', 'import sys; assert sys.version_info >= (3,8)']).status === 0
const superviseOnce = `import json, os, shlex, signal, socket, subprocess, sys
from unittest.mock import MagicMock, call
scenario = sys.argv[1]
_, _, _, _, source, *args = shlex.split(sys.stdin.read())
sys.argv = ['-c', *args]
os.getuid = lambda: 0
os.mkdir = os.rmdir = os.unlink = os.chdir = MagicMock()
os.P_PID = os.WEXITED = os.WNOHANG = os.WNOWAIT = 0
signal.SIGHUP, signal.SIGKILL = 1, 9
signal.signal = MagicMock()
child = MagicMock(pid=42)
child.wait.return_value = 19
subprocess.Popen = MagicMock(return_value=child)
socket.AF_UNIX = 1
socket.socket = MagicMock()
listener = socket.socket.return_value.__enter__.return_value
conn = MagicMock()
listener.accept.return_value = (conn, None)
conn.recv.return_value = b't'
def exited(*args):
    if conn.recv.called and (scenario == 'exited' or conn.sendall.called or os.killpg.called or conn.__exit__.called):
        return MagicMock(si_pid=child.pid)
os.waitid = exited
os.killpg = MagicMock(side_effect=ProcessLookupError if scenario == 'missing' else None)
try:
    exec(source, {})
except SystemExit as result:
    print(json.dumps([result.code, call(b'1') in conn.sendall.call_args_list, call(child.pid, signal.SIGTERM) in os.killpg.call_args_list]))`

for (const [scenario, ack, sent] of [['exited', false, false], ['missing', false, true], ['live', true, true]]) {
  test(`RUN-02 SSH 监护：${scenario} 仅主命令存活且成功发信时返回停止回执`, { skip: !hasPython }, () => {
    const result = spawnSync(python, ['-I', '-c', superviseOnce, scenario], { input: sshHostRun(command), encoding: 'utf8', timeout: 5000 })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), [19, ack, sent])
  })
}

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
