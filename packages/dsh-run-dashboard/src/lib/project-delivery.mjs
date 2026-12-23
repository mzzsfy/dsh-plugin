import { posixQuote } from './posix-quote.mjs'
import { randomUUID } from 'node:crypto'
import { sshControl } from './ssh.mjs'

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
    for item in files:
        target = staging / relative(item['path'])
        data = base64.b64decode(item['data'], validate=True)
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
  return Buffer.from(JSON.stringify({ directories, files: files.map(({ path, data, sha256, executable }) => ({ path, data: data.toString('base64'), sha256, executable })) }))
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
