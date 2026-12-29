// tasks.json 的读取与按原始字节区间改写。第 3 节「tasks.json 怎么读、怎么写回」的唯一出处。
//
// 设计要点:
// 1. 读:JSONC 合法(注释、尾逗号),开头 UTF-8 BOM 跳过,都不算语法错误。
// 2. 写:按原始字节区间改写,用户自己写的东西一个字都不动——BOM、注释、用户任务连同格式与空白
//    原样保留,文件原有换行符与缩进风格照旧。
// 3. 只有文件是适配器自己从头生成时(文件不存在 / 从零重建)才由适配器定格式。
//
// 与 JSON.parse 不同,这里需要对每个值的字符区间做定位,所以自带一个最小 JSONC 解析器,
// 产出「值 + 每个成员的区间」的语法树。

const BOM = '\uFEFF'

export const DEFAULT_FORMAT = Object.freeze({
  bom: false,
  eol: '\n',
  indent: '  ',
})

// ---------- 词法 ----------

// 扫描时跳过空白与注释,返回下一个有效字符的位置
function skipTrivia(text, index) {
  let i = index
  for (;;) {
    while (i < text.length && isWhitespace(text[i])) i += 1
    if (text[i] === '/' && text[i + 1] === '/') {
      i += 2
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1
      continue
    }
    if (text[i] === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      if (end < 0) throw Object.assign(new SyntaxError(`位置 ${i} 块注释未闭合`), { position: i })
      i = end + 2
      continue
    }
    return i
  }
}

const isWhitespace = (ch) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'

// 解析一个字符串字面量,返回 { value, end }
function parseStringLiteral(text, start) {
  if (text[start] !== '"') throw new SyntaxError(`位置 ${start} 不是字符串`)
  let i = start + 1
  let value = ''
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      const esc = text[i + 1]
      if (esc === undefined) throw new SyntaxError('字符串转义未完成')
      if (esc === 'u') {
        const hex = text.slice(i + 2, i + 6)
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new SyntaxError('\\u 转义不合法')
        value += String.fromCharCode(Number.parseInt(hex, 16))
        i += 6
        continue
      }
      const map = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }
      if (!(esc in map)) throw new SyntaxError(`不认识的转义 \\${esc}`)
      value += map[esc]
      i += 2
      continue
    }
    if (ch === '"') return { value, end: i + 1 }
    value += ch
    i += 1
  }
  throw new SyntaxError('字符串未闭合')
}

// 解析一个值,返回带区间信息的节点。
// 节点形状: { type, start, end, value?, members?, items? }
//   对象 members: [{ key, keyStart, keyEnd, value: node, comma }]
//   数组 items:   [node]
function parseValue(text, start) {
  const i = skipTrivia(text, start)
  const ch = text[i]
  if (ch === '{') return parseObject(text, i)
  if (ch === '[') return parseArray(text, i)
  if (ch === '"') {
    const { value, end } = parseStringLiteral(text, i)
    return { type: 'string', start: i, end, value }
  }
  if (ch === '-' || (ch >= '0' && ch <= '9')) return parseNumber(text, i)
  for (const [word, type, value] of [
    ['true', 'boolean', true],
    ['false', 'boolean', false],
    ['null', 'null', null],
  ]) {
    if (text.startsWith(word, i)) return { type, start: i, end: i + word.length, value }
  }
  throw new SyntaxError(`位置 ${i} 不是合法的值`)
}

function parseNumber(text, start) {
  const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(start))
  if (match === null) throw new SyntaxError(`位置 ${start} 数字不合法`)
  return { type: 'number', start, end: start + match[0].length, value: Number(match[0]) }
}

function parseObject(text, start) {
  const members = []
  const keys = new Set()
  let i = skipTrivia(text, start + 1)
  if (text[i] === '}') return { type: 'object', start, end: i + 1, members }
  for (;;) {
    i = skipTrivia(text, i)
    const keyStart = i
    const { value: key, end: keyEnd } = parseStringLiteral(text, i)
    // 同一对象的值和写入区间必须能唯一对应。
    if (keys.has(key)) throw Object.assign(new SyntaxError(`位置 ${keyStart} 重复键 ${JSON.stringify(key)}`), { position: keyStart })
    keys.add(key)
    i = skipTrivia(text, keyEnd)
    if (text[i] !== ':') throw new SyntaxError(`位置 ${i} 缺少冒号`)
    const value = parseValue(text, i + 1)
    i = skipTrivia(text, value.end)
    members.push({ key, keyStart, keyEnd, value, comma: text[i] === ',' ? i : null })
    if (text[i] === ',') {
      i += 1
      // 尾逗号:后面紧跟 } 就结束
      if (text[skipTrivia(text, i)] === '}') return { type: 'object', start, end: skipTrivia(text, i) + 1, members }
      continue
    }
    if (text[i] === '}') return { type: 'object', start, end: i + 1, members }
    throw new SyntaxError(`位置 ${i} 对象里缺少逗号或右花括号`)
  }
}

function parseArray(text, start) {
  const items = []
  let i = skipTrivia(text, start + 1)
  if (text[i] === ']') return { type: 'array', start, end: i + 1, items }
  for (;;) {
    const item = parseValue(text, i)
    items.push(item)
    i = skipTrivia(text, item.end)
    item.comma = text[i] === ',' ? i : null
    if (text[i] === ',') {
      i += 1
      if (text[skipTrivia(text, i)] === ']') return { type: 'array', start, end: skipTrivia(text, i) + 1, items }
      continue
    }
    if (text[i] === ']') return { type: 'array', start, end: i + 1, items }
    throw new SyntaxError(`位置 ${i} 数组里缺少逗号或右方括号`)
  }
}

// 语法树转普通 JS 值
export function nodeToValue(node) {
  switch (node.type) {
    case 'object': {
      const out = {}
      for (const member of node.members) out[member.key] = nodeToValue(member.value)
      return out
    }
    case 'array':
      return node.items.map(nodeToValue)
    default:
      return node.value
  }
}

// ---------- 公开读接口 ----------

export const TASKS_FILE = 'tasks.json'
export const SUPPLEMENT_FILE = 'dsh-tasks.json'
export const VSCODE_DIR = '.vscode'

/**
 * 解析 tasks.json 文本。
 * 成功: { ok: true, bom, value, ast, format }
 * 语法错误: { ok: false, reason: 'syntax-error', message, position }
 */
export function parseTasksText(text) {
  const hasBom = text.startsWith(BOM)
  const body = hasBom ? text.slice(1) : text
  let ast
  let trailing
  try {
    ast = parseValue(body, 0)
    trailing = skipTrivia(body, ast.end)
  } catch (error) {
    return {
      ok: false,
      reason: 'syntax-error',
      message: String(error && error.message ? error.message : error),
      position: Number.isInteger(error?.position) ? error.position : null,
    }
  }
  // 顶层必须是对象
  if (ast.type !== 'object') {
    return { ok: false, reason: 'shape-invalid', message: 'tasks.json 顶层必须是一个对象' }
  }
  if (trailing < body.length) {
    return { ok: false, reason: 'syntax-error', message: '顶层对象之后还有多余内容', position: trailing }
  }
  const value = nodeToValue(ast)
  return {
    ok: true,
    bom: hasBom,
    value,
    ast,
    body,
    format: detectFormat(body, ast),
  }
}

// 换行符与缩进:取第一个任务对象所在那一块用的那一个;文件里一个任务都没有时用默认。
export function detectFormat(body, ast) {
  const tasksMember = ast.members.find((m) => m.key === 'tasks' && m.value.type === 'array')
  const firstTask = tasksMember?.value.items.find((item) => item.type === 'object')
  if (firstTask === undefined) {
    return { eol: detectEol(body), indent: DEFAULT_FORMAT.indent }
  }
  return { eol: detectEol(body, firstTask), indent: detectIndent(body, firstTask) }
}

function detectEol(body, node) {
  const slice = node === undefined ? body : body.slice(0, node.start)
  const crlf = slice.lastIndexOf('\r\n')
  const lf = slice.lastIndexOf('\n')
  if (crlf >= 0 && crlf === lf - 1) return '\r\n'
  if (crlf >= 0) return '\r\n'
  return '\n'
}

function detectIndent(body, node) {
  const lineStart = body.lastIndexOf('\n', node.start) + 1
  const prefix = body.slice(lineStart, node.start)
  const match = /^[ \t]+/.exec(prefix)
  return match === null ? DEFAULT_FORMAT.indent : match[0]
}

// 顶层 tasks 数组里每个任务对象的区间,供按区间改写用
export function taskSpans(ast) {
  const member = ast.members.find((m) => m.key === 'tasks' && m.value.type === 'array')
  if (member === undefined) return null
  return {
    arrayNode: member.value,
    spans: member.value.items.map((item) => ({ start: item.start, end: item.end, node: item })),
  }
}

// 值是否为 DSH 任务:与补充文件映射出的任务相关,这里只做形状判断
export const TASK_DECLARED_FIELDS = Object.freeze(['label', 'type', 'command', 'args', 'options'])

// 序列化一个字符串为 JSON 字面量
export const quote = (value) => JSON.stringify(String(value))
