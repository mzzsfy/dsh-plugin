import { test } from 'node:test'
import assert from 'node:assert/strict'

import { formatArguments, parseArguments } from '../src/model/argument-line.js'

// 往返性质:format 后再 parse 还原原参数列表,且输出文本再解析保持稳定。
const assertRoundTrip = (args, text) => {
  const formatted = formatArguments(args)
  if (text !== undefined) assert.equal(formatted, text)
  assert.deepEqual(parseArguments(formatted), args)
  assert.equal(formatArguments(parseArguments(formatted)), formatted)
}

test('空文本解析为空数组', () => {
  // Given 只有空格或空串的文本 When parseArguments Then 得到空数组
  assert.deepEqual(parseArguments(''), [])
  assert.deepEqual(parseArguments('   \t  '), [])
})

test('空参数列表格式化为空文本', () => {
  // Given 空数组 When formatArguments Then 输出空串且可解析回空数组
  assertRoundTrip([], '')
})

test('双引号分组的参数解析与格式化往返', () => {
  // Given 含空格的参数 When 格式化后解析 Then 保持为单个参数
  assert.deepEqual(parseArguments('--name "hello world" -v'), ['--name', 'hello world', '-v'])
  assertRoundTrip(['--name', 'hello world', '-v'])
})

test('空参数在格式化和解析中保留', () => {
  // Given 含空串的列表 When 往返 Then 空串参数不丢失
  assertRoundTrip(['', 'a', ''])
  assert.deepEqual(parseArguments('"" a ""'), ['', 'a', ''])
})

test('Windows 反斜线路径与双引号往返', () => {
  // Given 含反斜线的路径和含双引号的参数 When 往返 Then 字面值不变
  assertRoundTrip(['C:\\Program Files\\app.exe', '--out', 'D:\\logs\\run 1.txt'])
  assertRoundTrip(['say "hi"', 'a"b'])
})

test('多个连续空格只作分隔', () => {
  // Given 参数间多个空格 When 解析 Then 不产生空参数
  assert.deepEqual(parseArguments('  a    b\t\tc  '), ['a', 'b', 'c'])
})

test('中文字符参数往返', () => {
  // Given 中文参数与含空格的中文 When 往返 Then 原样保留
  assertRoundTrip(['--标题', '运行 看板', '中文任务'])
  assert.deepEqual(parseArguments('--标题 "运行 看板" 中文任务'), ['--标题', '运行 看板', '中文任务'])
})

test('单引号是字面值而非分组符', () => {
  // Given 含单引号的参数 When 往返 Then 单引号按字面值保留
  assertRoundTrip(["it's", "'quoted'", "a 'b' c"])
  assert.deepEqual(parseArguments("it's 'a b'"), ["it's", "'a", "b'"])
})

test('未闭合双引号按字面量保留且不抛异常', () => {
  // Given 未闭合的双引号 When 解析 Then 原样保留文本不抛异常
  assert.deepEqual(parseArguments('--name "unterminated value'), ['--name', '"unterminated value'])
  assert.deepEqual(parseArguments('"'), ['"'])
  assert.deepEqual(parseArguments('a "b c'), ['a', '"b c'])
})
