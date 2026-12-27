import assert from 'node:assert/strict'
import { test } from 'node:test'
import { executionPaths, invalidProjectRelativeCwd, projectRootOf } from '../src/lib/remote-project.mjs'

const local = 'D:/work/shop'

test('SSH 副本与 WSL 共享根：只接受不依赖实际根路径的项目内目录', () => {
  for (const cwd of [undefined, null, '', '.', 'src', 'a/../src', '${workspaceFolder}', '${workspaceFolder}/src']) {
    assert.equal(invalidProjectRelativeCwd(cwd), false, String(cwd))
  }
  for (const cwd of [false, '/src', 'C:/src', 'C:\\src', '..', '../src', 'sub/../../files', '${workspaceFolder}/../src', '${workspaceFolderBasename}', 'sub/${workspaceFolder}']) {
    assert.equal(invalidProjectRelativeCwd(cwd), true, String(cwd))
  }
})

test('本地项目、SSH 主机和远程容器的工作区不交叉，运行路径由启动时指定', () => {
  assert.deepEqual(executionPaths({ type: 'local' }, local, 'src'), { workspace: local, cwd: 'src' })
  // 承载类目标的运行路径是启动时指定的目标内绝对路径:它就是项目根,${workspaceFolder} 展开成它
  assert.deepEqual(executionPaths({ type: 'ssh' }, local, '/srv/shop', projectRootOf({ type: 'ssh' }, '/srv/shop')), { workspace: '/srv/shop', cwd: '/srv/shop' })
  assert.deepEqual(executionPaths({ type: 'docker-remote' }, local, '/app', projectRootOf({ type: 'docker-remote' }, '/app')), { workspace: '/app', cwd: '/app' })
  // 省略时回落目标默认根
  assert.deepEqual(executionPaths({ type: 'docker-remote' }, local), { workspace: '/work', cwd: '/work' })
  assert.deepEqual(executionPaths({ type: 'ssh' }, local), { workspace: '/', cwd: '/' })
  // 相对路径相对项目根
  assert.deepEqual(executionPaths({ type: 'ssh' }, local, 'src', '/srv/shop'), { workspace: '/srv/shop', cwd: '/srv/shop/src' })
  assert.deepEqual(executionPaths({ type: 'ssh' }, local, '${workspaceFolder}/src', '/srv/shop'), { workspace: '/srv/shop', cwd: '/srv/shop/src' })
  // 绝对路径必须在项目根内:sssh 交付后项目根是交付副本目录
  assert.equal(executionPaths({ type: 'ssh' }, local, '/other', '/srv/shop'), null)
  assert.deepEqual(executionPaths({ type: 'ssh' }, local, '/srv/shop/src', '/srv/shop'), { workspace: '/srv/shop', cwd: '/srv/shop/src' })
})

test('相对路径不能借根逃出项目；Windows 路径不能变成 Linux 路径', () => {
  for (const cwd of ['../outside', 'src/../../outside', '${workspaceFolder}/../outside']) {
    assert.equal(executionPaths({ type: 'ssh' }, local, cwd, '/srv/shop'), null, cwd)
  }
  for (const cwd of ['D:/local', 'E:\\local', '\\\\host\\share', '/bad\0path']) {
    assert.equal(executionPaths({ type: 'ssh' }, local, cwd), null, cwd)
  }
  for (const cwd of [true, ['src'], 1, { path: 'test' }]) assert.equal(executionPaths({ type: 'ssh' }, local, cwd), null)
})

test('项目根就是启动时指定的绝对路径；容器默认根是挂载点', () => {
  assert.equal(projectRootOf({ type: 'ssh' }, '/srv/shop'), '/srv/shop')
  assert.equal(projectRootOf({ type: 'docker-remote' }, '/app'), '/app')
  assert.equal(projectRootOf({ type: 'docker-remote' }, ''), '/work')
  assert.equal(projectRootOf({ type: 'ssh' }, 'src'), '/')
  assert.equal(projectRootOf({ type: 'local' }, '/app'), null)
})

test('容器项目目录不以引擎所在主机路径或本机路径替代，挂载源不是工作目录', () => {
  const mapped = { type: 'docker-remote', volumes: ['/srv/remote:/app'] }
  // 绝对路径启动时它就是项目根;不给根时只允许落在默认根内
  assert.deepEqual(executionPaths(mapped, local, '/app/web', projectRootOf(mapped, '/app/web')), { workspace: '/app/web', cwd: '/app/web' })
  assert.equal(executionPaths(mapped, local, '/app/web'), null)
  assert.deepEqual(executionPaths({ type: 'ssh' }, local, ''), { workspace: '/', cwd: '/' })
})
