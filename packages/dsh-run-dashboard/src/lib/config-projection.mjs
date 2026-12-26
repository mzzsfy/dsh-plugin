// tasks.json 的任务级投影操作:覆盖写回、删除任务、追加新任务。
// 第 3 节「`tasks.json` 怎么读、怎么写回」与「覆盖」两节的落地点。
//
// 和 tasks-writer.mjs 的分工:tasks-writer 负责「一条任务的文本长什么样、怎么追加到末尾」;
// 这里负责「一整组任务按原顺序就地写回」——覆盖时任务要回到基准那一刻的位置,
// 不能一律追加到末尾。

import { DSH_TASK_TYPE } from './config-task.mjs'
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
 *   newBlocks      Map<原名, task>    新内容包含写回后的任务名
 *   remove         Set<label>         要删掉的 DSH 任务
 *   keepNames      Set<label>         名字已被用户任务占用:即使落在 newBlocks 里也不替换
 *   pending        [{ label, task }]  文件里没有的任务(新建、重建):按数组顺序追加到末尾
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
  const edits = []
  if (typeof parsed.value.version !== 'string') {
    const version = parsed.ast.members.findLast(member => member.key === 'version')
    if (version) edits.push({ ...version.value, text: JSON.stringify(TASKS_VERSION) })
    else {
      const start = parsed.ast.members[0].keyStart
      edits.push({ start, end: start, text: `"version": ${JSON.stringify(TASKS_VERSION)},${separatorBefore(parsed, start)}` })
    }
  }
  for (const [index, span] of spans.spans.entries()) {
    const value = parsed.value.tasks[index]
    const label = typeof value?.label === 'string' ? value.label : null
    if (label === null || present.has(label)) continue
    present.add(label)
    if (remove.has(label)) {
      edits.push({ ...removalRange(source, span, spans.spans), text: '' })
      continue
    }
    if (keepNames.has(label)) continue
    if (newBlocks.has(label)) {
      const task = newBlocks.get(label)
      present.add(task.label)
      editMembers(parsed, span.node, {
        label: task.label,
        type: DSH_TASK_TYPE,
        command: task.command,
        args: task.args ?? (Array.isArray(value.args) ? [] : undefined),
        options: { cwd: task.options?.cwd, env: task.options?.env },
        dependsOn: undefined,
      }, edits)
    } else if (plan.managed?.has(label) && value.type === DSH_TASK_TYPE && Object.hasOwn(value, 'dependsOn')) {
      // 依赖归账本管理，只移除重复声明，不重写其他字段。
      editMembers(parsed, span.node, { dependsOn: undefined }, edits)
    }
  }

  // 所有区间基于同一份原文，后置的 version 也不会因任务长度变化而错位。
  let next = source
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start || b.end - a.end)) {
    next = next.slice(0, start) + text + next.slice(end)
  }
  const appended = (plan.pending ?? []).filter((item) => present.has(item.label) === false)
  for (const item of appended) {
    const after = appendTask(next, taskTextOf(item.task, indent))
    if (after === null) return { ok: false, reason: 'shape-invalid' }
    next = after
  }
  return {
    ok: true,
    text: `${parsed.bom === true ? BOM_CHAR : ''}${next}`,
    appended: appended.map((item) => item.label),
    removed: [...remove].filter((label) => present.has(label)),
  }
}

// 只借用行首的空白；紧凑写法中键之前的内容不是缩进。
function separatorBefore({ body, format }, start) {
  const prefix = body.slice(body.lastIndexOf('\n', start - 1) + 1, start)
  return prefix.trim() === '' ? format.eol + prefix : ' '
}

// 参数按位置改值。缩短时只删除多余的值和分隔逗号，保留间隙里的注释。
function editArgs(parsed, node, args, edits) {
  const { items } = node
  for (const [index, item] of items.entries()) {
    if (index < args.length && item.value === args[index]) continue
    edits.push({ start: item.start, end: item.end, text: index < args.length ? JSON.stringify(args[index]) : '' })
    if (index < args.length) continue
    const comma = items[index - 1]?.comma
    if (comma != null) edits.push({ start: comma, end: comma + 1, text: '' })
  }
  const last = items.at(-1)
  if (!args.length && last?.comma != null) edits.push({ start: last.comma, end: last.comma + 1, text: '' })
  if (args.length > items.length) {
    const start = last?.end ?? node.start + 1
    const separator = last ? `,${separatorBefore(parsed, last.start)}` : ', '
    const added = args.slice(items.length).map(value => JSON.stringify(value))
    edits.push({ start, end: start, text: (last ? separator : '') + added.join(separator) })
  }
}

// 未列出的外部成员不动。环境变量则由草稿完整管理，缺少的键要删除。
function editMembers(parsed, node, patch, edits, environment = false) {
  const existing = new Map(node.members.map(member => [member.key, member]))
  let last = null
  for (const member of node.members) {
    const { key, keyStart, value, comma } = member
    if (Object.hasOwn(patch, key) ? patch[key] === undefined : environment) {
      edits.push({ start: keyStart, end: value.end, text: '' })
      if (comma !== null) edits.push({ start: comma, end: comma + 1, text: '' })
      continue
    }
    last = member
    if (!Object.hasOwn(patch, key) || existing.get(key) !== member) continue
    if (!environment && (key === 'options' || key === 'env') && value.type === 'object') {
      editMembers(parsed, value, patch[key], edits, key === 'env')
      continue
    }
    if (!environment && key === 'args' && value.type === 'array') {
      editArgs(parsed, value, patch.args, edits)
      continue
    }
    const text = JSON.stringify(patch[key])
    if (JSON.stringify(nodeToValue(value)) !== text) edits.push({ start: value.start, end: value.end, text })
  }
  // 删除末尾一段成员时，连同前一项的分隔逗号一起删，注释和空白仍留在原处。
  if (last && last !== node.members.at(-1)) edits.push({ start: last.comma, end: last.comma + 1, text: '' })
  const added = Object.entries(patch)
    .filter(([key, value]) => value !== undefined && !existing.has(key))
    .map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`)
  if (added.length) {
    const start = last ? last.value.end : node.start + 1
    const separator = last ? `,${separatorBefore(parsed, last.keyStart)}` : ', '
    edits.push({ start, end: start, text: (last ? separator : '') + added.join(separator) })
  }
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
