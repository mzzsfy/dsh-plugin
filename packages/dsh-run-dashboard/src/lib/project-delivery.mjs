import { posixQuote } from './posix-quote.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, realpath, open } from 'node:fs/promises'
import { join, resolve, relative, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { runPrepare, DEFAULT_STEP_TIMEOUT_MS } from './prepare.mjs'
import { sshControl } from './ssh.mjs'

const MAX_ARTIFACT = 64 * 1024 * 1024
const MAX_DIAGNOSTIC = 4096

export async function linuxArchitecture(server, passwordOf) {
  const result = await sshControl(server, 'uname -sm', passwordOf).catch(() => null)
  if (!result) throw new Error('无法通过 SSH 检测目标平台，请核对连接和 uname 命令。')
  const arch = new Map([['Linux x86_64', 'amd64'], ['Linux aarch64', 'arm64']]).get(result.stdout.trim().split('\n').at(-1))
  if (!arch) throw new Error('仅支持目标为 Linux amd64 或 arm64 的纯 Go 本机构建。')
  return arch
}

// 编译器输出与用户工程隔离；不从项目已有的 bin、忽略目录或上一次运行读取产物。
export async function buildGoArtifact({ workspace, dir, build, path, arch, spawnProcess, signal }) {
  const cwd = resolve(workspace, dir)
  const base = await realpath(workspace)
  const source = resolve(cwd, build.source)
  const rel = relative(base, await realpath(source))
  if (rel === '..' || rel.startsWith(`..${sep}`) || resolve(base, rel) !== source || await realpath(cwd) !== cwd) throw new Error('Go 本机构建入口不能越出工作区或经过链接。')
  const temp = await mkdtemp(join(tmpdir(), 'dsh-rd-go-'))
  try {
    const output = join(temp, 'app')
    const env = { ...process.env, GOOS: 'linux', GOARCH: arch, CGO_ENABLED: '0', GOFLAGS: '' }
    const input = build.source.replaceAll('\\', '/')
    const argv = ['go', 'build', ...build.flags, '-o', output, input === '.' || input.startsWith('./') ? input : `./${input}`]
    let diagnostic = ''
    const result = await runPrepare({
      steps: [{ kind: 'build', timeoutMs: 5 * DEFAULT_STEP_TIMEOUT_MS }],
      compose: () => '', makeInvocation: () => ({ argv, env, cwd }),
      spawnProcess: spec => { signal?.throwIfAborted(); return spawnProcess(spec) },
      killTree: child => child.terminate(),
      onStarted: ({ child }) => {
        const stop = () => child.terminate()
        signal?.addEventListener('abort', stop, { once: true })
        if (signal?.aborted) stop()
        const clear = () => signal?.removeEventListener('abort', stop)
        child.done.then(clear, clear)
      },
      onOutput: chunk => { diagnostic = (diagnostic + chunk.toString()).slice(-MAX_DIAGNOSTIC) },
    })
    if (signal?.aborted) throw new Error('本机构建已取消。')
    if (!result.ok) throw new Error(`Go 本机构建失败：${diagnostic.trim() || result.reason}`)
    const handle = await open(output, 'r')
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.nlink !== 1 || info.size > MAX_ARTIFACT || await realpath(output) !== output) throw new Error('Go 产物异常或超过大小限制。')
      const data = await handle.readFile()
      if (data.length !== info.size || data.length < 20 || data.readUInt32BE() !== 0x7f454c46 || data.readUInt16LE(18) !== (arch === 'amd64' ? 62 : 183)) throw new Error('未生成兼容目标平台的 Linux 可执行文件。')
      return { path, data, executable: true, artifact: true, sha256: createHash('sha256').update(data).digest('hex') }
    } finally { await handle.close() }
  } finally { await rm(temp, { force: true, recursive: true, maxRetries: 3 }) }
}

// 每次运行只写独占目录，校验通过后才发布 files。清理命令只接受本次生成的标识。
// Git for Windows SSH 可能折叠命令中的连续反斜杠，接收端用 chr(92) 构造该字符。
export const receiverSource = String.raw`import base64, hashlib, json, os, shutil, stat, sys
from pathlib import Path
base, token, action = sys.argv[1:]
if len(token) != 32 or any(c not in '0123456789abcdef' for c in token): sys.exit(2)
root = Path(base) / ('dsh-rd-project-' + token)
owned = root / 'owner'
if action == 'drop':
    try: info = root.lstat()
    except FileNotFoundError: sys.exit(0)
    if not stat.S_ISDIR(info.st_mode): sys.exit(3)
    if os.name == 'posix' and (info.st_uid != os.getuid() or info.st_mode & 0o077): sys.exit(3)
    if not stat.S_ISREG(owned.lstat().st_mode) or owned.read_bytes() != token.encode(): sys.exit(3)
    shutil.rmtree(root)
    sys.exit(0)
if action != 'put': sys.exit(2)
manifest = json.load(sys.stdin.buffer)
files, directories = manifest['files'], manifest['directories']
if not isinstance(files, list) or not 1 <= len(files) <= 128 or not isinstance(directories, list): sys.exit(2)
backslash = chr(92)
def relative(path):
    if not isinstance(path, str) or backslash in path or ':' in path or any(not p or p.startswith('.') for p in path.split('/')): raise ValueError()
    return path
os.umask(0o077)
root.mkdir(mode=0o700)
try:
    owned.write_bytes(token.encode())
    staging = root / 'incoming'
    staging.mkdir()
    remaining = 8 * 1024 * 1024
    artifact_limit = ${MAX_ARTIFACT}
    for item in files:
        target = staging / relative(item['path'])
        data = base64.b64decode(item['data'], validate=True)
        if item.get('artifact') is True:
            if not item['executable'] or len(data) > artifact_limit or not data.startswith(bytes([127])+b'ELF'): sys.exit(2)
            artifact_limit = 0
        else:
            remaining -= len(data)
        if remaining < 0 or not isinstance(item['executable'], bool): raise ValueError()
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open('xb') as out: out.write(data)
        if hashlib.sha256(target.read_bytes()).hexdigest() != item['sha256']: raise ValueError()
        if item['executable']: target.chmod(0o700)
    for directory in directories:
        if not (staging / relative(directory)).is_dir(): raise ValueError()
    staging.rename(root / 'files')
    print('ready:' + token, flush=True)
except BaseException:
    shutil.rmtree(root)
    raise`

export function deliveryCommand(action, id) {
  if (!['put', 'drop'].includes(action) || typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) throw new Error('无效的项目交付操作')
  return `exec python3 -I -c ${[receiverSource, '/tmp', id, action].map(posixQuote).join(' ')}`
}

export function deliveryInput({ files }, directories = []) {
  return Buffer.from(JSON.stringify({ directories, files: files.map(({ path, data, sha256, executable, artifact }) => ({ path, data: data.toString('base64'), sha256, executable, artifact })) }))
}

export async function deliverProject(server, passwordOf, snapshot, directories) {
  const id = randomUUID().replaceAll('-', '')
  const drop = async () => {
    try { await sshControl(server, deliveryCommand('drop', id), passwordOf); return true }
    catch { return false }
  }
  try {
    const result = await sshControl(server, deliveryCommand('put', id), passwordOf, deliveryInput(snapshot, directories))
    if (result.stdout.trim() === `ready:${id}`) return { ok: true, id, root: `/tmp/dsh-rd-project-${id}/files`, drop }
  } catch { /* 仅呈现受控错误，不转发接收端诊断。 */ }
  const removed = await drop()
  return { ok: false, code: 'target/unavailable', reason: 'project-unavailable', detail: removed
    ? '文件交付未通过校验，请检查主机上的 Python 3、临时目录和网络。'
    : '文件交付失败，无法确认临时副本已清理。请检查主机连接和临时目录。' }
}
