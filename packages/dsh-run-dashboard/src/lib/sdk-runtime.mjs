// 只有显式绑定的安装实例才固定工具目录。字段指定的产物相对于工作目录，不能从 PATH 取同名程序。
import { posix } from 'node:path'
import { resolveSdkCommand, sdkProfileOf } from '../model/sdk-profile.js'
import { buildInvocation, mergeEnv, newCarrierInstance, posixQuote, resolveConfigTarget, stopCarrierArgv } from './targets.mjs'
import { projectRootOf } from './remote-project.mjs'
import { localSdkProgram, sdkInvocation } from './sdk-launcher.mjs'
import { sshControl } from './ssh.mjs'

export function sdkProgramOf({ target, sdk }, template, command) {
  if (!template || /[\\/]/.test(command)) return command
  if (typeof template.executable !== 'string') return `./${command}`
  if (!sdk) return command
  return target.type === 'local' ? localSdkProgram(sdk.binDir, command) : posix.join(sdk.binDir, command)
}

export function sdkToolsAvailable(settings, config, bound) {
  if (!bound.sdk || !config.sdkProfileId || bound.target.type !== 'local') return true
  const profile = sdkProfileOf(settings, config.sdkProfileId)
  const tools = [profile?.run]
  if (!config.build && config.hooks?.some(hook => hook.kind === 'build')) tools.push(profile?.build)
  return tools.every(tool => typeof tool?.executable !== 'string' || sdkProgramOf(bound, tool, tool.executable) !== null)
}

const PROBE_TIMEOUT_MS = 10_000
const MAX_VERSION_BYTES = 4096
const MAX_VERSION_CHARS = 256

async function preview(stream) {
  const parts = []
  let remaining = MAX_VERSION_BYTES
  for await (const chunk of stream) {
    if (remaining <= 0) continue
    const bytes = Buffer.from(chunk).subarray(0, remaining)
    parts.push(bytes)
    remaining -= bytes.length
  }
  return Buffer.concat(parts).toString('utf8').trim()
}

// 版本检测只读已保存实例，不接收浏览器提供的命令、参数或环境。探测进程不产生运行记录。
export async function probeSdk({ settings, sdkId, launch, processes, passwordOf, signal }) {
  const unavailable = { ok: false, reason: 'sdk-unavailable' }
  if (typeof sdkId !== 'string' || !sdkId) return unavailable
  const bound = resolveConfigTarget(settings, { sdkId })
  if (!bound.ok) return { ok: false, reason: bound.reason }
  const { sdk, target } = bound
  const profile = sdkProfileOf(settings, sdk.type)
  if (!profile?.version) return unavailable
  const spec = resolveSdkCommand(profile, 'version', {})
  if (!spec.ok) return unavailable
  const command = sdkProgramOf(bound, profile.version, spec.command)
  if (!command) return unavailable
  const instance = newCarrierInstance()
  const platform = process.platform === 'win32' ? 'windows' : 'posix'
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)])
  const aborted = Promise.withResolvers()
  const cancel = () => aborted.resolve(null)
  deadline.addEventListener('abort', cancel, { once: true })
  let child
  try {
    const raw = target.type === 'local'
      ? sdkInvocation(command, spec.args, { cwd: sdk.binDir, env: mergeEnv({ base: process.env, sdk, overrides: {}, platform }) })
      // 版本探测不属于任何一次运行:用目标默认根当工作目录
      : buildInvocation({ target, sdk, instance, platform, hostEnv: process.env, envOverrides: sdk.env ?? {},
          targetCwd: projectRootOf(target, undefined), mountRoot: projectRootOf(target, undefined),
          composed: [command, ...spec.args].map(posixQuote).join(' ') })
    const invocation = await processes.materializeInvocation(instance, raw, 'version')
    if (deadline.aborted) return unavailable
    child = launch(invocation.kind === 'ssh' ? invocation : { argv: invocation.argv, env: invocation.env, cwd: invocation.cwd,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }, graceMs: 1000 })
    const completed = Promise.all([child.done, preview(child.stdout), preview(child.stderr)])
    const result = await Promise.race([completed, aborted.promise])
    if (!result) return { ok: false, reason: 'probe-timeout' }
    const [status, stdout, stderr] = result
    if (status.exitCode !== 0) return { ok: false, reason: status.reason ?? 'sdk-unavailable' }
    const version = (stdout || stderr).split(/[\r\n]/, 1)[0].slice(0, MAX_VERSION_CHARS)
    return version ? { ok: true, version } : unavailable
  } catch {
    return unavailable
  } finally {
    deadline.removeEventListener('abort', cancel)
    if (deadline.aborted && child) {
      try { child.terminate({ force: true }) } catch { /* 进程已退出 */ }
      const removal = stopCarrierArgv({ target, instance })
      if (removal) {
        try {
          if (target.type === 'docker-remote' || target.type === 'ssh') await sshControl(target.server ?? target, removal.at(-1), passwordOf)
          else launch({ argv: removal, env: process.env, stdio: { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' } }).done.catch(() => {})
        } catch { /* 仅回收本次检测承载；连接不可用时保留超时结果 */ }
      }
    }
    await processes.dropScriptFile(instance)
  }
}
