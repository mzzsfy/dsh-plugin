import { test } from 'node:test'
import assert from 'node:assert/strict'

import { detectFormat, nodeToValue, parseTasksText, taskSpans } from '../src/lib/jsonc.mjs'

test('JSONC:普通 JSON 可解析', () => {
  const result = parseTasksText('{"version":"2.0.0","tasks":[]}')
  assert.equal(result.ok, true)
  assert.equal(result.value.version, '2.0.0')
  assert.deepEqual(result.value.tasks, [])
})

test('JSONC:行注释合法,不算语法错误', () => {
  const text = `{
  // 这是注释
  "version": "2.0.0",
  "tasks": [] // 尾注释
}`
  const result = parseTasksText(text)
  assert.equal(result.ok, true)
  assert.equal(result.value.version, '2.0.0')
})

test('JSONC:块注释合法', () => {
  const text = '{ /* 块 */ "version": "2.0.0", "tasks": [/*空*/] }'
  const result = parseTasksText(text)
  assert.equal(result.ok, true)
})

test('JSONC:尾逗号合法', () => {
  const result = parseTasksText('{"version":"2.0.0","tasks":[],}')
  assert.equal(result.ok, true)
})

test('JSONC:开头 UTF-8 BOM 跳过,不算语法错误', () => {
  const result = parseTasksText('\uFEFF{"version":"2.0.0","tasks":[]}')
  assert.equal(result.ok, true)
  assert.equal(result.bom, true)
})

test('JSONC:块注释未闭合报语法错误', () => {
  const result = parseTasksText('{ /* 没闭合 "version": "2.0.0" }')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'syntax-error')
})

test('JSONC:顶层不是对象按 shape-invalid', () => {
  const result = parseTasksText('[]')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'shape-invalid')
})

test('JSONC:顶层对象之后还有内容报语法错误', () => {
  const result = parseTasksText('{"a":1} 多余')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'syntax-error')
})

test('JSONC:字符串转义解析正确', () => {
  const result = parseTasksText('{"label":"a\\tb\\u4e2d"}')
  assert.equal(result.value.label, 'a\tb中')
})

test('格式探测:CRLF 文件取 CRLF', () => {
  const text = '{\r\n  "version": "2.0.0",\r\n  "tasks": []\r\n}\r\n'
  const result = parseTasksText(text)
  assert.equal(result.ok, true)
  assert.equal(result.format.eol, '\r\n')
})

test('格式探测:LF 文件取 LF', () => {
  const result = parseTasksText('{\n  "version": "2.0.0",\n  "tasks": []\n}\n')
  assert.equal(result.format.eol, '\n')
})

test('格式探测:缩进取第一个任务对象所在那一块', () => {
  const text = `{
    "version": "2.0.0",
    "tasks": [
        {
            "label": "a"
        }
    ]
}`
  const result = parseTasksText(text)
  assert.equal(result.ok, true)
  assert.equal(result.format.indent, '        ')
})

test('格式探测:没有任务时用默认缩进', () => {
  const result = parseTasksText('{"version":"2.0.0","tasks":[]}')
  assert.equal(result.format.indent, '  ')
})

test('任务区间:给出每个任务对象在正文里的起止位置', () => {
  const text = '{"tasks": [{"label": "a"}, {"label": "b"}]}'
  const result = parseTasksText(text)
  const spans = taskSpans(result.ast)
  assert.equal(spans.spans.length, 2)
  assert.equal(text.slice(spans.spans[0].start, spans.spans[0].end), '{"label": "a"}')
  assert.equal(text.slice(spans.spans[1].start, spans.spans[1].end), '{"label": "b"}')
})

test('任务区间:没有 tasks 字段时返回 null', () => {
  const result = parseTasksText('{"version":"2.0.0"}')
  assert.equal(taskSpans(result.ast), null)
})

test('nodeToValue:嵌套结构转普通值', () => {
  const result = parseTasksText('{"a":{"b":[1,true,null,"s"]}}')
  assert.deepEqual(nodeToValue(result.ast), { a: { b: [1, true, null, 's'] } })
})

test('detectFormat 可直接调用', () => {
  const result = parseTasksText('{\n  "tasks": [\n\t\t{"label": "a"}\n  ]\n}')
  const format = detectFormat(result.body, result.ast)
  assert.equal(format.eol, '\n')
  assert.equal(format.indent, '\t\t')
})
