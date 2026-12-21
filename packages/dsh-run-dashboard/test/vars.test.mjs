import { test } from 'node:test'
import assert from 'node:assert/strict'

import { expandVars, expandVarsDeep } from '../src/lib/vars.mjs'

const ctx = { workspace: '/home/u/proj' }

test('展开:${workspaceFolder} 换成工作区绝对路径', () => {
  assert.equal(expandVars('${workspaceFolder}', ctx), '/home/u/proj')
})

test('展开:嵌在别的字符串中间也换', () => {
  assert.equal(expandVars('cd ${workspaceFolder}/sub', ctx), 'cd /home/u/proj/sub')
})

test('展开:${workspaceFolderBasename} 只取最后一段', () => {
  assert.equal(expandVars('${workspaceFolderBasename}', ctx), 'proj')
})

test('展开:Windows 路径的 basename 也正确', () => {
  assert.equal(expandVars('${workspaceFolderBasename}', { workspace: 'C:\\a\\b\\proj' }), 'proj')
})

test('展开:认不出来的变量原样保留', () => {
  assert.equal(expandVars('${unknownVar}', ctx), '${unknownVar}')
})

test('展开:没有 file 上下文时 ${file} 原样保留', () => {
  assert.equal(expandVars('${file}', ctx), '${file}')
})

test('展开:有 file 上下文时换掉 file 与 fileDirname', () => {
  const withFile = { workspace: '/p', file: '/p/src/a.js' }
  assert.equal(expandVars('${file}', withFile), '/p/src/a.js')
  assert.equal(expandVars('${fileDirname}', withFile), '/p/src')
})

test('展开:非字符串原样返回', () => {
  assert.equal(expandVars(42, ctx), 42)
  assert.equal(expandVars(null, ctx), null)
})

test('展开:数组与对象递归展开', () => {
  const result = expandVarsDeep({ a: '${workspaceFolder}', b: ['${workspaceFolderBasename}'] }, ctx)
  assert.equal(result.a, '/home/u/proj')
  assert.equal(result.b[0], 'proj')
})

test('展开:嵌套对象里的值也展开', () => {
  const result = expandVarsDeep({ options: { cwd: '${workspaceFolder}', env: { ROOT: '${workspaceFolder}/x' } } }, ctx)
  assert.equal(result.options.cwd, '/home/u/proj')
  assert.equal(result.options.env.ROOT, '/home/u/proj/x')
})

test('展开:原对象不被修改', () => {
  const source = { a: '${workspaceFolder}' }
  expandVarsDeep(source, ctx)
  assert.equal(source.a, '${workspaceFolder}')
})
