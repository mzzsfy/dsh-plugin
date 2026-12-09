// vars:占位符展开与"解析不了就原样保留"的边界。
import test from 'node:test'
import assert from 'node:assert/strict'

import { expandCommandSpec, expandEnv, expandVars, VARIABLE_NAMES } from '../src/lib/vars.mjs'

const context = {
  workspace: 'C:/work/demo',
  userHome: 'C:/Users/tester',
  file: 'C:/work/demo/src/main/java/com/demo/Main.java',
  mainClass: 'com.demo.Main',
  env: { PORT: '8080', EMPTY: '' },
}

test('支持的变量全集', () => {
  assert.deepEqual([...VARIABLE_NAMES].sort(), [
    'file', 'fileDir', 'fileNoExt', 'mainClass', 'userHome', 'workspace', 'workspaceFolder',
  ])
})

test('workspace 与 workspaceFolder 同义', () => {
  assert.equal(expandVars('${workspace}/target', context), 'C:/work/demo/target')
  assert.equal(expandVars('${workspaceFolder}/target', context), 'C:/work/demo/target')
})

test('userHome / mainClass', () => {
  assert.equal(expandVars('${userHome}/.m2', context), 'C:/Users/tester/.m2')
  assert.equal(expandVars('--main=${mainClass}', context), '--main=com.demo.Main')
})

test('file / fileDir / fileNoExt 从同一个文件路径派生', () => {
  assert.equal(expandVars('${file}', context), 'C:/work/demo/src/main/java/com/demo/Main.java')
  assert.equal(expandVars('${fileDir}', context), 'C:/work/demo/src/main/java/com/demo')
  assert.equal(expandVars('${fileNoExt}', context), 'C:/work/demo/src/main/java/com/demo/Main')
})

test('env:NAME 从传入环境取值', () => {
  assert.equal(expandVars('http://localhost:${env:PORT}', context), 'http://localhost:8080')
  // 空字符串是合法取值,不当成解析失败
  assert.equal(expandVars('[${env:EMPTY}]', context), '[]')
})

test('解析不了的原样保留:缺上下文、缺环境变量、非法名字、未知变量', () => {
  assert.equal(expandVars('${file}', {}), '${file}')
  assert.equal(expandVars('${mainClass}', { workspace: 'C:/w' }), '${mainClass}')
  assert.equal(expandVars('${env:MISSING}', context), '${env:MISSING}')
  assert.equal(expandVars('${env:1bad}', context), '${env:1bad}')
  assert.equal(expandVars('${env:}', context), '${env:}')
  assert.equal(expandVars('${unknownVar}', context), '${unknownVar}')
})

test('多个占位符、相邻占位符、无占位符', () => {
  assert.equal(expandVars('${workspace}:${env:PORT}', context), 'C:/work/demo:8080')
  assert.equal(expandVars('${workspace}${workspaceFolder}', context), 'C:/work/demoC:/work/demo')
  assert.equal(expandVars('plain text', context), 'plain text')
  assert.equal(expandVars('', context), '')
})

test('嵌套花括号不当作占位符(正则只认单层内容)', () => {
  assert.equal(expandVars('${workspace}-${a{b}}', context), 'C:/work/demo-${a{b}}')
})

test('非字符串输入原样返回,不抛错', () => {
  for (const value of [undefined, null, 42, {}, []]) assert.equal(expandVars(value, context), value)
})

test('expandCommandSpec:只展开 command / args / shellCommand,不动结构', () => {
  const structured = expandCommandSpec({
    command: '${workspace}/mvnw',
    args: ['-Dx=${env:PORT}', 'run'],
    extra: '${workspace}',
  }, context)
  assert.equal(structured.command, 'C:/work/demo/mvnw')
  assert.deepEqual(structured.args, ['-Dx=8080', 'run'])
  assert.equal(structured.extra, '${workspace}', '未知字段不展开(留给后续里程碑解释)')

  const shelled = expandCommandSpec({ shellCommand: 'java -cp ${workspace}/target/classes ${mainClass}' }, context)
  assert.equal(shelled.shellCommand, 'java -cp C:/work/demo/target/classes com.demo.Main')
  assert.equal(shelled.command, undefined, '不得凭空补出 command,否则会与 shellCommand 互斥校验冲突')
})

test('expandCommandSpec:非对象原样返回', () => {
  assert.equal(expandCommandSpec(null, context), null)
  assert.equal(expandCommandSpec(undefined, context), undefined)
})

test('expandEnv:值展开,非对象给空对象', () => {
  assert.deepEqual(expandEnv({ CLASSPATH: '${workspace}/target/classes' }, context), { CLASSPATH: 'C:/work/demo/target/classes' })
  assert.deepEqual(expandEnv(undefined, context), {})
  assert.deepEqual(expandEnv(null, context), {})
})