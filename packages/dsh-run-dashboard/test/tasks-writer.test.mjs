import { test } from 'node:test'
import assert from 'node:assert/strict'

import { appendTask, removeTaskByLabel, taskTextOf } from '../src/lib/tasks-writer.mjs'
import { parseTasksText, taskSpans } from '../src/lib/jsonc.mjs'

const config = {
  configId: 'c-a',
  label: 'my-service',
  command: 'node',
  args: ['index.js'],
  options: { cwd: '${workspaceFolder}', env: {} },
}

test('序列化:键序固定,短数组写一行', () => {
  const text = taskTextOf(config, '  ')
  assert.match(text, /"label": "my-service"/)
  assert.ok(text.indexOf('"label"') < text.indexOf('"type"'))
  assert.ok(text.indexOf('"type"') < text.indexOf('"command"'))
  assert.match(text, /"args": \["index\.js"\]/)
})

test('追加:空数组里塞入任务块', () => {
  const source = '{\n  "version": "2.0.0",\n  "tasks": []\n}\n'
  const result = appendTask(source, taskTextOf(config, '    '))
  assert.notEqual(result, null)
  const parsed = parseTasksText(result)
  assert.equal(parsed.ok, true)
  const spans = taskSpans(parsed.ast)
  assert.equal(spans.spans.length, 1)
})

test('追加:保留用户写的注释', () => {
  const source = '{\n  // 用户自己的注释\n  "version": "2.0.0",\n  "tasks": [\n    // 已有任务\n    { "label": "other", "type": "npm", "script": "build" }\n  ]\n}\n'
  const result = appendTask(source, taskTextOf(config, '    '))
  assert.notEqual(result, null)
  assert.ok(result.includes('// 用户自己的注释'), '顶层注释必须原样保留')
  assert.ok(result.includes('// 已有任务'), '数组内注释必须原样保留')
})

test('追加:保留 CRLF', () => {
  const source = '{\r\n  "version": "2.0.0",\r\n  "tasks": []\r\n}\r\n'
  const result = appendTask(source, taskTextOf(config, '    '))
  assert.notEqual(result, null)
  assert.ok(result.includes('\r\n'), '必须继续用 CRLF')
})

test('追加:保留 BOM', () => {
  const source = '\uFEFF{\n  "version": "2.0.0",\n  "tasks": []\n}\n'
  const result = appendTask(source, taskTextOf(config, '    '))
  assert.notEqual(result, null)
  assert.equal(result[0], '\uFEFF', 'BOM 必须保留')
})

test('追加:已有尾随逗号时不重复补逗号', () => {
  const source = '{\n  "version": "2.0.0",\n  "tasks": [\n    { "label": "other", "type": "npm" },\n  ]\n}\n'
  const result = appendTask(source, taskTextOf(config, '    '))
  assert.notEqual(result, null)
  const parsed = parseTasksText(result)
  assert.equal(parsed.ok, true, '结果必须是合法 JSONC')
  assert.equal((result.match(/\},\s*,/g) ?? []).length, 0, '不允许出现双逗号')
})

test('追加:没有 tasks 数组时返回 null', () => {
  const source = '{\n  "version": "2.0.0"\n}\n'
  assert.equal(appendTask(source, taskTextOf(config, '  ')), null)
})

test('追加:源文件语法错误时返回 null', () => {
  assert.equal(appendTask('{ "tasks": [ ', taskTextOf(config, '  ')), null)
})

test('删除:删掉指定 label 的任务,其余保留', () => {
  const source = '{\n  "version": "2.0.0",\n  "tasks": [\n    { "label": "keep", "type": "npm" },\n    { "label": "drop", "type": "process" }\n  ]\n}\n'
  const result = removeTaskByLabel(source, 'drop')
  assert.notEqual(result, null)
  const parsed = parseTasksText(result)
  assert.equal(parsed.ok, true, '删完必须仍是合法 JSONC')
  assert.ok(result.includes('"keep"'))
  assert.equal(result.includes('"drop"'), false)
})

test('删除:删第一个元素时不留悬空逗号', () => {
  const source = '{\n  "tasks": [\n    { "label": "drop" },\n    { "label": "keep" }\n  ]\n}\n'
  const result = removeTaskByLabel(source, 'drop')
  assert.notEqual(result, null)
  const parsed = parseTasksText(result)
  assert.equal(parsed.ok, true)
  const spans = taskSpans(parsed.ast)
  assert.equal(spans.spans.length, 1)
})

test('删除:label 不存在时原样返回', () => {
  const source = '{\n  "tasks": [{ "label": "keep" }]\n}\n'
  assert.equal(removeTaskByLabel(source, '不存在'), source)
})
