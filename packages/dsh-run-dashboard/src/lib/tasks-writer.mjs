// tasks.json 的按字节区间改写。第 3 节的唯一出处。
//
// 约束:用户的 tasks.json 可以带注释、BOM、CRLF 与非默认缩进,这些都必须原样保留。
// 因此不做「解析成对象再整体序列化」——那会把注释、键序、缩进全部洗掉。
// 这里只在需要的位置切字节:追加新任务块、删除某个任务的区间、在记录位置还原覆盖。

import { parseTasksText, taskSpans } from './jsonc.mjs'

// BOM 是布尔标记,拼回文本时要换成字符
const BOM_CHAR = '\uFEFF'
const bomPrefix = (parsed) => (parsed.bom === true ? BOM_CHAR : '')

// 把一条账本配置序列化成 tasks.json 里的任务对象文本。
// 键序固定(tasks.json 是给人看的),缩进用文件自己的。
//
// r24 L135 的省略规则:`args` 文件里原来有就写(哪怕是 []),没有就省略——
// 「原来有没有」只有调用方知道,由 config.args 是否为数组表达;凭空补一个 args: [] 进去,
// 下一次读取会把 DSH 自己的写入判成「用户加了键」。
// 本文未声明的字段(presentation、problemMatcher、isBackground、自定义键…)接在 options 之后,
// 按它们在原任务里的相对顺序原样写回(L129/L135:不认识不等于可以删)。
export function taskTextOf(config, indent) {
  const one = indent
  const two = indent + indent
  // 先攒「声明字段」与「未声明字段」两组,最后统一处理逗号:尾元素不带逗号
  const declared = [
    `${one}"label": ${quote(config.label)}`,
    `${one}"type": "process"`,
    `${one}"command": ${quote(config.command)}`,
  ]
  // args:数组才写(空数组也写),undefined 才省略
  if (Array.isArray(config.args)) declared.push(`${one}"args": ${inlineArray(config.args)}`)
  // options 的成员在 one 之上,闭括号回到 one 那一层
  declared.push(`${one}"options": ${optionsText(config.options, two, two + one, one)}`)
  // 未声明字段接在 options 之后,按原相对顺序
  const extras = extrasOf(config).map(([key, value]) => `${one}${quote(key)}: ${JSON.stringify(value)}`)
  const all = [...declared, ...extras]
  return ['{', `${all.map((line, index) => (index === all.length - 1 ? line : `${line},`)).join('\n')}`, '}'].join('\n')
}

// options 一律写出(L135),即使是 {};cwd、env 有才写。
// inner 是成员行的缩进(比 options 键深一层),inner2 是 env 条目再深一层,
// close 是 options 闭括号那一层(与 options 键同层)
function optionsText(options, inner, inner2, close) {
  const members = []
  const cwd = options?.cwd
  if (typeof cwd === 'string' && cwd !== '') members.push(`${inner}"cwd": ${quote(cwd)}`)
  const env = options?.env
  if (env !== null && env !== undefined && Object.keys(env).length > 0) {
    const entries = Object.entries(env)
    const envLines = entries.map(([key, value], index) => {
      const comma = index === entries.length - 1 ? '' : ','
      return `${inner2}${quote(key)}: ${quote(String(value))}${comma}`
    })
    members.push(`${inner}"env": {\n${envLines.join('\n')}\n${inner}}`)
  }
  if (members.length === 0) return '{}'
  return `{\n${members.join(',\n')}\n${close}}`
}

// 任务里本文未声明的字段:按原相对顺序交给序列化
const extrasOf = (config) => (Array.isArray(config?.extras) ? config.extras : [])

const quote = (value) => JSON.stringify(String(value))

// 数组在任务里通常很短,写在一行更好读
const inlineArray = (items) => `[${items.map((item) => quote(item)).join(', ')}]`

/**
 * 在 tasks.json 文本里追加一条任务。
 * 返回新文本;解析不了就返回 null,由调用方按损坏处理。
 */
export function appendTask(text, taskText) {
  return appendTasks(text, [taskText])
}

// 同一次追加只解析一次，所有新任务沿用同一个插入点和缩进。
export function appendTasks(text, taskTexts) {
  if (taskTexts.length === 0) return text
  const parsed = parseTasksText(text)
  if (parsed.ok === false) return null
  const spans = taskSpans(parsed.ast)
  const eol = parsed.format.eol
  if (spans === null) {
    // 没有 tasks 数组:不自己造结构,交给调用方判定损坏
    return null
  }
  const source = parsed.body
  const { arrayNode, spans: items } = spans
  const last = items.at(-1)
  const trailing = last?.node.comma != null
  const close = arrayNode.end - 1
  const lineStart = source.lastIndexOf('\n', close) + 1
  const ownLine = source.slice(lineStart, close).trim() === ''
  const insert = ownLine ? lineStart : close
  const closeIndent = lineIndentBefore(source, close)
  const indent = last ? parsed.format.indent : closeIndent + (closeIndent || parsed.format.indent)
  const block = taskTexts.map(taskText => taskText.split(/\r?\n/).map(line => indent + line).join(eol)).join(',' + eol)
  // 保留尾逗号风格及最后一个任务旁的注释，只在原值后补缺少的分隔符。
  const before = last && !trailing ? source.slice(0, last.end) + ',' + source.slice(last.end, insert) : source.slice(0, insert)
  const body = (ownLine ? '' : eol) + block + (trailing ? ',' : '') + eol + (ownLine ? '' : closeIndent)
  return bomPrefix(parsed) + before + body + source.slice(insert)
}

// 某个字节位置所在行的行首空白(用于对齐结束括号)
function lineIndentBefore(text, position) {
  let cursor = position
  while (cursor > 0 && text[cursor - 1] !== '\n') cursor -= 1
  let end = cursor
  while (end < position && (text[end] === ' ' || text[end] === '\t')) end += 1
  return text.slice(cursor, end)
}

/**
 * 从 tasks.json 文本里删掉指定任务(按 label 找)。
 * 返回新文本;找不到返回原文本。
 */
export function removeTaskByLabel(text, label) {
  const parsed = parseTasksText(text)
  if (parsed.ok === false) return null
  const spans = taskSpans(parsed.ast)
  if (spans === null) return text
  const index = parsed.value.tasks.findIndex(task => task?.label === label)
  if (index < 0) return text
  let body = parsed.body
  for (const { start, end } of taskRemovalEdits(spans.spans, new Set([index]))) {
    body = body.slice(0, start) + body.slice(end)
  }
  return bomPrefix(parsed) + body
}

// 只删值和解析器标记的逗号，倒序处理保留所有间隙中的注释及原数组的尾逗号风格。
export function taskRemovalEdits(items, removed) {
  const edits = []
  let needComma = items.at(-1)?.node.comma != null
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const { start, end, node: { comma } } = items[index]
    if (comma != null && (!needComma || removed.has(index))) edits.push({ start: comma, end: comma + 1, text: '' })
    if (removed.has(index)) edits.push({ start, end, text: '' })
    else needComma = true
  }
  return edits
}
