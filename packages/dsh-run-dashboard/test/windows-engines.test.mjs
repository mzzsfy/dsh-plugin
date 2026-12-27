import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRouter } from '../src/routes.mjs'
import { createService } from '../src/lib/service.mjs'
import { buildInvocation, carrierInspectArgv, imageInvocation, stopCarrierArgv, resolveConfigTarget } from '../src/lib/targets.mjs'

const pipe = 'npipe:////./pipe/docker_engine'
const socket = 'unix:///var/run/docker.sock'
const workspace = 'D:\\Projects\\示例 & test'
const logs = 'E:\\App Data\\logs'
const hostEnv = { Path: 'host-bin', DOCKER_CONTEXT: 'remote', docker_host: 'tcp://wrong', WSLENV: 'DOCKER_CONTEXT/u' }
const config = { composed: 'echo ok', hostEnv, platform: 'windows', hostWorkspace: workspace, containerLogHostDir: logs, targetCwd: '/work/sub', mountRoot: '/work', instance: 'case' }

for (const [type, prefix] of [
  ['docker-local', ['docker', '--host', pipe]],
  ['wslc', ['wslc']],
  ['docker-wsl', ['wsl.exe', '-d', 'Ubuntu Dev', '--exec', 'docker', '--host', socket]],
]) {
  test(`${type} 的镜像、主命令、复核和停止不受远程上下文影响`, () => {
    const target = { type, distro: 'Ubuntu Dev', image: 'alpine' }
    const binding = { target, instance: config.instance, containerId: 'a'.repeat(64), hostPlatform: 'win32' }
    const main = buildInvocation({ ...config, target, envOverrides: { DOCKER_HOST: 'task-value', FOO: 'foo', PATH: '/app/bin' } })
    // 宿主先继承父环境再覆盖；仅从请求中省略键不会删除继承值。
    const inherited = env => Object.fromEntries(Object.entries({ ...hostEnv, ...env }).filter(([, value]) => value !== undefined))
    assert.equal(inherited(main.env).docker_host, undefined)
    assert.equal(inherited(main.env).DOCKER_CONTEXT, undefined)
    for (const op of ['inspect', 'pull']) {
      const image = imageInvocation(target, main, op)
      assert.deepEqual(image.argv, [...prefix, 'image', op, 'alpine'])
      assert.equal(image.env.DOCKER_CONTEXT, undefined)
      assert.equal(image.env.DOCKER_HOST, undefined)
      assert.deepEqual(inherited(image.env), { Path: 'host-bin' })
    }
    assert.deepEqual(carrierInspectArgv(binding), [...prefix, 'inspect', 'dsh-rd-case'])
    assert.deepEqual(stopCarrierArgv(binding), [...prefix, 'rm', '-f', binding.containerId])
    assert.equal(main.env.DOCKER_CONTEXT, undefined)
    assert.equal(main.env.DOCKER_HOST, undefined)
    assert.equal(main.env.Path, 'host-bin')
    assert.equal(main.argv.join(' ').includes('task-value'), false)
    assert.ok(main.argv.at(-1).endsWith(config.composed))
    assert.equal(main.env.FOO, undefined)
    const alias = Object.keys(main.env).find(key => main.env[key] === 'task-value')
    assert.ok(alias && main.argv.includes(alias))
    assert.ok(main.argv.at(-1).includes(`DOCKER_HOST="$${alias}"`))
    assert.ok(main.argv.includes('/work/sub'))
    if (type !== 'docker-wsl') {
      assert.deepEqual(main.argv.slice(0, prefix.length + 1), [...prefix, 'run'])
      assert.ok(main.argv.includes(`${workspace}:/work`))
      assert.ok(main.argv.includes(`${logs}:/var/log/dsh-run`))
    } else {
      assert.deepEqual(main.argv.slice(0, 6), ['wsl.exe', '-d', 'Ubuntu Dev', '--exec', 'sh', '-c'])
      assert.ok(!main.argv[6].includes(workspace))
      assert.deepEqual(main.argv.slice(8, 12), [workspace, '/work', logs, '/var/log/dsh-run'])
      assert.ok(main.env.WSLENV.split(':').includes(`${alias}/u`))
      assert.ok(!main.env.WSLENV.includes('DOCKER_CONTEXT'))
    }
  })
}

test('发行版自定挂载根：转换路径失败不运行，特殊字符和任务变量不被二次解释', t => {
  const source = `${workspace} ' ; $HOME`
  const target = { type: 'docker-wsl', distro: 'Dev', image: 'alpine' }
  const envOverrides = { FOO: `s'e;c$re&t!`, DSH_RD_ENV_0: 'test' }
  const { argv, env } = buildInvocation({ ...config, target, hostWorkspace: source, envOverrides, composed: `printf '%s' "$FOO"` })
  const options = { encoding: 'utf8', env: { ...env, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEST_LOGS: logs } }
  // 替身只回传 argv，不查找宿主上的 docker 或 wsl.exe。
  const fake = `wslpath() {
    [ "$1" = '-a' ] && [ "$2" = '-u' ] || return 5
    if [ "$3" = "$TEST_WORK" ]; then printf '%s' '/usr/bin'; elif [ "$3" = "$TEST_LOGS" ]; then printf '%s' '/tmp'; else return 6; fi
  }
  `
  assert.match(argv[6], /exec docker --host/)
  const script = fake + argv[6].replace('exec docker --host', `printf '%s|' docker --host`)
  const run = root => spawnSync('sh', ['-c', script, ...argv.slice(7)], { ...options, env: { ...options.env, TEST_WORK: root } })
  const result = run(source)
  if (process.platform === 'win32' && result.error?.code === 'ENOENT') return t.skip('未安装 Git Bash')
  assert.equal(result.status, 0, result.stderr)
  const args = result.stdout.split('|').slice(0, -1)
  assert.deepEqual(args.slice(0, 8), ['docker', '--host', socket, 'run', '-v', '/tmp:/var/log/dsh-run', '-v', '/usr/bin:/work'])
  assert.deepEqual(args.slice(8), argv.slice(12))
  assert.notEqual(run('fail').status, 0)
  const inner = spawnSync('sh', ['-c', args.at(-1)], options)
  assert.equal(inner.status, 0, inner.stderr)
  assert.equal(inner.stdout, envOverrides.FOO)
})

test('发行版 Docker 不允许在非 Windows 宿主运行或传入选项代替发行版', () => {
  const target = { targetId: 'wsl-engine', type: 'docker-wsl', image: 'alpine', distro: 'Ubuntu' }
  const config = { targetId: target.targetId }
  assert.equal(resolveConfigTarget({ targets: [target] }, config, 'linux').reason, 'platform-unsupported')
  assert.equal(resolveConfigTarget({ targets: [target] }, config, 'win32').ok, true)
  assert.equal(resolveConfigTarget({ targets: [{ ...target, distro: '--help' }] }, config, 'win32').ok, false)
})

function requestOf(service) {
  const router = createRouter({ getService: () => service, resolver: { resolve: async () => ({ ok: true, workspace }) } })
  return async (url, body, method = body ? 'POST' : 'GET') => {
    const req = Object.assign(body ? [Buffer.from(JSON.stringify(body))] : [], { url, method })
    let reply
    await router.handle(req, { writeHead() {}, end(text) { reply = JSON.parse(text) } })
    return reply
  }
}

test('设置路由仅转交指定引擎或发行版目录，配置编辑器告知宿主平台', async () => {
  const request = requestOf({ runAction: async (action, args) => ({ action, args }), openConfigEditor: async () => ({ ok: true, targets: [] }) })
  assert.deepEqual((await request('/environments?localOnly=true&section=wsl')).args, { localOnly: true, section: 'wsl' })
  const selected = await request('/environments?localOnly=true&engine=docker-wsl&distro=Dev+%26+QA')
  assert.deepEqual(selected.args, { localOnly: true, engine: 'docker-wsl', distro: 'Dev & QA' })
  assert.equal((await request('/editor')).hostPlatform, process.platform)
})

test('设置页到服务：目录查询不启动引擎，手动连接只查选中的服务', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rd-engine-query-'))
  const calls = []
  const service = createService({ dataDir, async inspectEnvironment(file, args) {
    calls.push([file, ...args])
    return { stdout: args[0] === '-l' ? 'Dev & QA\r\n' : '27.0.1 linux' }
  } })
  t.after(async () => { await service.shutdown(); await rm(dataDir, { recursive: true, force: true }) })
  await service.init()
  const request = requestOf(service)
  const win = process.platform === 'win32'
  const list = await request('/environments?localOnly=true&section=wsl')
  assert.deepEqual(list.wsl.distros, win ? ['Dev & QA'] : [])
  assert.deepEqual(calls.splice(0), win ? [['wsl.exe', '-l', '-q']] : [])
  const local = await request('/environments?localOnly=true&engine=docker-local')
  assert.deepEqual(local.engine, { available: true, version: '27.0.1', reason: null })
  assert.deepEqual(calls.splice(0), [['docker', '--host', win ? pipe : socket, 'version', '--format', '{{.Server.Version}} {{.Server.Os}}']])
  const wsl = await request('/environments?localOnly=true&engine=docker-wsl&distro=Dev+%26+QA')
  assert.equal(wsl.engine.available, win)
  assert.deepEqual(calls, win ? [['wsl.exe', '-l', '-q'], ['wsl.exe', '-d', 'Dev & QA', '--exec', 'docker', '--host', socket, 'version', '--format', '{{.Server.Version}} {{.Server.Os}}']] : [])
})

test('编辑容器走更新而非另建，原 ID 可重读；过期表单不能覆盖，非法 base 不得降级为新建', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'rd-container-edit-'))
  const service = createService({ dataDir })
  t.after(async () => { await service.shutdown(); await rm(dataDir, { recursive: true, force: true }) })
  await service.init()
  const request = requestOf(service)
  const target = { name: '开发', type: 'docker', serverId: 'local', image: 'alpine' }
  const base = (await request('/targets', { target })).targets[0]
  const update = { base, target: { ...target, name: '构建', image: 'debian' } }
  const changed = await request('/targets', update)
  assert.deepEqual(changed.targetIds, [base.targetId])
  assert.equal((await request('/targets', update)).reason, 'target-conflict')
  assert.equal((await request('/targets', { target, base: null })).ok, false)
  const path = `/targets?targetId=${base.targetId}`
  assert.equal((await request(path, { base }, 'DELETE')).reason, 'target-conflict')
  assert.deepEqual((await request('/targets')).targets, [{ ...base, name: '构建', image: 'debian' }])
  assert.equal((await request(path, { base: changed.targets[0] }, 'DELETE')).ok, true)
  assert.deepEqual((await request('/targets')).targets, [])
})
