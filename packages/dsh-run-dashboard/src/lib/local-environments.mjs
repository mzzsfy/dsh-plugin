import { localEngineArgv, localEngineEnv } from './local-engine.mjs'
import { validDockerDistro } from './settings.mjs'
import { supportsWslHost } from './targets.mjs'

const probeOptions = { timeout: 5 * 1000, shell: false, windowsHide: true }
const unavailable = reason => ({ available: false, reason, version: null })

const REMOTE_PROBE_CONCURRENCY = 4
const authFailures = new Set(['ssh-auth-failed', 'credentials-unavailable', 'identity-file-unreadable', 'certificate-file-unreadable', 'ssh-agent-unavailable'])

// 调用方先分页；只探测本页目标，单个连接失败不影响其余结果。
export async function probeRemotePage(page, probe) {
  const items = []
  const pending = page.items.entries()
  const worker = async () => {
    for (const [index, target] of pending) {
      let result
      try { result = await probe(target) } catch { result = { ok: false } }
      const available = result.ok === true
      const reason = available ? null : result.reason === 'docker-missing' ? 'docker-missing'
        : authFailures.has(result.reason) ? 'ssh-auth-failed' : 'ssh-unreachable'
      items[index] = { targetId: target.targetId, targetLabel: target.name, available, reason }
    }
  }
  await Promise.all(Array.from({ length: Math.min(REMOTE_PROBE_CONCURRENCY, page.items.length) }, worker))
  return { ...page, items }
}

async function probeWsl(run, platform, env) {
  if (!supportsWslHost(platform)) {
    return { available: false, reason: '仅 Windows 主机支持 WSL', distros: [] }
  }
  try {
    const { stdout } = await run('wsl.exe', ['-l', '-q'], { ...probeOptions, encoding: 'utf16le', env })
    const distros = stdout.replaceAll('\0', '').split('\n').map(line => line.trim()).filter(Boolean).sort()
    return { available: true, reason: null, distros }
  } catch {
    return { available: false, reason: '无法读取 WSL 发行版列表，请检查 WSL 是否已安装并启用', distros: [] }
  }
}

function dockerStatus(stdout) {
  const match = /^((?:\d+:)?v?\d+\.\d[\w.:+~-]*) (\w+)$/.exec(stdout.trim())
  if (!match) return unavailable('Docker 未返回有效的服务端版本和系统类型')
  const [, version, os] = match
  if (os === 'windows') return unavailable('当前为 Windows 容器模式，请切换到 Linux 容器模式')
  if (os !== 'linux') return unavailable('仅支持 Linux 容器引擎')
  return { available: true, reason: null, version }
}

export async function probeLocalEngine({ run, engine, distro, platform = process.platform, environment = process.env }) {
  if (!['docker-local', 'docker-wsl', 'wslc'].includes(engine)) return unavailable('不支持的本机容器引擎')
  if (engine === 'wslc' && !supportsWslHost(platform)) return unavailable('仅 Windows 主机支持 WSLC')
  if (engine !== 'docker-wsl' && distro !== undefined) return unavailable('该引擎不接受 WSL 发行版参数')
  const target = { type: engine }
  const env = localEngineEnv(target, environment)
  if (engine === 'docker-wsl') {
    if (!validDockerDistro(distro)) return unavailable('请选择有效的 WSL 发行版')
    const wsl = await probeWsl(run, platform, env)
    if (!wsl.available) return unavailable(wsl.reason)
    target.distro = distro.trim()
    if (!wsl.distros.includes(target.distro)) return unavailable('所选 WSL 发行版未安装，请重新选择')
  }
  const command = engine === 'wslc' ? ['info'] : ['version', '--format', '{{.Server.Version}} {{.Server.Os}}']
  const [file, ...args] = localEngineArgv(target, command, platform)
  try {
    const { stdout } = await run(file, args, { ...probeOptions, encoding: 'utf8', env })
    if (engine !== 'wslc') return dockerStatus(stdout)
    // WSLC 的 info 需要引擎应答，不向调用方转发系统信息。
    if (!stdout.trim()) return unavailable('WSLC 未返回引擎信息')
    return { available: true, reason: null, version: null }
  } catch (error) {
    if (engine === 'wslc') return unavailable(error?.code === 'ENOENT' ? '未找到 WSLC 命令' : '无法连接 WSLC 引擎，请检查 WSL 容器服务')
    if (engine === 'docker-wsl') return unavailable('无法连接所选发行版的 Docker，请检查命令、服务和套接字权限')
    const reason = error?.code === 'ENOENT' ? '未找到 Docker 命令' : '无法读取 Docker 服务端版本，请检查服务是否已启动'
    return unavailable(reason)
  }
}

export async function localEnvironments({ run, section, platform = process.platform, environment = process.env }) {
  if (section === 'wsl') return { wsl: await probeWsl(run, platform, environment) }
  const localDocker = probeLocalEngine({ run, engine: 'docker-local', platform, environment })
  if (section === 'docker') return { docker: await localDocker }
  const [wsl, docker] = await Promise.all([probeWsl(run, platform, environment), localDocker])
  return { wsl, docker }
}
