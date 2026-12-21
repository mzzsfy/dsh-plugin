import { supportsWslHost } from './targets.mjs'

const probeOptions = { timeout: 5 * 1000, shell: false, windowsHide: true }
const DOCKER_ENDPOINTS = Object.freeze({
  win32: 'npipe:////./pipe/docker_engine',
  default: 'unix:///var/run/docker.sock',
})
function localDockerEndpoint(platform) {
  return DOCKER_ENDPOINTS[platform] ?? DOCKER_ENDPOINTS.default
}

function localDockerEnvironment(environment = process.env) {
  const clean = {}
  for (const [key, value] of Object.entries(environment ?? {})) {
    if (key.toUpperCase().startsWith('DOCKER_')) continue
    clean[key] = value
  }
  return clean
}

async function probeWsl(run, platform) {
  if (!supportsWslHost(platform)) {
    return { available: false, reason: '仅 Windows 主机支持 WSL', distros: [] }
  }
  try {
    const { stdout } = await run('wsl.exe', ['-l', '-q'], { ...probeOptions, encoding: 'utf16le' })
    const distros = stdout.replaceAll('\0', '').split('\n').map(line => line.trim()).filter(Boolean).sort()
    return { available: true, reason: null, distros }
  } catch {
    return { available: false, reason: '无法读取 WSL 发行版列表，请检查 WSL 是否已安装并启用', distros: [] }
  }
}

async function probeDocker(run, platform, environment) {
  try {
    const { stdout } = await run('docker', ['--host', localDockerEndpoint(platform), 'version', '--format', '{{.Server.Version}}'], {
      ...probeOptions,
      encoding: 'utf8',
      env: localDockerEnvironment(environment),
    })
    const version = stdout.trim()
    if (!version) return { available: false, reason: 'Docker 未返回服务端版本', version: null }
    return { available: true, reason: null, version }
  } catch (error) {
    const reason = error?.code === 'ENOENT' ? '未找到 Docker 命令' : '无法读取 Docker 服务端版本，请检查服务是否已启动'
    return { available: false, reason, version: null }
  }
}

export async function localEnvironments({ run, platform = process.platform, environment = process.env }) {
  const [wsl, docker] = await Promise.all([probeWsl(run, platform), probeDocker(run, platform, environment)])
  return { wsl, docker }
}
