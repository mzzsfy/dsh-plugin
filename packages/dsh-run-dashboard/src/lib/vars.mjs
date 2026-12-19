// 配置里的变量展开。第 4 节的唯一出处。
//
// 只认 VS Code 任务里那几个有确定含义的变量。认不出来的原样保留:宁可让命令
// 自己报错,也不静默替换成空串。

export const WORKSPACE_FOLDER = '${workspaceFolder}'
export const WORKSPACE_FOLDER_BASENAME = '${workspaceFolderBasename}'
export const FILE = '${file}'
export const FILE_DIRNAME = '${fileDirname}'

// 展开上下文:{ workspace, file? }
export function expandVars(value, context) {
  if (typeof value !== 'string') return value
  let out = value
  const workspace = context?.workspace ?? ''
  out = out.split(WORKSPACE_FOLDER_BASENAME).join(basenameOf(workspace))
  out = out.split(WORKSPACE_FOLDER).join(workspace)
  // ${file} 一族只在有具体文件时才展开(代码详情页的运行场景);没有就原样留着
  if (typeof context?.file === 'string' && context.file !== '') {
    out = out.split(FILE_DIRNAME).join(dirnameOf(context.file))
    out = out.split(FILE).join(context.file)
  }
  return out
}

// 递归展开对象里的所有字符串
export function expandVarsDeep(value, context) {
  if (typeof value === 'string') return expandVars(value, context)
  if (Array.isArray(value)) return value.map((item) => expandVarsDeep(item, context))
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = expandVarsDeep(item, context)
    return out
  }
  return value
}

// 只取最后一段,两种分隔符都认
function basenameOf(path) {
  const parts = String(path).split(/[\\/]/).filter((part) => part !== '')
  return parts.length === 0 ? '' : parts[parts.length - 1]
}

// 去掉最后一段
function dirnameOf(path) {
  const text = String(path)
  const index = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'))
  return index <= 0 ? '' : text.slice(0, index)
}
