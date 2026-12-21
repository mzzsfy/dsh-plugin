import assert from 'node:assert/strict'
import { test } from 'node:test'
import { executionPaths } from '../src/lib/remote-project.mjs'

const local = 'D:/work/shop'
const host = { type: 'ssh', cwd: '/srv/shop' }
const container = { type: 'docker-remote', cwd: '/app' }

test('本地项目、SSH 主机和远程容器的工作区不交叉，工作目录以最终执行位置为准', () => {
  assert.deepEqual(executionPaths({ type: 'local' }, local, 'src'), { workspace: local, cwd: 'src' })
  assert.deepEqual(executionPaths(host, local, 'src'), { workspace: '/srv/shop', cwd: '/srv/shop/src' })
  assert.deepEqual(executionPaths(container, local, 'src'), { workspace: '/app', cwd: '/app/src' })
  assert.deepEqual(executionPaths(container, local), { workspace: '/app', cwd: '/app' })
  assert.equal(executionPaths(host, local, '${workspaceFolder}/src/../test files').cwd, '/srv/shop/test files')
  assert.equal(executionPaths(host, local, '/srv/other').cwd, '/srv/other')
})

test('相对路径不能逃出项目；Windows 路径不能变成 Linux 上的相对目录', () => {
  for (const cwd of ['../outside', 'src/../../outside', '${workspaceFolder}/../outside', 'D:/local', 'E:\\local', '\\\\host\\share', '/bad\0path']) {
    assert.equal(executionPaths(host, local, cwd), null, cwd)
  }
  assert.equal(executionPaths({ ...host, cwd: 'D:/root' }, local), null)
  for (const cwd of [true, ['src'], 1, { path: 'test' }]) assert.equal(executionPaths(host, local, cwd), null)
})

test('容器项目目录不以引擎所在主机路径或本机路径替代，挂载源不是工作目录', () => {
  const mapped = { ...container, volumes: ['/srv/remote:/app'] }
  assert.deepEqual(executionPaths(mapped, local, '${workspaceFolder}/web'), { workspace: '/app', cwd: '/app/web' })
  assert.deepEqual(executionPaths(host, local, ''), { workspace: '/srv/shop', cwd: '/srv/shop' })
})
