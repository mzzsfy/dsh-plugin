// tasks.json 的任务级投影操作:覆盖写回、删除任务、追加新任务。
// 第 3 节「`tasks.json` 怎么读、怎么写回」与「覆盖」两节的落地点。
//
// 和 tasks-writer.mjs 的分工:tasks-writer 负责「一条任务的文本长什么样、怎么追加到末尾」;
// 这里负责「一整组任务按原顺序就地写回」——覆盖时任务要回到基准那一刻的位置,
// 不能一律追加到末尾。

import { detectFormat, nodeToValue, parseTasksText, taskSpans } from './jsonc.mjs'
import { appendTask, taskTextOf } from './tasks-writer.mjs'

const BOM_CHAR = '\uFEFF'
// tasks.json 顶层 version 的当前 VS Code 主版本(r24 L130)。schema 只认这个字符串形态
const TASKS_VERSION = '2.0.0'

// 只更新已核实的任务名，避免格式化用户写的注释、选项和扩展字段。
export function renameTaskLabels(text, entries) {
  const changes = entries.filter(entry => entry.renameTo)
  if (!changes.length) return text
  const parsed = parseTasksText(text)
  const spans = taskSpans(parsed.ast).spans
  let body = parsed.body
  for (const { index, renameTo } of changes.reverse()) {
    const { value } = spans[index].node.members.findLast(member => member.key === 'label')
    body = body.slice(0, value.start) + JSON.stringify(renameTo) + body.slice(value.end)
  }
  return (parsed.bom ? BOM_CHAR : '') + body
}

/**
 * 在 tasks.json 文本里就地替换指定的任务块,其余字节一个不动。
 *
 * plan 的形状:
 *   newBlocks      Map<label, task>   本条 DSH 任务块的新内容
 *   remove         Set<label>         要删掉的 DSH 任务
 *   keepNames      Set<label>         名字已被用户任务占用:即使落在 newBlocks 里也不替换
 *   pending        [{ label, task }]  文件里没有的任务(新建、重建):按数组顺序追加到末尾
 *   bindUntitled   boolean            任务块里没有 label 时把名字补上(覆盖恢复的任务要能被下一次读取按名字找到)
 *
 * 返回 { ok:true, text, appended, removed } 或 { ok:false, reason }。
 */
export function rewriteTasks(text, plan) {
  const parsed = parseTasksText(text)
  if (parsed.ok === false) return { ok: false, reason: parsed.reason }
  const spans = taskSpans(parsed.ast)
  if (spans === null) return { ok: false, reason: 'shape-invalid' }
  const source = parsed.body
  const indent = parsed.format.indent
  const keepNames = plan.keepNames ?? new Set()
  const remove = plan.remove ?? new Set()
  const newBlocks = plan.newBlocks ?? new Map()

  const present = new Set()
  const rewrites = []
  for (const span of spans.spans) {
    const value = nodeToValue(span.node)
    const label = typeof value?.label === 'string' ? value.label : null
    if (label === null) {
      if (plan.bindUntitled === true) rewrites.push({ span, replaceWith: bindUntitled(value, newBlocks, indent) })
      continue
    }
    if (present.has(label)) continue
    present.add(label)
    if (remove.has(label)) {
      rewrites.push({ span, drop: true })
      continue
    }
    if (newBlocks.has(label) && keepNames.has(label) === false) {
      const task = newBlocks.get(label)
      // 未声明字段(presentation / problemMatcher / isBackground / 自定义键…)不在账本副本口径里,
      // 但 r24 L129 要求「不认识不等于可以删」:从原任务块取出来,随新块一起写回
      rewrites.push({ span, task, extras: undeclaredFieldsOf(span.node), replaceWith: null })
    } else if (plan.managed?.has(label) && !keepNames.has(label) && undeclaredFieldsOf(span.node).length !== rawUndeclaredCountOf(span.node)) {
      if (value?.type !== 'process') continue
      // r24 L130:不在这次要重写的块里,但带着 DSH 字段(dependsOn)——下一次保存同样移除,
      // 保留任务原文里的其余字段与格式,只把冲突字段剔掉
      rewrites.push({ span, task: value, extras: undeclaredFieldsOf(span.node), replaceWith: null })
    }
  }

  // 从后往前改:每一处只按自己的区间算切点,前面的区间不受影响
  let body = source
  for (let index = rewrites.length - 1; index >= 0; index -= 1) {
    const rewrite = rewrites[index]
    const cut = removalRange(body, rewrite.span, spans.spans)
    if (rewrite.drop === true) {
      body = body.slice(0, cut.start) + body.slice(cut.end)
      continue
    }
    // 替换块的首行不带缩进(行首那段前缀统一由下面写回)。
    // 块内成员行 = 行首那层 + 一层文件缩进;闭括号 = 行首那层(闭括号不在行首,自己带回)
    const lineStart = lineStartOf(body, rewrite.span.start)
    const indentText = body.slice(lineStart, rewrite.span.start)
    // 未声明字段随新块写回,排在 options 之后
    const withExtras = rewrite.extras.length === 0 ? rewrite.task : { ...rewrite.task, extras: rewrite.extras }
    const replaceWith = blockFor(withExtras, indent, indentText)
    body = body.slice(0, lineStart) + indentText + replaceWith + body.slice(rewrite.span.end)
  }
  const appended = (plan.pending ?? []).filter((item) => present.has(item.label) === false)
  let next = body
  // 追加位置取「最后一个任务块」之后:同一处重写过的块先落位,再按数组顺序依次追加。
  // blockTextOf 产出的块首行不带缩进、块内成员行带一层,appendTask 整体右移一块即可
  for (const item of appended) {
    const after = appendTask(next, blockTextOf(item.task, indent))
    if (after === null) return { ok: false, reason: 'shape-invalid' }
    next = after
  }
  return {
    ok: true,
    // 就地改写沿用原文字节,但顶层 version 必须按 r24 L130 补齐:
    // 字符串形态原样保留,缺失或不是字符串才补成当前主版本(整数 2 也补——VS Code 的 schema 不认整数)
    text: `${parsed.bom === true ? BOM_CHAR : ''}${withTasksVersion(next, parsed)}`,
    appended: appended.map((item) => item.label),
    removed: [...remove].filter((label) => present.has(label)),
  }
}

// 顶层 version 的补齐。只动 version 这处,其余字节一个不碰:
//   · 已有字符串形态(如 "2.0.0")→ 原样返回
//   · 有 version 键但不是字符串 → 就地换掉那个值
//   · 没有 version 键 → 插到顶层第一个成员之前(与「从头生成」的 version/tasks 次序一致)
// 解析不出顶层对象时不动原文,交给调用方按损坏处理
function withTasksVersion(text, parsed) {
  const value = parsed.ok === true ? parsed.value : null
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return text
  if (typeof value.version === 'string') return text
  const versionText = JSON.stringify(TASKS_VERSION)
  if (!Object.prototype.hasOwnProperty.call(value, 'version')) {
    // 插入点取顶层第一个成员的键起点:沿用该成员所在行的缩进与换行风格
    return insertVersionMember(text, parsed, versionText)
  }
  return replaceVersionValue(text, parsed, versionText)
}

// 有 version 键但值不是字符串:只换那个值,键名、冒号、逗号与周围空白都不动
function replaceVersionValue(text, parsed, versionText) {
  const member = parsed.ast.members.find((item) => item.key === 'version')
  if (member === undefined) return text
  return text.slice(0, member.value.start) + versionText + text.slice(member.value.end)
}

// 没有 version 键:插到顶层第一个成员之前,缩进取「顶层对象成员」那一层
function insertVersionMember(text, parsed, versionText) {
  const first = parsed.ast.members[0]
  const eol = parsed.format.eol
  // 空对象 `{}`:没法借行缩进,展开成两行
  if (first === undefined) {
    const open = text.indexOf('{')
    if (open < 0) return text
    return `${text.slice(0, open + 1)}${eol}${parsed.format.indent}"version": ${versionText}${eol}}${text.slice(open + 1 + 1)}`
  }
  // 顶层成员独占一行时,借用它的行首空白作为新成员的缩进(与它同层);
  // 单个任务块内部的缩进比顶层深,这里只看第一个顶成员的键所在行,不会取到块内缩进
  const lineStart = text.lastIndexOf('\n', first.keyStart - 1) + 1
  const ownIndent = text.slice(lineStart, first.keyStart)
  if (lineStart < first.keyStart && ownIndent.trim() === '') {
    return `${text.slice(0, lineStart)}${ownIndent}"version": ${versionText},${eol}${text.slice(lineStart)}`
  }
  // 第一个成员与左花括号同行(单行或紧凑写法):补一个缩进层
  return `${text.slice(0, first.keyStart)}"version": ${versionText}, ${text.slice(first.keyStart)}`
}

// 任务块没有 label 时补上名字:有可换的内容就整块换成它,否则原地补一个 label 字段
function bindUntitled(value, newBlocks, indent) {
  const first = newBlocks.values().next()
  if (first.done === false) return blockFor(first.value, indent)
  const item = { label: '', ...value }
  return blockFor(item, indent)
}

// 任务块里本文未声明的字段(除 label/type/command/args/options 之外的一切),按原顺序保留。
// r24 L129:用户在 VS Code 里加的 problemMatcher、presentation、任务级 group、options.shell、
// isBackground 等,DSH 不读也不删,原样保留并随每次重写写回
const DECLARED_TASK_KEYS = new Set(['label', 'type', 'command', 'args', 'options'])
// r24 L130:DSH 任务里的 DSH 字段(如 dependsOn)是「同一 DSH 字段重复」——下次保存移除,
// 不随未声明字段写回。它们以补充文件为唯一出处,写进 tasks.json 会让 VS Code 按另一套执行
const DSH_OWNED_FIELDS = new Set(['dependsOn'])
function undeclaredFieldsOf(node) {
  const out = []
  for (const member of node?.members ?? []) {
    if (DECLARED_TASK_KEYS.has(member.key)) continue
    if (DSH_OWNED_FIELDS.has(member.key)) continue
    out.push([member.key, nodeToValue(member.value)])
  }
  return out
}
// 原任务块里「未声明字段」的个数(含 DSH 字段):和 undeclaredFieldsOf 的差就是被剔掉的冲突字段
const rawUndeclaredCountOf = (node) => (node?.members ?? []).filter((member) => !DECLARED_TASK_KEYS.has(member.key)).length

// 任务块文本(首行不带缩进):块内各行缩进一层,追加与就地替换共用同一份排版
// 任务块文本(首行不带缩进):块内成员行带一层缩进,闭括号回到块首层(无缩进)。
// taskTextOf(task, indent) 已按 indent 排好块内成员行并把闭括号落在文件缩进那一层,
// 这里把闭括号退回到块首,让「追加」与「就地替换」都能由调用方统一补行首缩进
function blockTextOf(task, indent) {
  const lines = taskTextOf(task, indent).split('\n')
  lines[lines.length - 1] = '}'
  return lines.join('\n')
}

// 就地替换用的块(首行不带缩进)。三处缩进分开算,错一处就会随保存次数漂移:
//   memberIndent 块内成员行的完整缩进(行首那层 + 一层文件缩进)
//   closeIndent  闭括号的完整缩进(行首那层,闭括号不在行首,拿不到调用方补的前缀)
function blockFor(task, memberIndent, closeIndent) {
  const lines = taskTextOf(task, memberIndent).split('\n')
  lines[lines.length - 1] = `${closeIndent}}`
  return lines.join('\n')
}

// 收尾大括号:与首行同层
const closingOf = (task) => taskTextOf(task, '').split('\n').pop().trim()

// 区间起点到行首之间全是空白时返回这段空白,否则返回空串
function lineStartOf(body, index) {
  const at = body.lastIndexOf('\n', index - 1)
  return at < 0 ? 0 : at + 1
}

// 删除元素时连带它前面的逗号与空白(第一个元素则删后面的逗号),保证 JSON 仍然合法
function removalRange(body, span, allSpans) {
  const index = allSpans.indexOf(span)
  if (index > 0) {
    let cursor = span.start - 1
    while (cursor >= 0 && /\s/.test(body[cursor])) cursor -= 1
    if (body[cursor] === ',') return { start: cursor, end: span.end }
    return { start: span.start, end: span.end }
  }
  if (allSpans.length > 1) {
    let cursor = span.end
    while (cursor < body.length && /\s/.test(body[cursor])) cursor += 1
    if (body[cursor] === ',') return { start: span.start, end: cursor + 1 }
  }
  return { start: span.start, end: span.end }
}

/**
 * 按账本从零生成一份 tasks.json(任务文件缺失后的「重建任务文件」)。
 * 任务按账本 configs 的书写顺序逐条写入,顶层补上 version 的当前主版本。
 */
export function rebuildTasksFile(configs) {
  const head = '{\n  "version": "2.0.0",\n  "tasks": '
  const items = configs.map((config) => taskTextOf(config, '    '))
  const body = items.length === 0 ? '[]' : `[\n${items.join(',\n')}\n  ]`
  return `${head}${body}\n}\n`
}

// 磁盘文件能解析就沿用它的换行符与缩进;有语法错误时采用默认格式
export function formatFor(text) {
  const parsed = parseTasksText(text)
  if (parsed.ok === true) return { eol: parsed.format.eol, indent: parsed.format.indent, bom: parsed.bom === true }
  const fallback = detectFormat('', { members: [] })
  return { eol: fallback.eol, indent: fallback.indent, bom: false }
}
