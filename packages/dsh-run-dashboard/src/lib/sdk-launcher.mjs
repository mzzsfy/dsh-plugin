// Windows SDK 启动器:模板命令的固定安装解析与批处理调用物化。
// 批处理路径与参数经环境变量交给物化脚本,cmd 只解析脚本里的 "%VAR%" 引用;
// 双引号/换行在入口拒绝,不进入任何命令拼接。

import { accessSync, constants, readdirSync, statSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { delimiter, isAbsolute, resolve } from 'node:path'

const WINDOWS_EXTENSIONS = Object.freeze(['.exe', '.com', '.cmd', '.bat'])
const BATCH_EXTENSION = /\.(?:cmd|bat)$/i
const UNSAFE_TEXT = /[\r\n"]/
const ENV_PREFIX = 'DSH_RD_SDK_'
const EXE_VAR = `${ENV_PREFIX}EXE`
const ARG_VAR = (index) => `${ENV_PREFIX}ARG_${index}`
// 物化脚本由 process.materializeInvocation 原样落盘执行:开头关回显并禁用延迟展开,
// PATH 不在其中被改写,只有本模块命名的变量由本次调用环境带入。
const SCRIPT_PREFIX = '@echo off\r\n@setlocal DisableDelayedExpansion\r\n'

const isFile = (path) => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

const isExecutable = (path) => {
  try {
    accessSync(path, constants.X_OK)
    return isFile(path)
  } catch {
    return false
  }
}

const hasPathSeparator = (command) => /[\\/]/.test(command)

// Windows 的直接进程不会解析 npm.cmd 等包装器。只查运行环境的 PATH，
// 不让工作目录下同名的脚本取代用户安装的工具。
export async function windowsProjectTool(command, overrides) {
  const path = Object.entries(overrides ?? {}).findLast(([key]) => key.toLowerCase() === 'path')?.[1] ?? process.env.PATH
  for (const entry of (path ?? '').split(delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, '$1')
    if (!isAbsolute(dir)) continue
    for (const extension of WINDOWS_EXTENSIONS) {
      const file = resolve(dir, command + extension)
      if (await stat(file).then(info => info.isFile(), () => false)) return file
    }
  }
  return command
}

// Windows 文件系统大小写不敏感:按命令行找候选,返回磁盘上的真实文件名。
const findWindowsProgram = (base, command) => {
  let entries
  try {
    entries = readdirSync(base)
  } catch {
    return null
  }
  for (const extension of WINDOWS_EXTENSIONS) {
    const name = command.toLowerCase().endsWith(extension) ? command : `${command}${extension}`
    const match = entries.find((entry) => entry.toLowerCase() === name.toLowerCase())
    if (match === undefined) continue
    const path = resolve(base, match)
    if (isFile(path)) return path
  }
  return null
}

/**
 * 只对不含路径的模板命令在 binDir 下寻找可执行程序;返回绝对路径或 null。
 */
export function localSdkProgram(binDir, command) {
  if (typeof binDir !== 'string' || binDir === '' || typeof command !== 'string' || command === '') return null
  if (hasPathSeparator(command)) return null
  const base = resolve(binDir)
  if (process.platform === 'win32') return findWindowsProgram(base, command)
  const path = resolve(base, command)
  return isExecutable(path) ? path : null
}

// 环境键大小写不敏感:写入同名不同拼写的键前先移除旧键,避免子进程只看到旧值。
const withEnv = (base, entries) => {
  const out = { ...(base ?? {}) }
  for (const [key, value] of entries) {
    for (const existing of Object.keys(out)) {
      if (existing !== key && existing.toLowerCase() === key.toLowerCase()) delete out[existing]
    }
    out[key] = value
  }
  return out
}

const unsafeError = (reason) => {
  const error = new Error(`SDK 参数无法安全传给 Windows 批处理: ${reason}`)
  error.code = 'sdk-launcher/unsafe'
  return error
}

export function sdkInvocation(command, args, { cwd, env } = {}) {
  const list = Array.isArray(args) ? args.map(String) : []
  if (process.platform !== 'win32' || typeof command !== 'string' || !BATCH_EXTENSION.test(command)) {
    return { kind: 'argv', argv: [command, ...list], cwd, env }
  }
  if (UNSAFE_TEXT.test(command)) throw unsafeError('可执行文件路径含双引号或换行')
  for (const value of list) {
    if (UNSAFE_TEXT.test(value)) throw unsafeError('参数含双引号或换行')
  }
  const values = [[EXE_VAR, command], ...list.map((value, index) => [ARG_VAR(index), value])]
  const composed = `${SCRIPT_PREFIX}"%${EXE_VAR}%"${list.length === 0 ? '' : ` ${list.map((_, index) => `"%${ARG_VAR(index)}%"`).join(' ')}`}`
  return { kind: 'windows-script', composed, cwd, env: withEnv(env, values) }
}
