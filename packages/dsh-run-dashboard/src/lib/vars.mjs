// 变量展开(纯函数)。支持 ${workspace} ${workspaceFolder} ${userHome} ${env:NAME}
// ${mainClass} ${file} ${fileNoExt} ${fileDir}。
// 解析不了的占位符原样保留:启动前把可疑值原样送给子进程,比静默替换成空串更容易定位。
import { dirname, extname } from 'node:path'

export const VARIABLE_NAMES = Object.freeze([
  'workspace',
  'workspaceFolder',
  'userHome',
  'mainClass',
  'file',
  'fileDir',
  'fileNoExt',
])

const PLACEHOLDER = /\$\{([^{}]*)\}/gu
const ENV_PREFIX = 'env:'
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u

// 取值表:undefined / null 表示"当前上下文解析不了",该占位符保持原样
function buildTable(context) {
  const file = context.file
  const table = new Map([
    ['workspace', context.workspace],
    ['workspaceFolder', context.workspace],
    ['userHome', context.userHome],
    ['mainClass', context.mainClass],
    ['file', file],
    ['fileDir', file === undefined ? undefined : dirname(file)],
    ['fileNoExt', file === undefined ? undefined : file.slice(0, file.length - extname(file).length)],
  ])
  return table
}

/**
 * 展开一个字符串里的全部占位符。
 * @param text - 待展开文本;非字符串原样返回
 * @param context - `{ workspace, userHome, file, mainClass, env }`
 * @returns 展开后的字符串
 */
export function expandVars(text, context = {}) {
  if (typeof text !== 'string' || text === '') return text
  const table = buildTable(context)
  return text.replace(PLACEHOLDER, (raw, name) => {
    const key = name.trim()
    if (key.startsWith(ENV_PREFIX)) {
      const varName = key.slice(ENV_PREFIX.length)
      if (!ENV_NAME.test(varName)) return raw
      const value = context.env?.[varName]
      return typeof value === 'string' ? value : raw
    }
    const value = table.get(key)
    return typeof value === 'string' && value !== '' ? value : raw
  })
}

// 配置的文本字段一律展开:command / args / shellCommand / cwd / env 值 / mainClass
export function expandCommandSpec(spec, context) {
  if (spec === null || typeof spec !== 'object') return spec
  const out = { ...spec }
  if (typeof spec.command === 'string') out.command = expandVars(spec.command, context)
  if (Array.isArray(spec.args)) out.args = spec.args.map((arg) => expandVars(arg, context))
  if (typeof spec.shellCommand === 'string') out.shellCommand = expandVars(spec.shellCommand, context)
  return out
}

export function expandEnv(env, context) {
  if (env === null || typeof env !== 'object') return {}
  return Object.fromEntries(Object.entries(env).map(([key, value]) => [key, expandVars(String(value), context)]))
}
