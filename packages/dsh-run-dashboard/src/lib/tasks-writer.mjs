// tasks.json 的按字节区间改写。第 3 节的唯一出处。
//
// 约束:用户的 tasks.json 可以带注释、BOM、CRLF 与非默认缩进,这些都必须原样保留。
// 因此不做「解析成对象再整体序列化」——那会把注释、键序、缩进全部洗掉。
// 这里只在需要的位置切字节:追加新任务块、删除某个任务的区间、在记录位置还原覆盖。

import { detectFormat, parseTasksText, taskSpans } from './jsonc.mjs'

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
  if (items.length === 0) {
    // 空数组:直接塞进去,结束括号保持原缩进
    const inner = arrayNode.start + 1
    const closeIndent = lineIndentBefore(source, arrayNode.end - 1)
    const body = `${eol}${indentBlock(taskText, parsed.format.indent)}${eol}${closeIndent}`
    return bomPrefix(parsed) + source.slice(0, inner) + body + source.slice(inner)
  }
  // 非空:在最后一个元素之后插入新区块。
  // 插入点取「最后一个元素 end」,并把紧跟其后的空白一并吃掉再补自己的换行与缩进,
  // 这样有无尾随逗号都成立:
  //   无尾随逗号 → 补逗号,新区块成为最后一个元素;
  //   有尾随逗号 → 原逗号落到新区块之尾,仍是合法 JSONC。
  // 逗号与换行之间不留空白:那里是「原文最后一个元素」与「新区块」的接缝,
  // 已在原文里的空白属于前一个元素自己的排版,留在接缝前面会让下一行多出一层缩进。
  const last = items[items.length - 1]
  let after = last.end
  const indent = parsed.format.indent
  if (source[after] === ',') {
    after += 1
    while (after < source.length && /\s/.test(source[after])) after += 1
  }
  // 逗号总是要补:落在新区块与后一个元素(或原来那个尾随逗号所在位置)之间
  const body = `,${eol}${indentBlock(taskText, indent)}`
  return bomPrefix(parsed) + source.slice(0, last.end) + body + source.slice(after)
}

// 把一段多行文本按目标缩进整体右移
function indentBlock(block, indent) {
  return block
    .split('\n')
    .map((line) => (line.trim() === '' ? line : indent + line))
    .join('\n')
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
  const target = spans.spans.find((span) => span.node.members.some((m) => m.key === 'label' && m.value.value === label))
  if (target === undefined) return text
  const body = parsed.body
  // 连同前面的逗号与空白、或后面的逗号一起删,保证 JSON 仍然合法
  let start = target.start
  let end = target.end
  const items = spans.spans
  const index = items.indexOf(target)
  if (index > 0) {
    // 优先删「前一个逗号 + 换行 + 缩进」
    let cursor = start - 1
    while (cursor >= 0 && /\s/.test(body[cursor])) cursor -= 1
    if (body[cursor] === ',') start = cursor
  } else if (items.length > 1) {
    // 第一个元素:删后面的逗号
    let cursor = end
    while (cursor < body.length && /\s/.test(body[cursor])) cursor += 1
    if (body[cursor] === ',') end = cursor + 1
  }
  return bomPrefix(parsed) + body.slice(0, start) + body.slice(end)
}

/**
 * 生成一份全新的 tasks.json(工作区里还没有这个文件时用)。
 * 格式由适配器选,内容只有账本里的配置。
 */
export function generateTasksFile(configs) {
  const format = detectFormat('', { members: [] })
  const items = configs.map((config) => indentBlock(taskTextOf(config, format.indent), format.indent))
  const body = items.length === 0 ? '[]' : `[\n${items.join(',\n')}\n  ]`
  return `${format.bom ? '' : ''}{\n  "version": "2.0.0",\n  "tasks": ${body}\n}\n`
}
