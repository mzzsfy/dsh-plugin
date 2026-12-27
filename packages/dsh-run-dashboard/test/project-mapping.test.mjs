import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProjectMappings } from '../src/lib/project-mapping.mjs'
import { serverIdOf } from '../src/lib/docker-servers.mjs'
import { resolveTarget } from '../src/lib/targets.mjs'

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'rd-mapping-'))
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 5 }))
  const workspace = join(dataDir, 'first')
  const other = join(dataDir, 'second')
  for (const dir of [workspace, other]) {
    await mkdir(join(dir, 'src'), { recursive: true })
    await writeFile(join(dir, 'src', 'site.js'), 'console.log(1)')
  }
  const server = { name: '开发机', transport: 'ssh', sshHost: 'example.invalid', auth: 'password', username: 'runner', port: 22, hostFingerprint: `SHA256:${'A'.repeat(43)}` }
  // 目标不带运行路径:它由启动时(配置的 options.cwd)指定,这里记住本次测试用的启动路径
  const target = { type: 'docker-remote', image: 'node:22', targetId: 'site', sshHost: server.sshHost, serverId: serverIdOf(server) }
  const settings = { targets: [target], dockerServers: [server] }
  const mappings = createProjectMappings(dataDir)
  let cwd = '/app'
  const edit = (action, overrides) => mappings.edit(settings, { targetId: target.targetId, workspace, paths: ['src/site.js'], action, cwd, ...overrides })
  const resolve = () => resolveTarget(settings, target.targetId).target
  return {
    workspace, other, resolve, mappings, edit, server, target, dataDir,
    setCwd: (value) => { cwd = value },
  }
}

test('项目清单：不跨工作区复用，连接改名仍可用，指纹变化、镜像变化或启动路径变化必须重选', async t => {
  const { workspace, other, resolve, mappings, edit, server, target, dataDir, setCwd } = await fixture(t)
  const { revision } = await edit('preview')
  assert.ok(revision)
  assert.equal((await edit('confirm', { revision, workspace: other })).ok, false)
  assert.equal((await edit('confirm', { revision })).ok, true)
  assert.equal(await mappings.read(other, resolve(), '/app'), null)
  server.name = '改名'
  assert.equal((await createProjectMappings(dataDir).read(workspace, resolve(), '/app')).revision, revision)
  target.image = 'node:24'
  assert.deepEqual(await mappings.read(workspace, resolve(), '/app'), { invalid: true })
  target.image = 'node:22'
  server.hostFingerprint = `SHA256:${'B'.repeat(43)}`
  assert.equal((await edit('confirm', { revision })).ok, false)
  assert.deepEqual(await mappings.read(workspace, resolve(), '/app'), { invalid: true })
  // 运行路径变到另一个目录:已确认的清单不适用于新路径,要重新确认
  setCwd('/srv/app')
  assert.deepEqual(await mappings.read(workspace, resolve(), '/srv/app'), { invalid: true })
  assert.equal((await edit('disable')).ok, true)
  assert.equal(await mappings.read(workspace, resolve(), '/app'), null)
})

test('项目清单：禁止挂载到根、日志区或有卷冲突的环境，拒绝含歧义的 Docker 挂载字段', async t => {
  const { edit, target, setCwd } = await fixture(t)
  for (const cwd of ['/', 'relative', '/app,ro', '/app:ro', '/app/../tmp', '/a"b', '/${workspaceFolder}', '/var', '/var/log/dsh-run/app']) {
    setCwd(cwd)
    assert.equal((await edit('preview')).ok, false, cwd)
  }
  setCwd('/app')
  target.volumes = ['/other:/app']
  assert.equal((await edit('preview')).ok, false)
})

test('R-ENV 远端 Docker：预览、确认和启动仅允许挂载内、清单中存在的工作目录', async t => {
  const { mappings, edit, workspace, resolve } = await fixture(t)
  const target = resolve()
  const plan = (cwd, steps = []) => mappings.plan(workspace, target, { config: { options: { cwd: '/app' } }, steps: [{ target, cwd }, ...steps] })
  assert.equal((await plan('/existing')).mapping, null)
  const { revision } = await edit('preview', { stepCwds: ['/app', '/app/src'] })
  assert.ok(revision)
  for (const cwd of ['/existing', '/app2/src', '/app/missing', 'missing']) {
    assert.equal((await edit('preview', { stepCwds: [cwd] })).ok, false, cwd)
    assert.equal((await edit('confirm', { revision, stepCwds: [cwd] })).ok, false, cwd)
  }
  assert.equal((await edit('confirm', { revision })).ok, true)
  for (const cwd of ['/existing', '/app2/src', '/app/missing', 'missing']) assert.equal((await plan(cwd)).ok, false)
  assert.equal((await plan('src', [{ target: { type: 'local', targetId: null } }])).ok, false)
  const valid = await plan('src')
  assert.deepEqual(valid.directories, ['src'])
  assert.deepEqual((await plan('/app')).directories, [])
  assert.deepEqual((await plan('/app/src')).directories, ['src'])
})

test('R-ENV SSH：主目录和步骤目录都要在预览时拒绝绝对路径、越界和缺失目录', async t => {
  const { mappings, edit, workspace, resolve, target, server, setCwd } = await fixture(t)
  // SSH 环境由勾选作为运行目标的连接派生:环境 ID 即 serverId
  server.asEnvironment = true
  target.type = 'ssh'
  target.targetId = serverIdOf(server)
  target.sshHost = server.sshHost
  delete target.image
  setCwd('')
  const { revision } = await edit('preview')
  assert.ok(revision)
  const invalid = ['/', '/src', '/other', '../src', '${workspaceFolder}/../src', '${workspaceFolderBasename}/src', 'src/../../src', 'C:/src', 'missing',
    '../files/src', '../../files/src', '${workspaceFolder}/../../files/src', 'tmp/../${workspaceFolder}/../src']
  for (const cwd of invalid) {
    for (const input of [{ cwd }, { stepCwds: [cwd] }]) {
      assert.equal((await edit('preview', input)).ok, false, JSON.stringify(input))
      assert.equal((await edit('confirm', { revision, ...input })).ok, false, JSON.stringify(input))
    }
  }
  assert.equal((await edit('preview', { cwd: '${workspaceFolder}/src', stepCwds: ['src'] })).ok, true)
  assert.equal((await edit('preview', { cwd: null })).revision, revision)
  assert.equal((await edit('confirm', { revision })).ok, true)
  for (const cwd of invalid) {
    const result = await mappings.plan(workspace, resolve(), { config: {}, steps: [{ target: resolve(), cwd }] })
    assert.equal(result.ok, false, cwd)
    assert.equal(result.reason, 'project-unavailable')
  }
  const plan = { config: {}, steps: [{ target: resolve(), cwd: '${workspaceFolder}/src' }] }
  assert.deepEqual((await mappings.plan(workspace, resolve(), plan)).directories, ['src'])
  assert.deepEqual((await mappings.plan(workspace, resolve(), plan, '/tmp/delivery/files')).directories, ['src'])
})
