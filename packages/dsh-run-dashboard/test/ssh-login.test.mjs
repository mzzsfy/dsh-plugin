import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import ssh2 from 'ssh2'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createService } from '../src/lib/service.mjs'
import { rejectOf } from '../src/client-list/state.js'
import { resolveTarget, buildInvocation, carrierInspectArgv, stopCarrierArgv } from '../src/lib/targets.mjs'
import { sshHostControl, sshHostProbe } from '../src/lib/ssh-host.mjs'
import { resolveSshHostAlias } from '../src/lib/ssh.mjs'
import { deliveryCommand, receiverSource } from '../src/lib/project-delivery.mjs'
import { ed25519HostKey } from './helpers/host-key.mjs'

async function fixture(t, localSpawn) {
  const dataDir = await mkdtemp(join(tmpdir(), 'dashboard-ssh-'))
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 5 }))
  const vault = new Map()
  const credentials = () => ({
    modifyRecord: async (id, change) => vault.set(id, await change(vault.get(id))),
    deleteRecord: id => vault.delete(id), readRecord: id => vault.get(id), describeRecord: id => ({ configured: vault.has(id) }),
  })
  const settingsStore = createSettingsStore({ dataDir, credentials })
  const configs = []
  const spawns = []
  const service = createService({ dataDir, settingsStore, containerLogHostDir: join(dataDir, 'log'),
    loadWorkspace: async () => ({ ok: true, configs, groups: [] }),
    spawnProcess: spec => {
      spawns.push(spec)
      if (localSpawn) return localSpawn(spec)
      throw Error('密码模式不得回落本机')
    } })
  await service.init()
  t.after(() => service.shutdown())
  return { dataDir, vault, credentials, settingsStore, service, configs, spawns }
}

const containerId = 'e'.repeat(64)
const launchTag = line => /'--label' 'dsh\.run-dashboard\.launch=([0-9a-f]+)'/.exec(line)?.[1]

async function endpoint(t, respond) {
  const secret = `  ${randomUUID()}$  `
  const commands = []
  const sessions = new Set()
  let authCount = 0
  let running
  const server = new ssh2.Server({ hostKeys: [ed25519HostKey().private] }, client => {
    sessions.add(client)
    client.on('error', () => {}).on('close', () => sessions.delete(client))
    client.on('authentication', auth => {
      if (auth.method === 'password') authCount++
      if (auth.method === 'password' && auth.username === 'runner' && auth.password === secret) auth.accept()
      else auth.reject(['password'])
    }).on('ready', () => client.on('session', accept => accept().on('exec', (open, reject, info) => {
      const stream = open()
      const line = info.command
      commands.push(line)
      if (respond?.(line, stream, client)) return
      if (line.startsWith('docker version')) stream.write('27.1.0\n')
      else if (line === 'printf dsh-ssh-ready') stream.write('dsh-ssh-ready')
      else if (line.includes('/custom bin/node') && line.includes('--version')) stream.write('v22.14.0\n')
      else if (line.startsWith('docker inspect')) {
        if (commands.some(item => item.includes('lose-connection'))) { client.end(); return }
        if (running) {
          const launch = commands.findLast(item => item.includes('serve-now'))
          stream.write(JSON.stringify([{ Name: `/${launch.match(/dsh-rd-[a-f0-9]+/)[0]}`, Id: containerId,
            Config: { Labels: { 'dsh.run-dashboard.launch': launchTag(launch) } }, State: { Running: true, Status: 'running' } }]))
          stream.exit(0); stream.end(); return
        }
        stream.stderr.write(`Error: No such object: ${line.split(' ').at(-1).replaceAll("'", '')}\n`)
        stream.exit(1); stream.end(); return
      } else if (line.startsWith('docker rm -f')) {
        running?.exit(137); running?.end()
        running = null
      } else if (line.includes('lose-connection')) {
        client.end(); return
      } else if (line.includes('serve-now')) {
        running = stream
        const token = line.match(/DSH_READY_[a-f0-9]{32}/)?.[0]
        if (token) {
          stream.stderr.write('Pulling remote image\n')
          stream.stderr.write(`\x1e${token}\x1f`)
          stream.write(`\x1e${token}\x1f`)
        }
        stream.write('remote-ready\n')
        return
      } else { stream.write('prepare-ok\n') }
      stream.exit(0); stream.end()
    })))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { for (const client of sessions) client.end(); server.close() })
  return { secret, commands, authCount: () => authCount, draft: { name: '远程容器', auth: 'password', transport: 'ssh', sshHost: '127.0.0.1', username: 'runner', port: server.address().port, password: secret } }
}

const waitFor = async check => {
  const deadline = Date.now() + 10_000
  while (!check() && Date.now() < deadline) await delay(15)
  assert.ok(check(), '未能观察到预期 SSH 事件或状态')
}

const python = process.platform === 'win32' ? 'python' : 'python3'
const hasPython = spawnSync(python, ['-I', '-c', 'import sys; assert sys.version_info >= (3,8)']).status === 0

// 回环服务只启动固定的接收器和本测试自己写的脚本，不执行传入的 shell 文本。
async function projectFixture(t, docker = false) {
  const { service, settingsStore, dataDir, configs } = await fixture(t)
  const workspace = join(dataDir, '本地 项目')
  await mkdir(join(workspace, 'src'), { recursive: true })
  const entry = join(workspace, 'src', 'app.js')
  await writeFile(entry, `console.log('version-A')`)
  await writeFile(join(workspace, 'unlisted.js'), 'not-approved')
  const state = { starts: [], dropped: [], puts: [] }
  const remote = id => join(dataDir, `dsh-rd-project-${id}`, 'files')
  const { draft, commands } = await endpoint(t, (line, stream) => {
    const op = line.match(/'\/tmp' '([a-f0-9]{32})' '(put|drop)'$/)
    if (op && line === deliveryCommand(op[2], op[1])) {
      const [, id, action] = op
      const input = []
      stream.on('data', part => input.push(part))
      stream.once('end', () => {
        const result = spawnSync(python, ['-I', '-c', receiverSource, dataDir, id, action], { input: Buffer.concat(input), timeout: 15_000 })
        if (action === 'put') {
          state.puts.push(id)
          state.onPut?.()
          stream.write(state.badAck ? 'ready:wrong' : result.stdout)
        }
        if (action === 'drop' && result.status === 0) state.dropped.push(id)
        stream.exit(result.status ?? 1); stream.end()
      })
      return true
    }
    if (line.includes('hold-first')) { state.preparation = stream; return true }
    if (line === sshHostProbe('/tmp') || state.puts.some(id => line === sshHostProbe(`/tmp/dsh-rd-project-${id}/files/src`))) {
      state.onProbe?.()
      stream.write('ready\n')
    }
    else if (line.includes('dep-command')) {
      state.dependency = line
      stream.exit(state.depExit ?? 0); stream.end(); return true
    }
    else if (line.includes('app.js')) {
      const id = line.match(/\/tmp\/dsh-rd-project-([a-f0-9]{32})\/files/)?.[1]
      if (!id || !state.puts.includes(id)) { stream.exit(1); stream.end(); return true }
      const result = spawnSync(process.execPath, ['app.js'], { cwd: join(remote(id), 'src'), encoding: 'utf8' })
      state.starts.push({ id, line, output: result.stdout?.trim() })
      state.instance = line.match(/'([a-f0-9]{32})'/)?.[1]
      state.active = stream
      stream.write(result.stdout || 'failed')
      return true
    } else if (state.instance && line === sshHostControl(state.instance, 'stop')) {
      state.active.exit(143); state.active.end()
    } else if (state.instance && line === sshHostControl(state.instance, 'inspect')) {
      stream.stderr.write('dsh-rd: absent\n'); stream.exit(3); stream.end(); return true
    } else return false
    stream.exit(0); stream.end(); return true
  })
  draft.hostFingerprint = (await service.testDockerServer(draft, true)).hostFingerprint
  // SSH 连接即运行环境:直接模式勾选作为运行目标,环境 ID 即 serverId;容器模式另建 docker 目标
  const { serverId } = await service.saveDockerServer(draft, docker ? undefined : { asEnvironment: true })
  const targetId = docker ? (await settingsStore.upsertTargets([{ type: 'docker', image: 'node:22', serverId }])).targetIds[0] : serverId
  // 容器目标的运行路径是容器内绝对路径(挂载点);ssh 交付用 ${workspaceFolder} 指交付根
  const config = { configId: 'site', label: '站点', targetId, command: 'node', args: ['app.js'], options: { cwd: docker ? '/app' : '${workspaceFolder}/src' } }
  configs.push(config)
  // 清单确认绑定启动路径:这里与配置里的启动 cwd 一致
  const map = (action, fields = {}) => service.projectMapping({ workspace, targetId, paths: ['src/app.js'], action, cwd: config.options.cwd, ...fields })
  return { service, configs, entry, map, commands, remote, state, request: { workspace, configId: 'site' } }
}

test('本地交付：预览不联网，旧确认不能扩大范围，重启先验收新代，坏回执不停止旧实例', { skip: !hasPython }, async t => {
  const { service, entry, map, commands, remote, state, request } = await projectFixture(t)
  const preview = await map('preview')
  assert.equal(preview.ok, true, preview.detail)
  assert.deepEqual(preview.paths, ['src/app.js'])
  assert.equal(preview.bytes, Buffer.byteLength(`console.log('version-A')`))
  assert.ok(!JSON.stringify(preview).includes('version-A'))
  assert.equal((await map('confirm', { revision: preview.revision, paths: ['unlisted.js'] })).ok, false)
  assert.equal((await map('confirm', { revision: preview.revision })).ok, true)
  assert.equal(commands.length, 0)
  const start = await service.start(request)
  assert.equal(start.ok, true, start.detail)
  await waitFor(() => state.starts.length === 1)
  const a = state.starts[0]
  assert.equal(a.output, 'version-A')
  assert.ok(a.line.includes(`/tmp/dsh-rd-project-${a.id}/files/src`))
  assert.ok(!existsSync(join(remote(a.id), 'unlisted.js')))
  const before = service.recordOf(start.runId).runSeq
  await writeFile(entry, `console.log('version-B')`)
  state.badAck = true
  const failed = await service.restart(start.runId)
  assert.equal(failed.ok, false)
  assert.equal(service.recordOf(start.runId).runSeq, before)
  assert.equal(service.recordOf(start.runId).state, 'running')
  assert.ok(existsSync(remote(a.id)))
  assert.equal(state.starts.length, 1)
  assert.ok(!commands.includes(sshHostControl(state.instance, 'stop')))
  state.badAck = false
  const next = await service.restart(start.runId)
  assert.equal(next.ok, true, JSON.stringify(next))
  assert.equal(next.previousRunId, start.runId)
  assert.notEqual(next.runId, start.runId)
  await waitFor(() => state.starts.length === 2 && state.dropped.includes(a.id))
  assert.equal(service.recordOf(start.runId), null)
  assert.equal(service.recordOf(next.runId).configId, request.configId)
  const b = state.starts[1]
  assert.notEqual(a.id, b.id)
  assert.equal(b.output, 'version-B')
  assert.ok(existsSync(remote(b.id)))
  assert.ok(!existsSync(remote(a.id)))
  assert.ok(!commands.some(line => /version-A|version-B|unlisted|docker |本地 项目/.test(line)))
  assert.equal((await service.stop({ runId: start.runId })).ok, false)
  assert.equal((await service.stop({ runId: next.runId })).ok, true)
  await waitFor(() => state.dropped.length === 3)
  assert.deepEqual(new Set(state.dropped), new Set(state.puts))
  assert.equal((await map('disable')).ok, true)
})

test('本地交付：预检拒绝副本外工作目录，不上传新副本也不停止运行中的实例', { skip: !hasPython }, async t => {
  const { service, configs, map, state, request, commands } = await projectFixture(t)
  const { revision } = await map('preview')
  assert.equal((await map('confirm', { revision })).ok, true)
  const { runId } = await service.start(request)
  await waitFor(() => state.starts.length === 1 && service.recordOf(runId)?.state === 'running')
  const initial = [...commands]
  for (const cwd of ['../../files/src', 'missing', '/tmp', '${workspaceFolder}/../../../files/src']) {
    configs[0].hooks = [{ kind: 'build', command: 'no-start', cwd }]
    const result = await service.restart(runId)
    assert.equal(result.ok, false, cwd)
    assert.equal(result.reason, 'project-unavailable', cwd)
    assert.equal(service.recordOf(runId).state, 'running')
    assert.deepEqual(commands, initial, cwd)
  }
  await service.stop({ runId })
  await waitFor(() => state.dropped.length === 1)
})

for (const depExit of [0, 7]) test(`同服引用独立交付：依赖退出 ${depExit}，只有成功才启动上层，两个副本均回收`, { skip: !hasPython }, async t => {
  const { service, map, configs, state, request, commands } = await projectFixture(t)
  const [main] = configs
  state.depExit = depExit
  configs.push({ ...main, configId: 'dep', label: '依赖', command: 'dep-command', args: [],
    options: { ...main.options, env: { DEP_ROOT: '${workspaceFolder}' } } })
  main.hooks = [{ kind: 'reference', configId: 'dep' }]
  const { revision } = await map('preview')
  assert.equal((await map('confirm', { revision })).ok, true)
  const check = await service.runAction('config.check', { configId: 'site' }, { workspace: request.workspace, workspaceScoped: true })
  assert.deepEqual(check.checks.map(row => row.chain), [['site'], ['site', 'dep']])
  assert.deepEqual(commands, [])
  const result = await service.start(request)
  assert.ok(result.ok, JSON.stringify(result))
  assert.equal(state.puts.length, 2)
  assert.ok(state.dependency.includes(`/tmp/dsh-rd-project-${state.puts[1]}/files/src`), state.dependency)
  assert.ok(!state.dependency.includes(state.puts[0]))
  if (!depExit) {
    await waitFor(() => state.starts.length === 1)
    assert.equal(state.starts[0].id, state.puts[0])
    await service.stop({ runId: result.runId })
  } else {
    assert.equal(service.recordOf(result.runId).state, 'failed-beforeRun')
    assert.equal(state.starts.length, 0)
  }
  await waitFor(() => state.dropped.length === 2)
  assert.deepEqual(new Set(state.dropped), new Set(state.puts))
})

test('手动清单：连接探测回执到达前取消，不再上传任何内容', async t => {
  const { service, map, state, commands, request } = await projectFixture(t)
  const { revision } = await map('preview')
  assert.equal((await map('confirm', { revision })).ok, true)
  const controller = new AbortController()
  state.onProbe = () => controller.abort()
  const result = await service.start({ ...request, signal: controller.signal })
  assert.ok(controller.signal.aborted)
  assert.equal(result.ok, false)
  assert.equal(commands.some(command => command.endsWith("'put'")), false)
  assert.deepEqual(service.list(), [])
})

test('本地交付：验收回执到达时配置已切回本地，不停止旧实例并回收新副本', { skip: !hasPython }, async t => {
  const { service, configs, map, commands, state, request } = await projectFixture(t)
  const { revision } = await map('preview')
  assert.equal((await map('confirm', { revision })).ok, true)
  const { runId } = await service.start(request)
  await waitFor(() => state.starts.length === 1 && service.recordOf(runId)?.state === 'running')
  const original = state.instance
  state.onPut = () => { configs[0].targetId = null }
  const result = await service.restart(runId)
  assert.equal(result.ok, false)
  assert.equal(service.recordOf(runId).state, 'running')
  assert.ok(!commands.includes(sshHostControl(original, 'stop')))
  await waitFor(() => state.dropped.includes(state.puts[1]))
  assert.ok(!state.dropped.includes(state.puts[0]))
  await service.stop({ runId })
  await waitFor(() => state.dropped.length === 2)
})

test('本地交付：排队时关闭上传，出队不能在副本或旧目录运行，且回收待启动副本', { skip: !hasPython }, async t => {
  const { service, configs, map, state, request } = await projectFixture(t)
  const { revision } = await map('preview')
  assert.equal((await map('confirm', { revision })).ok, true)
  configs.push({ ...configs[0], configId: 'first', label: '阻塞准备', hooks: [{ kind: 'script', command: 'hold-first' }], command: 'no-start', args: [] })
  const first = service.start({ ...request, configId: 'first' })
  await waitFor(() => state.preparation)
  const queued = service.start(request)
  await waitFor(() => service.store.all().some(record => record.configId === request.configId && record.queued))
  assert.equal((await map('disable')).ok, true)
  state.preparation.exit(1); state.preparation.end()
  const [, { runId }] = await Promise.all([first, queued])
  await waitFor(() => service.recordOf(runId)?.failureDetail && state.dropped.length === 2)
  assert.match(service.recordOf(runId).failureDetail, /清单已变化/)
  assert.equal(state.starts.length, 0)
  assert.deepEqual(new Set(state.dropped), new Set(state.puts))
})

test('本地交付：远程容器用独占挂载，工作目录与准备步骤共享同一代，不把宿主路径交给容器', { skip: !hasPython }, async t => {
  const { service, configs, map, commands, state, request } = await projectFixture(t, true)
  const { revision } = await map('preview')
  assert.equal((await map('confirm', { revision })).ok, true)
  configs[0].hooks = [{ kind: 'build', command: 'prepare-site', cwd: '/app/src' }]
  const start = await service.start(request)
  assert.equal(start.ok, true, start.detail)
  await waitFor(() => state.starts.length === 1)
  const { id, line, output } = state.starts[0]
  const mount = `'--mount' 'type=bind,src=/tmp/dsh-rd-project-${id}/files,dst=/app'`
  assert.equal(output, 'version-A')
  // 绝对步骤目录仍在同一挂载内。
  const prepare = commands.find(item => item.includes('prepare-site'))
  assert.ok(launchTag(prepare))
  assert.ok(launchTag(line))
  assert.notEqual(launchTag(prepare), launchTag(line))
  for (const command of [line, prepare]) assert.ok(command.includes(mount))
  assert.ok(line.includes("'-w' '/app'"))
  assert.ok(prepare.includes("'-w' '/app/src'"))
  for (const command of [line, prepare]) assert.ok(!command.includes(request.workspace))
  state.active.exit(0); state.active.end()
  await waitFor(() => state.dropped.includes(id))
})

test('SSH 密码：首连只核对指纹，变更先拒绝；错误口令可区分，正确口令保留首尾空格', async t => {
  const { service, vault, dataDir } = await fixture(t)
  const { draft, authCount, commands } = await endpoint(t)
  const verify = await service.testDockerServer(draft)
  assert.equal(verify.reason, 'host-key-untrusted')
  assert.match(verify.hostFingerprint, /^SHA256:[a-z0-9+/]{43}$/i)
  assert.equal((await service.saveDockerServer(draft)).ok, false)
  assert.equal((await service.testDockerServer({ ...draft, hostFingerprint: `SHA256:${'A'.repeat(43)}` })).reason, 'host-key-changed')
  assert.equal(authCount(), 0)
  draft.hostFingerprint = verify.hostFingerprint
  const isolated = createSettingsStore({ dataDir })
  assert.equal((await isolated.saveDockerServer(draft)).reason, 'credentials-unavailable')
  assert.equal((await service.testDockerServer({ ...draft, password: 'wrong' })).reason, 'ssh-auth-failed')
  assert.deepEqual(await service.testDockerServer(draft), { ok: true, version: '27.1.0' })
  assert.equal(commands.length, 1)
  assert.equal(vault.size, 0, '测试不得保存密码')
})

test('SSH 直连无需 Docker，连接可复用于容器；主机工作目录与镜像内目录不混用', async t => {
  const { service, settingsStore } = await fixture(t)
  const { draft, commands } = await endpoint(t)
  draft.hostFingerprint = (await service.testDockerServer(draft, true)).hostFingerprint
  assert.deepEqual(await service.testDockerServer(draft, true), { ok: true })
  assert.deepEqual(commands, ['printf dsh-ssh-ready'])
  // 连接勾选「作为运行目标」后本身即 SSH 运行环境,不再另存 ssh 目标
  const { serverId } = await service.saveDockerServer(draft, { asEnvironment: true })
  const saved = await settingsStore.upsertTargets([{ type: 'docker', serverId, image: 'node:22' }])
  assert.equal(saved.targetIds.length, 1)
  const { targets } = (await settingsStore.read()).settings
  assert.deepEqual(targets.map(t => [t.type, t.serverId]), [['docker-remote', serverId]], '不再产生 ssh 目标')
  assert.equal((await settingsStore.read()).settings.dockerServers[0].asEnvironment, true)
  assert.equal((await service.removeDockerServer(serverId)).reason, 'in-use', '容器目标仍引用时不可删连接')
  await settingsStore.removeTarget(saved.targetIds[0])
  assert.equal((await service.removeDockerServer(serverId)).ok, true)
})

test('R-ENV 远端探测先分页，同一连接的直连与 Docker 环境各自检查，越界空页不联网', async t => {
  const { service, settingsStore } = await fixture(t)
  const { draft, commands } = await endpoint(t)
  draft.hostFingerprint = (await service.testDockerServer(draft, true)).hostFingerprint
  const { serverId } = await service.saveDockerServer(draft, { asEnvironment: true })
  const { targetIds } = await settingsStore.upsertTargets([{ type: 'docker', serverId, image: 'node', name: '应用' }])
  const page = offset => service.runAction('environments', { section: 'remote', offset, limit: 1 }, {})
  const direct = await page(1)
  assert.deepEqual(direct.items, [{ targetId: serverId, targetLabel: draft.name, available: true, reason: null }])
  assert.equal(direct.total, 2)
  assert.equal(direct.nextOffset, null)
  assert.deepEqual(commands, ['printf dsh-ssh-ready'])
  assert.deepEqual((await page(2)).items, [])
  assert.equal(commands.length, 1)
  const docker = await page(0)
  assert.equal(docker.nextOffset, 1)
  assert.deepEqual(docker.items, [{ targetId: targetIds[0], targetLabel: '应用', available: true, reason: null }])
  assert.equal(commands.length, 2)
  assert.match(commands[1], /^docker version/)
})

test('SSH 直连运行：工作区变量按远端目录展开，准备和启动均不使用 Docker 或本机工作区', async t => {
  const { service, settingsStore, dataDir, configs, spawns } = await fixture(t)
  const cwd = '/srv/site'
  const probe = sshHostProbe(`${cwd}/backend`)
  const { draft, commands } = await endpoint(t, (line, stream) => {
    if (line !== probe) return false
    stream.write('ready\n')
    stream.exit(0)
    stream.end()
    return true
  })
  draft.hostFingerprint = (await service.testDockerServer(draft, true)).hostFingerprint
  const { serverId } = await service.saveDockerServer(draft, { asEnvironment: true })
  const targetId = serverId
  await settingsStore.upsertSdks([{ sdkId: 'linux-node', type: 'node', binDir: '/srv/node/bin', targetId }])
  // 运行路径在启动命令上:backend 是相对项目根(启动路径 /srv/site)的子目录
  configs.push({ configId: 'site', label: '站点', sdkId: 'linux-node', sdkProfileId: 'node', command: 'node', targetId,
    sdkValues: { entry: '${workspaceFolder}/main.js' }, hooks: [{ kind: 'script', command: 'echo ${workspaceFolder}/prepare' }], options: { cwd: `${cwd}/backend` } })
  const started = await service.start({ workspace: dataDir, configId: 'site' })
  assert.equal(started.ok, true, JSON.stringify(started))
  await waitFor(() => commands.length >= 3)
  assert.equal(commands[0], probe)
  assert.equal(commands.some(line => line.includes('docker ') || line.includes(dataDir)), false)
  assert.equal(spawns.length, 0)
  assert.match(commands[1], /\/srv\/site\/backend\/prepare/)
  assert.match(commands[2], /\/srv\/site\/backend/)
  assert.match(commands[2], /\/srv\/node\/bin\/node/)
  assert.match(commands[2], /\/srv\/site\/backend\/main.js/)
})

test('同步模板：磁盘上的引用已改绑到 SSH 时，探测或执行前拒绝', async t => {
  const { service, dataDir, configs, spawns } = await fixture(t)
  const { draft, commands } = await endpoint(t)
  draft.hostFingerprint = (await service.testDockerServer(draft, true)).hostFingerprint
  const { serverId } = await service.saveDockerServer(draft, { asEnvironment: true })
  configs.push({ configId: 'sync', command: 'rsync', sdkProfileId: 'rsync', targetId: serverId,
    sdkValues: { source: './', destination: 'box:/srv/api/' } },
  { configId: 'serve', command: './app', targetId: serverId, hooks: [{ kind: 'reference', configId: 'sync' }] })
  for (const configId of ['sync', 'serve']) {
    const result = await service.start({ workspace: dataDir, configId })
    assert.equal(result.ok, false)
    assert.match(result.reason, /请选择本机/)
  }
  assert.deepEqual(commands, [])
  assert.deepEqual(spawns, [])
})

for (const code of [0, 23]) test(`SSH 主机：前置引用在本机同步，退出码 ${code} 决定是否远端编译和运行`, async t => {
  const order = []
  const { service, dataDir, configs, spawns } = await fixture(t, () => {
    order.push('sync')
    return { done: Promise.resolve({ exitCode: code }), waitForExit: async () => true }
  })
  const cwd = '/srv/api'
  const { draft } = await endpoint(t, (line, stream) => {
    if (line === sshHostProbe(cwd)) stream.write('ready\n')
    else if (line.includes('go build')) order.push('build')
    else if (line.includes('./my-server')) order.push('run')
    else return false
    stream.exit(0); stream.end(); return true
  })
  draft.hostFingerprint = (await service.testDockerServer(draft, true)).hostFingerprint
  const { serverId } = await service.saveDockerServer(draft, { asEnvironment: true })
  configs.push({ configId: 'sync', label: '同步', command: 'rsync', sdkProfileId: 'rsync',
    sdkValues: { source: './api src/', destination: 'build-box:/srv/api/' } },
  { configId: 'serve', label: '远程运行', targetId: serverId, options: { cwd }, command: './my-server',
    hooks: [{ kind: 'reference', configId: 'sync' }, { kind: 'script', command: 'go build -o my-server .' }] })
  const result = await service.start({ workspace: dataDir, configId: 'serve' })
  assert.equal(result.ok, true, JSON.stringify(result))
  await waitFor(() => ['exited', 'failed-beforeRun'].includes(service.recordOf(result.runId)?.state))
  assert.deepEqual(order, code ? ['sync'] : ['sync', 'build', 'run'])
  assert.equal(service.recordOf(result.runId).state, code ? 'failed-beforeRun' : 'exited')
  assert.equal(spawns.length, 1)
  assert.equal(spawns[0].cwd, dataDir)
  assert.equal(spawns[0].argv[0], 'rsync')
  assert.deepEqual(spawns[0].argv.slice(-3), ['--', './api src/', 'build-box:/srv/api/'])
})

test('SSH 主机：重启前检查主命令和构建各自的实际目录，构建子目录缺失时不停止旧实例', async t => {
  const { service, settingsStore, dataDir, configs } = await fixture(t)
  const cwd = '/srv/site'
  let serving
  const { draft, commands } = await endpoint(t, (line, stream) => {
    if (line.includes('serve-current')) { serving = stream; return true }
    if (line === sshHostProbe(`${cwd}/api/missing`)) { stream.exit(1); stream.end(); return true }
    if (line !== sshHostProbe(`${cwd}/api`)) return false
    stream.write('ready\n'); stream.exit(0); stream.end(); return true
  })
  draft.hostFingerprint = (await service.testDockerServer(draft, true)).hostFingerprint
  const { serverId } = await service.saveDockerServer(draft, { asEnvironment: true })
  const targetId = serverId
  configs.push({ configId: 'site', label: '站点', targetId, command: 'serve-current', options: { cwd: `${cwd}/api` } })
  const { runId } = await service.start({ workspace: dataDir, configId: 'site' })
  await waitFor(() => serving && service.recordOf(runId)?.state === 'running')
  const current = service.recordOf(runId).runSeq
  configs[0].hooks = [{ kind: 'build', command: 'make', cwd: 'missing' }]
  const restart = await service.restart(runId)
  assert.equal(restart.ok, false)
  assert.equal(restart.detail, 'ssh-execution-unavailable')
  assert.equal(service.recordOf(runId).state, 'running')
  assert.equal(service.recordOf(runId).runSeq, current)
  assert.deepEqual(commands.slice(2), [sshHostProbe(`${cwd}/api`), sshHostProbe(`${cwd}/api/missing`)])
  serving.exit(0); serving.end()
})

for (const accepted of [true, false]) {
test(`RUN-02 SSH 主机：原连接停止${accepted ? '成功' : '收到 absent'}，检查消失不能替代发信回执`, async t => {
  const { service, settingsStore, dataDir, configs, spawns } = await fixture(t)
  const cwd = '/srv/site'
  let active, id
  const { draft, commands } = await endpoint(t, (line, stream) => {
    if (line === sshHostProbe(cwd)) stream.write('ready\n')
    else if (line.includes('serve-direct')) {
      id = line.match(/'([a-f0-9]{32})'/)[1]
      active = stream
      stream.write('site ready\n')
      return true
    } else if (id && line === sshHostControl(id, 'stop')) {
      active.exit(143); active.end()
      if (!accepted) { stream.stderr.write('dsh-rd: absent\n'); stream.exit(3); stream.end(); return true }
    } else if (id && line === sshHostControl(id, 'inspect')) {
      stream.stderr.write('dsh-rd: absent\n'); stream.exit(3); stream.end(); return true
    } else return false
    stream.exit(0); stream.end(); return true
  })
  draft.hostFingerprint = (await service.testDockerServer(draft, true)).hostFingerprint
  const { serverId } = await service.saveDockerServer(draft, { asEnvironment: true })
  const targetId = serverId
  await settingsStore.upsertSdks([{ sdkId: 'node-direct', type: 'node', targetId, binDir: '/custom bin' }])
  assert.deepEqual(await service.testSdk({ sdkId: 'node-direct' }), { ok: true, version: 'v22.14.0' })
  assert.equal(service.store.all().length, 0)
  configs.push({ configId: 'direct', label: '站点', targetId, command: 'serve-direct', options: { cwd } })
  const { runId } = await service.start({ workspace: dataDir, configId: 'direct' })
  await waitFor(() => active && service.recordOf(runId)?.state === 'running')
  configs[0].targetId = null
  assert.equal((await service.stop({ runId })).ok, true)
  await waitFor(() => ['failed-exit', 'stopped'].includes(service.recordOf(runId)?.state))
  const row = service.recordOf(runId)
  assert.deepEqual([row.state, row.exitCode, row.failureMark], accepted ? ['stopped', 143, null] : ['failed-exit', 143, 'failed-exit'])
  assert.ok(commands.includes(sshHostControl(id, 'stop')))
  assert.ok(commands.includes(sshHostControl(id, 'inspect')))
  assert.equal(commands.some(line => line.includes('docker ')), false)
  assert.equal(spawns.length, 0)
})
}

for (const accepted of ['stop', 'kill', 'neither']) {
  test(`RUN-03 SSH 升级：先收强停回执，${accepted} 受理时只按本轮有效回执判定`, async t => {
    const { service, settingsStore, dataDir, configs } = await fixture(t)
    const cwd = '/srv/app'
    let active, id, first
    function reply(stream, ok) {
      if (!ok) stream.stderr.write('dsh-rd: absent\n')
      stream.exit(ok ? 0 : 3)
      stream.end()
    }
    const { draft } = await endpoint(t, (line, stream) => {
      if (line === sshHostProbe(cwd)) { stream.write('ready\n'); reply(stream, true) }
      else if (line.includes('serve-upgrade')) {
        id = line.match(/'([a-f0-9]{32})'/)[1]
        active = stream
      } else if (id && line === sshHostControl(id, 'stop')) first = stream
      else if (id && line === sshHostControl(id, 'kill')) reply(stream, accepted === 'kill')
      else if (id && line === sshHostControl(id, 'inspect')) reply(stream, false)
      else return false
      return true
    })
    draft.hostFingerprint = (await service.testDockerServer(draft, true)).hostFingerprint
    const { serverId } = await service.saveDockerServer(draft, { asEnvironment: true })
    configs.push({ configId: 'upgrade', label: '运行', targetId: serverId, command: 'serve-upgrade', options: { cwd } })
    const request = { configId: 'upgrade', workspace: dataDir }
    const { runId } = await service.start(request)
    await waitFor(() => active && service.recordOf(runId).state === 'running')
    let currentId = runId
    const handle = service.processes.handleOf(runId)
    const graceful = service.stop({ runId })
    await waitFor(() => first)
    const forced = service.stop({ runId, force: true })
    try {
      await waitFor(() => handle.exitWaiters.size > 0)
      const probe = t.mock.method(service.processes, 'carrierState')
      const close = t.mock.method(handle.writer, 'close')
      active.exit(143); active.end()
      await waitFor(() => close.mock.callCount() > 0)
      await close.mock.calls[0].result
      await new Promise(resolve => setImmediate(resolve))
      if (accepted === 'kill') {
        await waitFor(() => service.recordOf(runId).state === 'stopped')
        assert.equal(service.recordOf(runId).exitCode, 143)
        active = null
        const next = await service.start(request)
        assert.equal(next.ok, true, JSON.stringify(next))
        assert.notEqual(next.runId, runId)
        currentId = next.runId
        await waitFor(() => active && service.recordOf(currentId).state === 'running')
        assert.equal(service.recordOf(runId), null)
      } else {
        assert.equal(service.recordOf(runId).state, 'stopping')
        assert.equal(probe.mock.callCount(), 0, '强停未受理时不能越过仍在途的优雅回执')
      }
    } finally {
      reply(first, accepted === 'stop')
      await Promise.all([graceful, forced])
    }
    if (accepted === 'kill') {
      active.exit(23); active.end()
      await waitFor(() => service.recordOf(currentId).state === 'failed-exit')
    }
    const row = service.recordOf(currentId)
    assert.deepEqual([row.state, row.exitCode, row.failureMark], accepted === 'stop'
      ? ['stopped', 143, null] : ['failed-exit', accepted === 'kill' ? 23 : 143, 'failed-exit'])
  })
}

test('SSH 主机：断线后任务仍存活不能降成可重开的清理态；重试只强停原实例', async t => {
  const { service, settingsStore, dataDir, configs } = await fixture(t)
  const cwd = '/srv/app'
  let id, stopped = false
  const { draft, commands } = await endpoint(t, (line, stream, client) => {
    if (line === sshHostProbe(cwd)) stream.write('ready\n')
    else if (line.includes('drop-direct')) {
      id = line.match(/'([a-f0-9]{32})'/)[1]
      client.end(); return true
    } else if (id && line === sshHostControl(id, 'kill')) stopped = true
    else if (id && line === sshHostControl(id, 'inspect')) {
      if (stopped) { stream.stderr.write('dsh-rd: absent\n'); stream.exit(3); stream.end(); return true }
    } else return false
    stream.exit(0); stream.end(); return true
  })
  draft.hostFingerprint = (await service.testDockerServer(draft, true)).hostFingerprint
  const { serverId } = await service.saveDockerServer(draft, { asEnvironment: true })
  const targetId = serverId
  configs.push({ configId: 'site', label: '运行', targetId, command: 'drop-direct', options: { cwd } })
  const request = { configId: 'site', workspace: dataDir }
  const { runId } = await service.start(request)
  await waitFor(() => service.recordOf(runId)?.state === 'stop-unconfirmed-live')
  assert.equal((await service.start(request)).ok, false)
  assert.equal(service.recordOf(runId).state, 'stop-unconfirmed-live')
  configs[0].targetId = null
  assert.equal((await service.stop({ runId, force: true })).outcome, 'stopUnconfirmedLive')
  await waitFor(() => stopped && service.recordOf(runId)?.state === 'stopped')
  assert.equal(service.recordOf(runId).exitCode, -1)
  assert.equal(commands.filter(line => line.includes('drop-direct')).length, 1)
  assert.equal(commands.filter(line => line === sshHostControl(id, 'kill')).length, 1)
})

test('SSH 主机：排队期间被改为本机，出队拒绝而不执行，也不清空日志', async t => {
  const { service, settingsStore, dataDir, configs, spawns } = await fixture(t)
  const cwd = '/srv/site'
  let preparation
  const { draft, commands } = await endpoint(t, (line, stream) => {
    if (line.includes('hold-first')) { preparation = stream; return true }
    if (line !== sshHostProbe(cwd)) return false
    stream.write('ready\n'); stream.exit(0); stream.end(); return true
  })
  draft.hostFingerprint = (await service.testDockerServer(draft, true)).hostFingerprint
  const { serverId } = await service.saveDockerServer(draft, { asEnvironment: true })
  const targetId = serverId
  configs.push({ configId: 'first', label: '准备', targetId, command: 'first-main', hooks: [{ kind: 'script', command: 'hold-first' }], options: { cwd } },
    { configId: 'queued', label: '等待', targetId, command: 'never-start', options: { cwd } })
  const first = service.start({ configId: 'first', workspace: dataDir })
  await waitFor(() => preparation)
  const pending = service.start({ configId: 'queued', workspace: dataDir })
  await waitFor(() => service.store.all().some(record => record.configId === 'queued' && record.queued))
  configs[1].targetId = null
  preparation.exit(0); preparation.end()
  const [, { runId }] = await Promise.all([first, pending])
  await waitFor(() => service.recordOf(runId)?.failureDetail)
  const record = service.recordOf(runId)
  assert.equal(record.state, 'failed-beforeRun')
  assert.equal(record.cleared, false)
  assert.match(record.failureDetail, /运行环境已变化/)
  assert.ok(!commands.some(line => line.includes('never-start')))
  assert.equal(spawns.length, 0)
})

test('SSH 密码：保存、重开、SDK 绑定、准备、运行、停止和检查都使用同一服务器，磁盘与响应无口令', async t => {
  const { service, dataDir, credentials, vault, configs, spawns, settingsStore } = await fixture(t)
  const { draft, secret, commands } = await endpoint(t)
  draft.hostFingerprint = (await service.testDockerServer(draft)).hostFingerprint
  const saved = await service.saveDockerServer(draft)
  assert.ok(saved.ok)
  const stored = saved.servers.find(item => item.serverId === saved.serverId)
  assert.equal(stored.passwordConfigured, true)
  assert.equal(vault.size, 1)
  assert.match([...vault.keys()][0], /^dsh-run-dashboard\/ssh-[a-f0-9]{64}$/)
  const reopened = createSettingsStore({ dataDir, credentials })
  assert.deepEqual(await reopened.listDockerServers(), { ok: true, servers: saved.servers })
  assert.equal((await service.saveDockerServer({ ...stored, name: '改名' })).serverId, saved.serverId)
  assert.equal((await service.testDockerServer(stored)).ok, true)
  assert.equal((await service.testDockerServer({ ...stored, username: 'other' })).ok, false)
  const target = await reopened.upsertTargets([{ type: 'docker', serverId: saved.serverId, image: 'example', cwd: '/work' }])
  const targetId = target.targetIds[0]
  assert.ok(targetId)
  assert.equal((await service.removeDockerServer(saved.serverId)).reason, 'in-use')
  assert.ok((await reopened.upsertSdks([{ sdkId: 'remote-node', type: 'node', binDir: '/custom bin', targetId }])).ok)
  assert.deepEqual(await service.testSdk({ sdkId: 'remote-node' }), { ok: true, version: 'v22.14.0' })
  assert.ok(commands.some(line => line.includes('/custom bin/node') && line.includes('--version')))
  assert.equal(service.store.all().length, 0)
  assert.equal((await reopened.upsertSdks([{ sdkId: 'remote', type: 'generic', binDir: '/opt/sdk/bin', targetId }])).ok, true)
  configs.push({ configId: 'one', label: '测试', command: 'serve-now', sdkId: 'remote', hooks: [{ kind: 'script', command: 'prepare-first' }], options: { env: { DEMO: 'two words' } } })
  const output = []
  service.events.on('output', (id, chunk) => output.push(chunk.buffer))
  const started = await service.start({ configId: 'one', workspace: dataDir })
  assert.equal(started.ok, true, JSON.stringify(started))
  await waitFor(() => service.runsState().runs[0]?.runSeq === 2 && service.runsState().runs[0].state === 'running')
  assert.ok(commands.some(line => line.includes('prepare-first')))
  assert.ok(commands.some(line => line.includes('/opt/sdk/bin') && line.includes('serve-now')))
  assert.ok(commands.some(line => line.includes("'DEMO=two words'")))
  const [id, record] = [...vault.entries()][0]
  vault.delete(id)
  const rejected = await service.restart(started.runId)
  assert.equal(rejected.detail, 'credentials-unavailable')
  assert.match(rejectOf({ configId: 'one', result: rejected }).text, /凭据/)
  assert.equal(service.recordOf(started.runId).state, 'running', '凭据不可用时不能先停旧实例')
  vault.set(id, record)
  const edited = await settingsStore.editTarget(target.targets[0], { type: 'docker', serverId: 'local', image: 'example' })
  assert.equal(edited.ok, true)
  assert.equal((await service.removeDockerServer(saved.serverId)).reason, 'in-use', '切换引擎后未停止的旧实例仍需要连接')
  assert.equal(vault.size, 1)
  assert.equal((await service.stop({ runId: started.runId })).ok, true)
  await waitFor(() => service.recordOf(started.runId)?.state === 'stopped')
  assert.equal(service.recordOf(started.runId).failureMark, null)
  assert.ok(commands.includes(`docker rm -f '${containerId}'`))
  assert.equal(service.recordOf(started.runId).exitCode, 137)
  assert.ok(commands.some(line => line.startsWith('docker inspect')))
  assert.equal(spawns.length, 0)
  const log = await readFile(service.logPathOf(service.recordOf(started.runId)), 'utf8')
  const transcript = Buffer.concat(output).toString()
  assert.match(transcript, /^执行前置步骤 1\/1：脚本 测试\n准备 远程 Docker 中：example\nprepare-ok\n准备 远程 Docker 中：example\nPulling remote image\nremote-ready\n$/)
  assert.equal(log, 'remote-ready\n')
  for (const value of [saved, target, await settingsStore.read(), commands, started, service.recordOf(started.runId), log, await readFile(join(dataDir, 'settings.json'), 'utf8')]) {
    assert.equal(JSON.stringify(value).includes(secret.trim()), false)
  }
  await reopened.removeTarget(targetId)
  assert.equal((await service.removeDockerServer(saved.serverId)).ok, true)
  assert.equal(vault.size, 0)
})

test('SSH 密码：在目标服务器拉取缺失镜像，停止下载不发容器命令', async t => {
  const { service, settingsStore, configs, dataDir, spawns } = await fixture(t)
  const { draft, commands } = await endpoint(t, (line, stream) => {
    if (line === "'docker' 'image' 'inspect' 'example'") {
      stream.stderr.write('Error: No such image: example\n')
      stream.exit(1); stream.end(); return true
    }
    if (line === "'docker' 'image' 'pull' 'example'") {
      stream.write('remote download in progress\n'); return true
    }
    return false
  })
  draft.hostFingerprint = (await service.testDockerServer(draft)).hostFingerprint
  const { serverId } = await service.saveDockerServer(draft)
  const { targetIds } = await settingsStore.upsertTargets([{ type: 'docker', serverId, image: 'example', cwd: '/work' }])
  configs.push({ configId: 'one', label: '远程拉取', targetId: targetIds[0], command: 'must-not-start' })
  const output = []
  service.events.on('output', (_, chunk) => output.push(chunk.text))
  const { runId } = await service.start({ configId: 'one', workspace: dataDir, waitForLaunch: false })
  await waitFor(() => output.join('').includes('remote download in progress'))
  assert.equal(service.runsState().runs[0].state, 'starting')
  assert.equal((await service.stop({ runId })).outcome, 'cancelled')
  assert.equal(commands.some(line => line.includes('must-not-start') || line.includes('docker rm')), false)
  assert.equal(spawns.length, 0)
})

test('SSH 准备阶段取消：销毁正在构建的远程容器，确认消失，不再启动主命令', async t => {
  const { service, settingsStore, configs, dataDir } = await fixture(t)
  const { draft, commands } = await endpoint(t)
  draft.hostFingerprint = (await service.testDockerServer(draft)).hostFingerprint
  const { serverId } = await service.saveDockerServer(draft)
  const { targetIds } = await settingsStore.upsertTargets([{ type: 'docker', serverId, image: 'example', cwd: '/work' }])
  configs.push({ configId: 'one', label: '准备中', targetId: targetIds[0], command: 'must-not-start', hooks: [{ kind: 'script', command: 'serve-now' }] })
  const pending = service.start({ configId: 'one', workspace: dataDir })
  await waitFor(() => commands.some(line => line.includes('serve-now')))
  const [{ runId, state }] = service.store.all()
  assert.equal(state, 'building')
  assert.equal((await service.stop({ runId })).ok, true)
  await pending
  const container = commands.find(line => line.includes('serve-now')).match(/dsh-rd-[a-f0-9]+/)[0]
  assert.deepEqual(commands.filter(line => line.startsWith('docker rm -f')), [`docker rm -f '${containerId}'`])
  assert.ok(commands.some(line => line.startsWith('docker inspect') && line.includes(container)))
  assert.equal(commands.some(line => line.includes('must-not-start')), false)
  assert.equal(service.recordOf(runId), null)
})

test('RUN-02 中断 SDK 探测时目标失联，不能按名删除容器', async t => {
  const { service, settingsStore } = await fixture(t)
  const { draft, commands } = await endpoint(t, (line, stream, client) => {
    if (line.startsWith('docker inspect')) { client.end(); return true }
    return line.includes('--version')
  })
  draft.hostFingerprint = (await service.testDockerServer(draft)).hostFingerprint
  const { serverId } = await service.saveDockerServer(draft)
  const { targetIds } = await settingsStore.upsertTargets([{ type: 'docker', serverId, image: 'example' }])
  const sdkId = 'probe-node'
  assert.ok((await settingsStore.upsertSdks([{ sdkId, type: 'node', binDir: '/tools', targetId: targetIds[0] }])).ok)
  const probing = service.testSdk({ sdkId })
  await waitFor(() => commands.some(line => line.includes('--version')))
  await service.shutdown()
  assert.equal((await probing).reason, 'probe-timeout')
  assert.deepEqual(commands.filter(line => line.startsWith('docker rm')), [])
  assert.ok(commands.some(line => line.startsWith('docker inspect')))
})

test('SSH 断线：重连也不能确认容器消失时保持未确认，不按正常退出处理', async t => {
  const { service, settingsStore, configs, dataDir } = await fixture(t)
  const { draft, commands } = await endpoint(t)
  draft.hostFingerprint = (await service.testDockerServer(draft)).hostFingerprint
  const { serverId } = await service.saveDockerServer(draft)
  const { targetIds } = await settingsStore.upsertTargets([{ type: 'docker', serverId, image: 'example', cwd: '/work' }])
  configs.push({ configId: 'one', label: '断线', targetId: targetIds[0], command: 'lose-connection' })
  const { runId } = await service.start({ configId: 'one', workspace: dataDir })
  await waitFor(() => commands.some(line => line.includes('lose-connection')))
  await waitFor(() => service.recordOf(runId)?.state === 'stop-unconfirmed-live')
  assert.ok(commands.some(line => line.startsWith('docker inspect')))
})

test('SSH 指定密钥和用户证书：路径带空格，按用户名、端口和模式区分连接，运行、停止和检查同参', async t => {
  const { dataDir, settingsStore, service } = await fixture(t)
  const key = join(dataDir, 'example key')
  const cert = join(dataDir, 'example key-cert.pub')
  const draft = { name: '密钥', auth: 'key', transport: 'ssh', username: 'runner', sshHost: 'example.invalid', port: 2202, identityFile: key, certificateFile: cert }
  assert.equal((await service.testDockerServer(draft)).reason, 'identity-file-unreadable')
  await writeFile(key, 'test-only')
  assert.equal((await service.testDockerServer(draft)).reason, 'certificate-file-unreadable')
  await writeFile(cert, 'test-only')
  const ids = []
  for (const data of [draft, { ...draft, username: 'build' }, { ...draft, port: 2222 }, { ...draft, auth: 'agent', identityFile: undefined, certificateFile: undefined }]) {
    const saved = await settingsStore.saveDockerServer(data)
    assert.equal(saved.ok, true)
    const result = await settingsStore.upsertTargets([{ type: 'docker', image: 'app', cwd: '/app', serverId: saved.serverId }])
    ids.push(result.targetIds[0])
  }
  assert.equal(new Set(ids).size, 4)
  const { settings } = await settingsStore.read()
  const { target } = resolveTarget(settings, ids[0])
  assert.equal(resolveTarget({ ...settings, dockerServers: [] }, ids[0]).ok, false)
  const opts = { target, instance: 'abc', containerId }
  const invoke = buildInvocation({ ...opts, composed: 'echo hi', hostEnv: {}, platform: 'posix' })
  for (const argv of [invoke.argv, carrierInspectArgv(opts), stopCarrierArgv(opts)]) {
    assert.equal(argv[0], 'ssh')
    assert.equal(argv[argv.indexOf('-p') + 1], '2202')
    assert.equal(argv[argv.indexOf('-l') + 1], 'runner')
    assert.equal(argv[argv.indexOf('-i') + 1], key.replaceAll('\\', '/'))
    assert.ok(argv.includes(`CertificateFile="${cert.replaceAll('\\', '/')}"`))
    assert.ok(argv.includes('StrictHostKeyChecking=yes'))
    assert.ok(argv.includes('IdentitiesOnly=yes'))
  }
  for (const invalid of [{ port: 0 }, { port: 65536 }, { username: '-o' }, { sshHost: '-o' }, { identityFile: 'relative' }, { certificateFile: 'bad\npath' }]) {
    assert.equal((await settingsStore.saveDockerServer({ ...draft, ...invalid })).ok, false)
  }
})

test('密码直连按 OpenSSH config 把别名解析成真实主机名,通配与未命中保持字面', () => {
  const config = [
    '# 注释行跳过',
    'Host app3',
    '  HostName app3.internal',
    'Host dev11 dev14',
    '  HostName 10.123.90.14',
    'Host *',
    '  HostName wildcard.invalid',
  ].join('\n')
  assert.equal(resolveSshHostAlias('dev14', config), '10.123.90.14')
  assert.equal(resolveSshHostAlias('DEV14', config), '10.123.90.14')
  assert.equal(resolveSshHostAlias('dev14.lan', config), 'dev14.lan')
  assert.equal(resolveSshHostAlias('no-such', config), 'no-such')
  assert.equal(resolveSshHostAlias('10.123.90.14', config), '10.123.90.14')
})
