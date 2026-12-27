import { createHash } from 'node:crypto'
import { windowsInit } from './project-init-win.mjs'
import { projectPaths } from './project-snapshot.mjs'
import { posixQuote } from './posix-quote.mjs'
import { isContainerTargetType } from './targets.mjs'

const marker = '.dsh-rd-init'

// 路径只作参数，监听文件允许暂缺，缺失与空文件不同。
function posixScript({ command, watch, seed, cacheKey, auto, kind, python }, target, strategy) {
  const directory = python ? '.venv' : kind === 'node' ? 'node_modules' : '.'
  const shared = strategy === 'shared' && target.type !== 'local' && directory !== '.'
  // 安装器会清空依赖目录。中断凭据须留在目录外，同时绑定实际目录，不能认领同名替换物。
  const pending = `${marker}-${directory}-pending`
  // 任意脚本的产物未必写在挂载目录中，不能凭项目根的标记跳过新容器中的初始化。
  if (directory === '.' && isContainerTargetType(target.type)) return command
  return `set -e
deny() { echo "dsh: ${directory} 不属于当前运行环境，请检查依赖目录或禁用初始化。" >&2; exit 1; }
fingerprint() {
  inputs=${seed}
  for file in ${watch.map(posixQuote).join(' ')}; do
    current=$file
    while :; do
      [ ! -L "$current" ] || deny
      case "$current" in */*) current=\${current%/*} ;; *) break ;; esac
    done
    if [ -f "$file" ]; then
      digest=$(sha256sum < "$file") || exit 1
      inputs="$inputs:\${digest%% *}"
    elif [ -e "$file" ]; then
      deny
    else
      inputs="$inputs:-"
    fi
  done
  digest=$(printf %s "$inputs" | sha256sum) || exit 1
  printf %s "${cacheKey}:\${digest%% *}"
}
stamp=${directory}/${marker}
check() {
  [ ! -L ${directory} ] && [ ! -L "$stamp" ] || deny
  if [ -e "$stamp" ] && [ ! -f "$stamp" ]; then deny; fi
}
save() {
  check
  if [ -f "$stamp" ]; then rm "$stamp"; fi
  (set -C; printf %s "$1" > "$stamp")
}
check
previous=
if [ -f "$stamp" ]; then previous=$(cat "$stamp"); fi
expected=$(fingerprint)
if [ ${shared} = true ]; then
  pending=${pending}
  [ ! -L "$pending" ] || deny
  if [ -e "$pending" ] && [ ! -f "$pending" ]; then deny; fi
  if [ ! -e ${directory} ]; then
    if [ -f "$pending" ]; then
      case "$(cat "$pending")" in ${cacheKey}:*) rm "$pending" ;; *) deny ;; esac
    fi
    mkdir ${directory}
  elif [ ! -f "$pending" ] && [ -z "$previous" ]; then deny; fi
  [ -d ${directory} ] && [ ! -L ${directory} ] || deny
  id=$(stat -c '%d:%i' ${directory})
  claim=${cacheKey}:$id
  if [ -f "$pending" ]; then
    [ "$(cat "$pending")" = "$claim" ] || deny
  fi
  case "$previous" in ''|${cacheKey}:*) ;; *) deny ;; esac
fi
if [ ${auto} = true ] && [ "$previous" = "$expected" ]${python ? ' && [ -x .venv/bin/python ]' : ''}; then
  if [ ${shared} = true ] && [ -f "$pending" ]; then rm "$pending"; fi
  exit 0
fi
if [ ${shared} = true ] && [ ! -e "$pending" ]; then (set -C; printf %s "$claim" > "$pending"); fi
if [ -d ${directory} ]; then save ${cacheKey}:pending; fi
status=0
sh -c ${posixQuote(command)} || status=$?
if [ -d ${directory} ]; then
  if [ ${shared} = true ]; then
    check
    [ "$(stat -c '%d:%i' ${directory})" = "$id" ] || deny
  fi
  if [ "$status" = 0 ]; then expected=$(fingerprint); save "$expected"; else save ${cacheKey}:pending; fi
fi
if [ ${shared} = true ]; then rm "$pending"; fi
exit "$status"`
}

export function initStep({ plan, target }) {
  const init = plan?.init
  if (!init?.command?.trim() || init.policy === 'off') return null
  const windows = target.type === 'local' && process.platform === 'win32'
  const venv = plan.kind === 'python' && /(?:^|[\s'"/\\])\.venv(?:[\s'"/\\]|$)/.test(init.command)
  const python = venv ? (windows ? '.venv\\Scripts\\python.exe' : '.venv/bin/python') : undefined
  if (init.policy === 'manual' && !plan.force) return python ? { command: '', python } : null
  const { cacheKey } = plan
  if (!/^[a-f0-9]{64}$/.test(cacheKey)) throw new Error('无效的初始化身份')
  const watch = init.watch?.length ? projectPaths(init.watch) : []
  const seed = createHash('sha256').update(JSON.stringify([plan.kind, init.policy, init.command, watch])).digest('hex')
  const options = { command: init.command, watch, seed, cacheKey, auto: init.policy === 'auto' && !plan.force, kind: plan.kind, python: venv }
  const command = windows ? windowsInit(options) : posixScript(options, target, plan.strategy)
  return python ? { command, python } : { command }
}
