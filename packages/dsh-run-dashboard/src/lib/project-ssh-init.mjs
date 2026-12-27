import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { posixQuote } from './posix-quote.mjs'

// 只复用已知安装器的依赖目录。Node 保留相对链接、复制到本轮副本；venv 的入口
// 脚本带绝对路径，始终在固定目录创建，绝不搬迁或引用上一轮项目副本。
const installer = `import fcntl, json, os, shutil, stat, subprocess, sys
from pathlib import Path
key, expected, mode, kind, command = sys.argv[1:]
os.umask(0o077)
cache = Path('/tmp') / ('dsh-rd-deps-' + key)
cache.mkdir(mode=0o700, exist_ok=True)
info = cache.lstat()
if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
    sys.exit('dsh: 依赖缓存目录身份不符。')
lock = os.open(cache, os.O_DIRECTORY | os.O_NOFOLLOW)
fcntl.flock(lock, fcntl.LOCK_EX)
venv = kind == 'python'
local = Path('.venv' if venv else 'node_modules')
saved = cache / local
stamp = saved / '.dsh-rd-init'
if local.is_symlink() or local.exists() or saved.is_symlink() or stamp.is_symlink():
    sys.exit('dsh: 依赖目录或标记异常。')
if mode in ('auto', 'manual') and stamp.is_file() and stamp.stat().st_size == len(expected) and stamp.read_text() == expected and (not venv or os.access(saved / 'bin/python', os.X_OK)):
    if venv: local.symlink_to(saved, target_is_directory=True)
    else: shutil.copytree(saved, local, symlinks=True)
    print('dsh: 已复用目标依赖。')
    sys.exit(0)
if mode == 'manual': sys.exit('dsh: 未找到匹配的目标依赖，请请求重新初始化。')
if saved.exists(): shutil.rmtree(saved)
if venv:
    command = command.replace('.venv', str(saved))
    local.symlink_to(saved, target_is_directory=True)
status = subprocess.call(['/bin/sh', '-c', command])
if status: sys.exit(status)
if venv:
    if saved.is_symlink() or not os.access(saved / 'bin/python', os.X_OK): sys.exit('dsh: 虚拟环境创建失败。')
else:
    if local.is_symlink(): sys.exit('dsh: 依赖目录不能是链接。')
    if command.startswith('npm ') and not local.exists():
        manifest = json.loads(Path('package.json').read_bytes())
        if not any(manifest.get(name) for name in ('dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'workspaces')):
            local.mkdir()
    if not local.is_dir(): sys.exit(0)
    shutil.copytree(local, saved, symlinks=True)
with stamp.open('x') as output: output.write(expected)`

export function sshDependencyKey({ kind, root, init }, snapshot) {
  if (init.policy === 'off') return
  const known = kind === 'node' && /^(?:npm (?:ci|install)|(?:pnpm|yarn) install(?: --frozen-lockfile)?)$/.test(init.command)
    || kind === 'python' && init.command === 'python3 -m venv .venv && .venv/bin/python -m pip install -r requirements.txt'
  if (!known) return
  const files = new Map(snapshot.files.map(file => [file.path, file.sha256]))
  const watched = init.watch.map(path => files.get(posix.join(root, path)) ?? null)
  return createHash('sha256').update(JSON.stringify([kind, init, watched])).digest('hex')
}

export function sshInit({ cacheKey, dependencyKey, init, force, kind }) {
  const args = [installer, cacheKey, dependencyKey, force ? 'always' : init.policy, kind, init.command]
  const command = `exec python3 -I -c ${args.map(posixQuote).join(' ')}`
  return kind === 'python' ? { command, python: '.venv/bin/python' } : { command }
}
