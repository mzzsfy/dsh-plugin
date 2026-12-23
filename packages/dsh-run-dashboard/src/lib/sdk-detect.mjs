// 本机 SDK 探测:按 SDK 类型在常见安装位置与 PATH 上找该工具链的版本可执行程序。
// 只读文件系统并试跑一次版本命令,不写设置、不产生运行记录;找不到就是空列表。
import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, delimiter, resolve } from 'node:path'
import { resolveSdkCommand } from '../model/sdk-profile.js'
import { localSdkProgram } from './sdk-launcher.mjs'

// 每个 SDK 类型的常见安装布局:环境变量、要展开的目录(以 * 结尾表示扫其下一层)。
// 只列主流工具链,其余类型靠 PATH 命中。
const COMMON_ROOTS = Object.freeze({
  java: {
    env: ['JAVA_HOME'],
    dirs: ['~/.sdkman/candidates/java/*', '/usr/lib/jvm/*', '/Library/Java/JavaVirtualMachines/*/Contents/Home', 'C:/Program Files/Java/*', 'C:/Program Files/Eclipse Adoptium/*', 'C:/Program Files/Microsoft/*'],
  },
  'java-jar': {
    env: ['JAVA_HOME'],
    dirs: ['~/.sdkman/candidates/java/*', '/usr/lib/jvm/*', 'C:/Program Files/Java/*'],
  },
  node: {
    env: ['NVM_HOME', 'NVM_SYMLINK'],
    dirs: ['~/.nvm/versions/node/*', 'C:/nvm4w/nodejs/*', 'C:/Program Files/nodejs'],
  },
  python: {
    env: ['PYENV_ROOT', 'CONDA_PREFIX'],
    dirs: ['~/.pyenv/versions/*', '~/miniconda3/envs/*', '~/anaconda3/envs/*', 'C:/Python*'],
  },
  go: {
    env: ['GOROOT'],
    dirs: ['/usr/local/go', 'C:/Program Files/Go'],
  },
  rust: {
    env: ['CARGO_HOME'],
    dirs: ['~/.cargo/bin', '~/.rustup/toolchains/*/bin'],
  },
  csharp: {
    env: ['DOTNET_ROOT'],
    dirs: ['/usr/share/dotnet', 'C:/Program Files/dotnet'],
  },
  fsharp: {
    env: ['DOTNET_ROOT'],
    dirs: ['/usr/share/dotnet', 'C:/Program Files/dotnet'],
  },
  ruby: {
    env: ['RBENV_ROOT'],
    dirs: ['~/.rbenv/versions/*', '~/.rvm/rubies/*', 'C:/Ruby*'],
  },
  php: {
    env: ['PHP_ROOT'],
    dirs: ['/usr/local/php*', 'C:/php/*'],
  },
  deno: {
    env: ['DENO_INSTALL'],
    dirs: ['~/.deno/bin'],
  },
  bun: {
    env: ['BUN_INSTALL'],
    dirs: ['~/.bun/bin'],
  },
  typescript: {
    env: [],
    dirs: ['~/.nvm/versions/node/*/bin', 'C:/nvm4w/nodejs'],
  },
})

const listDirs = (root) => {
  try {
    return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => join(root, entry.name))
  } catch {
    return []
  }
}

const expandHome = (path) => (path.startsWith('~') ? join(homedir(), path.slice(1)) : path)

// 展开一条根路径:以 * 结尾表示扫其下一层目录
const expandRoot = (pattern) => {
  const path = expandHome(pattern)
  if (!path.endsWith('*')) return [path]
  const base = path.slice(0, -1)
  return listDirs(base)
}

/**
 * 本机探测某类型 SDK 的候选安装目录。
 * scanDirs 缺省取 COMMON_ROOTS[type].dirs:测试可传入空数组,让探测只依赖注入的 env,
 * 不扫宿主上真实的安装目录(如 Linux runner 预装的 /usr/lib/jvm)。
 * @returns {Array<{binDir:string, label:string, version:string|null}>}
 */
export async function detectLocalSdks({ type, profile, env = process.env, run, scanDirs = COMMON_ROOTS[type]?.dirs ?? [] }) {
  const resolved = profile ?? null
  if (!resolved?.version) return []
  const spec = resolveSdkCommand(resolved, 'version', {})
  if (!spec.ok) return []
  const exe = spec.command
  const envNames = COMMON_ROOTS[type]?.env ?? []
  const candidates = new Set()

  const consider = (binDir) => {
    if (typeof binDir !== 'string' || binDir === '') return
    const program = localSdkProgram(binDir, exe)
    if (program) candidates.add(resolve(binDir))
  }

  // 环境变量指向的安装根
  for (const key of envNames) {
    const value = env?.[key]
    if (typeof value === 'string' && value.trim() !== '') {
      consider(value)
      consider(join(value, 'bin'))
    }
  }
  // 常见安装位置
  for (const pattern of scanDirs) {
    for (const dir of expandRoot(pattern)) {
      consider(dir)
      consider(join(dir, 'bin'))
    }
  }
  // PATH 上已有的
  for (const entry of String(env?.PATH ?? '').split(delimiter)) consider(entry)

  // 试跑版本命令:拿版本号,拿不到就只用路径
  const items = []
  for (const binDir of candidates) {
    let version = null
    try {
      const program = localSdkProgram(binDir, exe)
      if (program && typeof run === 'function') {
        const { stdout, stderr } = await run(program, spec.args, { timeout: 3000, windowsHide: true })
        version = (stdout || stderr).split(/[\r\n]/, 1)[0].trim().slice(0, 64) || null
      }
    } catch { /* 版本拿不到就留空 */ }
    items.push({ binDir, label: binDir, version })
  }
  return items.sort((a, b) => a.binDir.localeCompare(b.binDir))
}

export { COMMON_ROOTS }
