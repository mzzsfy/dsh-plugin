// SSH 主机每个实例用一个前台监护进程。只有它持有子进程，控制端不读 PID，也不扫描其他任务。
import { posixQuote } from './posix-quote.mjs'

const python = (source, ...args) => `exec python3 -I -c ${[source, ...args].map(posixQuote).join(' ')}`
const idOf = id => {
  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) throw new Error('无效的 SSH 实例标识')
  return id
}
const dirOf = cwd => {
  if (typeof cwd !== 'string' || !cwd.startsWith('/') || /[\0\r\n\\]/.test(cwd)) throw new Error('SSH 主机工作目录须为绝对路径')
  return cwd
}

export function sshHostProbe(cwd) {
  return python(`import os, socket, sys
if not sys.platform.startswith("linux") or sys.version_info < (3, 8) or not os.access("/tmp", os.W_OK | os.X_OK):
    sys.exit(4)
os.chdir(sys.argv[1])
print("ready")`, dirOf(cwd))
}

const endpoint = `import os, socket, sys
root = "/tmp/dsh-rd-%d-%s" % (os.getuid(), sys.argv[1])
address = root + "/control"
`

// 先占用私有端点再启动。保留进程组首进程的退出事实，直到清理完同组后代才回收 PID。
const supervise = endpoint + `import json, signal, subprocess
from contextlib import ExitStack
cwd, command, values, binary = sys.argv[2:]
env = dict(os.environ, **json.loads(values))
if binary:
    env["PATH"] = binary + ":" + env.get("PATH", os.defpath)
os.chdir(cwd)
with ExitStack() as cleanup, socket.socket(socket.AF_UNIX) as listener:
    os.mkdir(root, 0o700)
    cleanup.callback(os.rmdir, root)
    listener.bind(address)
    cleanup.callback(os.unlink, address)
    listener.listen(4)
    listener.settimeout(0.1)
    child = subprocess.Popen(["/bin/sh", "-c", command], stdin=subprocess.DEVNULL, env=env, start_new_session=True)
    def exited():
        status = os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
        return status and status.si_pid == child.pid
    def send(sig, frame=None):
        try:
            os.killpg(child.pid, sig)
            return True
        except ProcessLookupError:
            return False
    signal.signal(signal.SIGHUP, send)
    signal.signal(signal.SIGTERM, send)
    try:
        while not exited():
            try:
                conn, _ = listener.accept()
                with conn:
                    conn.settimeout(1)
                    action = conn.recv(1)
                    if action in (b"t", b"k"):
                        if exited(): break
                        if not send(signal.SIGTERM if action == b"t" else signal.SIGKILL): continue
                    elif action != b"i": continue
                    conn.sendall(b"1")
            except (socket.timeout, ConnectionError):
                continue
    finally:
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        send(signal.SIGKILL)
        code = child.wait()
sys.exit(code if code >= 0 else 128 - code)`

export function sshHostRun({ instance, cwd, composed, env = {}, binDir }) {
  if (typeof composed !== 'string' || !composed.trim() || composed.includes('\0')) throw new Error('无效的 SSH 运行命令')
  for (const [key, value] of Object.entries(env)) {
    if (!/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(key) || typeof value !== 'string' || value.includes('\0')) throw new Error('无效的 SSH 环境变量')
  }
  return python(supervise, idOf(instance), dirOf(cwd), composed, JSON.stringify(env), binDir ?? '')
}

// 端点残损、权限错误或超时都不能作为任务已退出的依据。
const control = endpoint + `import stat
try:
    info = os.lstat(root)
except FileNotFoundError:
    print("dsh-rd: absent", file=sys.stderr)
    sys.exit(3)
if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
    sys.exit(4)
with socket.socket(socket.AF_UNIX) as conn:
    conn.settimeout(2)
    conn.connect(address)
    conn.sendall(sys.argv[2].encode())
    if conn.recv(1) != b"1": sys.exit(4)`

export function sshHostControl(instance, action) {
  const actions = { inspect: 'i', stop: 't', kill: 'k' }
  if (!Object.hasOwn(actions, action)) throw new Error('无效的 SSH 控制操作')
  return python(control, idOf(instance), actions[action])
}
