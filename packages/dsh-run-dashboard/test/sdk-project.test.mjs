import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveSdkCommand, sdkProfileOf, validateSdkProfile } from '../src/model/sdk-profile.js'

const custom = {
  schemaVersion: 1, id: 'demo', name: 'Demo', run: { executable: 'demo' },
  fields: [{ id: 'binary', type: 'path' }, { id: 'args', type: 'args' }],
}
const project = { markers: ['demo.lock'], exclude: ['tmp/**'], include: ['**/*.demo'] }

test('内置 SDK：Go 指向编译产物，Node、Python 提供项目边界、缓存排除与依赖初始化建议', () => {
  const go = sdkProfileOf({}, 'go').project
  assert.equal(go.artifact, 'output')
  assert.ok(go.markers.includes('go.mod'))
  for (const [id, marker, cache] of [['node', 'package.json', 'node_modules'], ['python', 'requirements.txt', '__pycache__']]) {
    const spec = sdkProfileOf({}, id).project
    assert.ok(spec.markers.includes(marker))
    assert.ok(spec.exclude.includes(cache))
    assert.ok(spec.init.watch.includes(marker))
    assert.ok(spec.init.command.trim())
    assert.ok(Object.isFrozen(spec.init.watch))
  }
})

test('模板的项目声明可省略，文件与初始化建议不改变运行命令', () => {
  const init = { command: 'demo prepare', watch: ['demo.lock'] }
  for (const spec of [undefined, project, { ...project, init }, { ...project, artifact: 'binary' }]) {
    assert.deepEqual(resolveSdkCommand({ ...custom, project: spec }, 'run', {}), { ok: true, command: 'demo', args: [] })
  }
})

test('模板定义拒绝非法项目声明，错误指向对应字段', () => {
  const init = { command: 'demo prepare', watch: ['demo.lock'] }
  for (const [field, invalid] of [
    ['project', 'oops'], ['project.markers', { ...project, markers: '../file' }],
    ['project.markers', { ...project, markers: ['/file'] }], ['project.exclude', { ...project, exclude: ['../outside'] }],
    ['project.include', { ...project, include: [42] }], ['project.init', { ...project, init: true }],
    ['project.init.command', { ...project, init: { ...init, command: ' ' } }],
    ['project.init.watch', { ...project, init: { ...init, watch: ['../lock'] } }],
    ['project.init.watch', { ...project, init: { ...init, watch: ['*.lock'] } }],
    ['project.artifact', { ...project, artifact: 'args' }], ['project.artifact', { ...project, artifact: 'unknown' }],
  ]) {
    const result = validateSdkProfile({ ...custom, project: invalid })
    assert.equal(result.ok, false, field)
    assert.equal(result.field, field)
  }
})
