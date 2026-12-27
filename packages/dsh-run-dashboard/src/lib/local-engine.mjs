import { validDockerDistro } from './settings.mjs'

// 探测、镜像操作、执行和回收必须使用同一端点，不跟随用户切换的 Docker Context。
const PIPE = 'npipe:////./pipe/docker_engine'
const SOCKET = 'unix:///var/run/docker.sock'

export function inDistro(distro, args) {
  if (!validDockerDistro(distro)) throw new Error('请选择有效的 WSL 发行版')
  return ['wsl.exe', '-d', distro.trim(), '--exec', ...args]
}

export function localEngineArgv(target, args, platform = process.platform) {
  switch (target.type) {
    case 'wslc': return ['wslc', ...args]
    case 'docker-local': return ['docker', '--host', platform === 'win32' ? PIPE : SOCKET, ...args]
    case 'docker-wsl': return inDistro(target.distro, ['docker', '--host', SOCKET, ...args])
    default: throw new Error('未知的本机容器引擎')
  }
}

// 由所选发行版解析盘符和 automount.root。变量只走位置参数，不拼进 shell 源码。
const WSL_RUN = `set -e
workspace=$1; destination=$2; logs=$3; logRoot=$4; shift 4
mount_dir() {
  dir=$(wslpath -a -u "$1") || exit 1
  case "$dir" in /*) ;; *) exit 1 ;; esac
  if [ ! -d "$dir" ]; then echo 'WSL 无法访问挂载目录，请检查磁盘挂载和目录权限。' >&2; exit 1; fi
  printf '%s' "$dir"
}
if [ -n "$workspace" ]; then
  sourceDir=$(mount_dir "$workspace")
  set -- -v "$sourceDir:$destination" "$@"
fi
if [ -n "$logs" ]; then
  logDir=$(mount_dir "$logs")
  set -- -v "$logDir:$logRoot" "$@"
fi
exec docker --host "${SOCKET}" run "$@"`

export function wslDockerRun(target, args, workspace, destination, logs, logRoot) {
  return inDistro(target.distro, ['sh', '-c', WSL_RUN, 'dsh-docker', workspace ?? '', destination, logs ?? '', logRoot, ...args])
}

export function localEngineEnv(target, environment = process.env, { managed = false } = {}) {
  if (!['docker-local', 'docker-wsl', 'wslc'].includes(target.type)) return environment
  const env = { ...environment }
  // execFile 用传入的整份环境；宿主 subprocess 在父环境上合并，须显式清除继承项。
  for (const key of Object.keys(env)) {
    if (!/^(?:DOCKER_|WSLENV$)/i.test(key)) continue
    if (managed) env[key] = undefined
    else delete env[key]
  }
  return env
}
