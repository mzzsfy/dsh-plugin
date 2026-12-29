import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, writeFile, rm, readFile, readdir, rename, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createService } from '../src/lib/service.mjs'
import { fakeSpawnProcess } from './helpers/subprocess.mjs'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { registerTool } from '../src/tool.mjs'
import { createProjectPlans } from '../src/lib/project-plan.mjs'
import { sshDependencyKey } from '../src/lib/project-ssh-init.mjs'

async function fixture(t, remote = true) {
  const base = await mkdtemp(join(tmpdir(), 'rd-plan-'))
  const workspace = join(base, 'repo'), dataDir = join(base, 'host')
  await mkdir(join(workspace, 'api'), { recursive: true })
  await mkdir(dataDir)
  await writeFile(join(workspace, 'api/package.json'), '{}')
  await writeFile(join(workspace, 'api/index.js'), 'console.log("hello")')
  const targetId = remote ? 'linux' : null
  const config = { configId: 'api', label: 'api', command: 'node', args: ['index.js'], options: { cwd: 'api' }, targetId }
  const server = { asEnvironment: true, sshHost: 'example.invalid', username: 'test', auth: 'agent', port: 22 }
  const settings = { targets: remote ? [{ type: 'ssh', targetId, name: 'test', sshHost: server.sshHost, server }] : [] }
  const service = createService({ dataDir, spawnProcess: fakeSpawnProcess,
    loadWorkspace: async () => ({ ok: true, configs: [config, { ...config, configId: 'other' }] }),
    settingsStore: { read: async () => ({ ok: true, settings }) } })
  t.after(async () => { await service.shutdown(); await rm(base, { recursive: true, force: true, maxRetries: 5 }) })
  const edit = (action, fields) => service.projectMapping({ workspace, targetId, configId: 'api', action, ...fields })
  return { service, workspace, edit, config, server, dataDir }
}

test('P6: 配置计划仅授权已预览的范围，同目标不同配置不串用，更新文件内容不扩大授权', async t => {
  const { edit, workspace, server } = await fixture(t)
  const preview = await edit('preview')
  assert.equal(preview.ok, true, preview.detail)
  assert.deepEqual(preview.plan.paths, ['api/index.js', 'api/package.json'])
  assert.equal((await edit('read')).plan, null)
  const { revision } = preview.plan
  assert.equal((await edit('confirm', { revision, configId: 'other' })).ok, false)
  assert.equal((await edit('confirm', { revision })).ok, true)
  assert.equal((await edit('read', { configId: 'other' })).plan, null)
  await writeFile(join(workspace, 'api/index.js'), 'console.log("new version")')
  assert.equal((await edit('read')).plan.revision, revision)
  await writeFile(join(workspace, 'api/new.js'), '')
  assert.equal((await edit('read')).plan.stale, true)
  assert.equal((await edit('confirm', { revision })).ok, false)
  await rm(join(workspace, 'api/new.js'))
  server.port++
  assert.equal((await edit('read')).plan.stale, true)
})

test('P1: 扫描的 go run . 仅交付本轮生成物和外置资源，预览不执行构建', async t => {
  const { edit, config, workspace } = await fixture(t)
  Object.assign(config, { command: 'go', args: ['run', '.'] })
  await writeFile(join(workspace, 'api/go.mod'), 'module example.org/api')
  const preview = await edit('preview', { extras: ['api/index.js'] })
  assert.equal(preview.ok, true, preview.detail)
  assert.equal(preview.plan.strategy, 'local')
  assert.deepEqual(preview.plan.paths, ['api/index.js'])
  assert.match(preview.plan.artifact, /^api\//)
  assert.equal((await edit('preview', { mode: 'direct' })).ok, false)
  Object.assign(config, { sdkProfileId: 'go', sdkValues: { projectTool: 'go', projectArgs: config.args } })
  const typed = await edit('preview', { extras: ['api/index.js'] })
  assert.equal(typed.ok, true, typed.detail)
  assert.equal(typed.plan.artifact, preview.plan.artifact)
  assert.deepEqual(typed.plan.paths, preview.plan.paths)
})

test('P7: AI 可以读取计划和请求下次初始化，但不能传入新命令、工作区或授权', async t => {
  const { edit, service, workspace } = await fixture(t, false)
  const init = { policy: 'manual', command: 'echo placeholder', watch: [] }
  const { plan } = await edit('preview', { init })
  assert.equal((await edit('confirm', { init, revision: plan.revision })).ok, true)
  const root = new Context()
  new SystemPrompt(root, {})
  new ToolRuntime(root, {})
  const dispose = registerTool({ get: key => root.get(key) }, { call: (action, args) => service.runAction(action, args, { workspace, workspaceScoped: true }) })
  t.after(() => { dispose(); root.fiber.dispose() })
  const act = async (action, fields) => {
    const result = await root.tools.execute({ name: 'runner_config', arguments: { action, id: 'api', ...fields }, callId: action, signal: new AbortController().signal })
    assert.equal(result.isError, false, JSON.stringify(result.error))
    assert.deepEqual(JSON.parse(result.content[0].text.slice(result.content[0].text.indexOf('{'))), result.value)
    return result.value
  }
  const missing = await act('config.plan', { id: 'missing' })
  assert.equal(missing.code, 'config/not-found')
  const read = await act('config.plan')
  assert.equal(read.ok, true, JSON.stringify(read))
  assert.equal(read.plan.init.policy, 'manual')
  assert.equal(JSON.stringify(read).includes('placeholder'), false)
  assert.equal((await act('config.reinit', { data: { init } })).ok, false)
  assert.equal((await act('config.reinit', { workspace: '.' })).ok, false)
  assert.equal((await act('config.reinit')).plan.force, true)
  assert.equal((await edit('read')).plan.force, true)
})

test('R-ENV: SSH 项目副本拒绝主命令及准备步骤的绝对目录、越界或依赖副本名的目录', async t => {
  const { config, workspace, dataDir, server } = await fixture(t)
  const plans = createProjectPlans(dataDir)
  const target = { type: 'ssh', targetId: 'linux', server, sshHost: server.sshHost }
  for (const cwd of ['/api', '../api', '${workspaceFolder}/../api', '${workspaceFolderBasename}', 'x/${workspaceFolder}']) {
    for (const step of [false, true]) {
      const context = {
        config: step ? config : { ...config, options: { cwd } }, target,
        plan: { steps: step ? [{ kind: 'script', command: 'check', cwd, target }] : [] },
      }
      const result = await plans.edit(workspace, context, { action: 'preview' })
      assert.equal(result.ok, false, cwd)
      assert.match(result.detail, /相对路径/, cwd)
    }
  }
})

test('R-ENV: WSL 共享项目在预览时拒绝主命令与任一步骤逃出实际共享目录', async t => {
  const { config, workspace, dataDir } = await fixture(t)
  const plans = createProjectPlans(dataDir)
  const target = { type: 'wsl-bare', targetId: 'linux', distro: 'Test' }
  const preview = (cwd, stepCwd) => plans.edit(workspace, {
    config: { ...config, options: { cwd } }, target,
    plan: { steps: [
      { kind: 'script', command: 'check', cwd: 'api', target },
      { kind: 'build', command: 'make', explicitBuild: true, cwd: stepCwd, target },
    ] },
  }, { action: 'preview' })
  for (const cwd of ['../build', '${workspaceFolder}/../build', '/api', '${workspaceFolderBasename}/build']) {
    for (const result of [await preview('api', cwd), await preview(cwd, 'api')]) {
      assert.equal(result.ok, false, cwd)
      assert.match(result.detail, /WSL 共享工作区/, cwd)
    }
  }
  assert.equal((await preview('api', '${workspaceFolder}/api')).ok, true)
})

test('P7: 本机在项目根初始化再执行主命令，能安排重新初始化', async t => {
  const { edit, service, workspace } = await fixture(t, false)
  const init = { policy: 'auto', command: `node -e "require('fs').writeFileSync('init.txt','ok')"`, watch: ['package.json'] }
  const preview = await edit('preview', { init })
  assert.equal(preview.ok, true, preview.detail)
  assert.equal((await edit('confirm', { init, revision: preview.plan.revision })).ok, true)
  assert.equal((await edit('reinit')).plan.force, true)
  const result = await service.start({ workspace, configId: 'api' })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(await readFile(join(workspace, 'api/init.txt'), 'utf8'), 'ok')
  assert.equal(Boolean((await edit('read')).plan.force), false)
})

test('P6: SSH 清单必须包含运行所用子目录，不在停止旧实例后才发现缺项', async t => {
  const { workspace, edit, config } = await fixture(t)
  Object.assign(config, { command: 'sh', args: ['../start.sh'] })
  await writeFile(join(workspace, 'start.sh'), 'true')
  const result = await edit('preview', { extras: ['start.sh'] })
  assert.equal(result.ok, false)
  assert.match(result.detail, /工作目录/)
})

test('P7: 初始化完成后，即便普通前置命令失败也不再重复消费强制请求', async t => {
  const { edit, service, workspace, config } = await fixture(t, false)
  config.hooks = [{ kind: 'script', command: 'exit 7' }]
  const init = { policy: 'manual', command: 'echo done', watch: [] }
  const { plan } = await edit('preview', { init })
  await edit('confirm', { init, revision: plan.revision })
  await edit('reinit')
  const result = await service.start({ workspace, configId: 'api' })
  assert.equal(service.recordOf(result.runId).state, 'failed-beforeRun')
  assert.equal((await edit('read')).plan.force, false)
})

test('P7: 初始化成功回写时计划损坏，不挂起调度器', { timeout: 12000 }, async t => {
  const { edit, service, workspace, dataDir } = await fixture(t, false)
  const init = { policy: 'manual', command: 'node corrupt.cjs', watch: [] }
  const { plan } = await edit('preview', { init })
  await edit('confirm', { init, revision: plan.revision })
  await edit('reinit')
  const folder = join(dataDir, 'project-plans')
  const [name] = await readdir(folder)
  await writeFile(join(workspace, 'api/corrupt.cjs'), `require('node:fs').writeFileSync(${JSON.stringify(join(folder, name))}, '{')`)
  const result = await service.start({ workspace, configId: 'api' })
  assert.equal(service.recordOf(result.runId).state, 'failed-beforeRun')
  const next = await service.start({ workspace, configId: 'other' })
  assert.equal(next.ok, true)
  assert.equal(service.recordOf(next.runId).queued, false)
  assert.ok(['running', 'exited'].includes(service.recordOf(next.runId).state))
})

test('P7: 使用模板建议时新锁文件改变初始化策略，需要重新确认', async t => {
  const { edit, workspace } = await fixture(t, false)
  const { plan } = await edit('preview')
  await edit('confirm', { revision: plan.revision })
  await writeFile(join(workspace, 'api/package-lock.json'), '{}')
  assert.equal((await edit('read')).plan.stale, true)
  assert.equal((await edit('preview')).plan.init.command, 'npm ci')
})

test('P3: WSL 共享工作区须经指定发行版转换，拒绝空路径或根目录', async () => {
  const plans = await import('../src/lib/project-plan.mjs')
  assert.equal(typeof plans.wslWorkspace, 'function')
  const target = { type: 'wsl-bare', distro: 'Debian', user: 'worker' }
  const check = async (file, args) => {
    assert.equal(file, 'wsl.exe')
    assert.deepEqual(args, ['-d', 'Debian', '-u', 'worker', '--exec', 'wslpath', '-a', '-u', 'D:\\project name'])
    return { stdout: '/mapped/project name\n' }
  }
  assert.equal(await plans.wslWorkspace('D:\\project name', target, check), '/mapped/project name')
  for (const stdout of ['', '/', 'x', '/tmp/../']) await assert.rejects(plans.wslWorkspace('D:\\app', target, async () => ({ stdout })))
})

test('P6: AI 启动报告授权变化，不只返回笼统的目标不可用', async t => {
  const { edit, service, workspace } = await fixture(t)
  const { plan } = await edit('preview')
  await edit('confirm', { revision: plan.revision })
  await writeFile(join(workspace, 'api/added.js'), '')
  const result = await service.runAction('start', { configId: 'api' }, { workspace, workspaceScoped: true })
  assert.match(result.detail, /重新预览/)
  assert.deepEqual(service.list(), [])
})

test('P1: 调用取消后不再探测 SSH 或上传新文件', async t => {
  const { edit, config, service, workspace } = await fixture(t)
  Object.assign(config, { command: 'go', args: ['run', '.'] })
  const { plan } = await edit('preview')
  await edit('confirm', { revision: plan.revision })
  const result = await service.start({ workspace, configId: 'api', signal: AbortSignal.abort() })
  assert.match(result.detail, /取消/)
  assert.deepEqual(service.list(), [])
})

test('P6: 已受理的共享项目根换成链接后出队校验失败', async t => {
  const { config, workspace, dataDir } = await fixture(t, false)
  const plans = createProjectPlans(dataDir)
  const context = { config, target: { type: 'local', targetId: null }, plan: { steps: [] } }
  const { plan } = await plans.edit(workspace, context, { action: 'preview' })
  await plans.edit(workspace, context, { action: 'confirm', revision: plan.revision })
  const saved = await plans.prepare(workspace, context)
  assert.equal(await plans.current(workspace, context, saved), true)
  const api = join(workspace, 'api'), original = join(workspace, 'old')
  await rename(api, original)
  await symlink(original, api, process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(await plans.current(workspace, context, saved).catch(() => false), false)
})

for (const action of ['start', 'restart']) test(`P1: ${action} 受理落盘期间取消，不启动或停止原服务`, async t => {
  const { config, workspace, service, edit } = await fixture(t, false)
  await writeFile(join(workspace, 'api/index.js'), 'setTimeout(() => {}, 30000)')
  const init = { policy: 'off', command: '', watch: [] }
  const { plan } = await edit('preview', { init })
  await edit('confirm', { init, revision: plan.revision })
  const input = { configId: config.configId, workspace }
  const original = action === 'restart' && await service.start(input)
  const abort = new AbortController()
  const persist = service.store.persist.bind(service.store)
  service.store.persist = (...args) => {
    if (!original || args[1]?.patch?.restartTransaction === 'stopping') abort.abort()
    return persist(...args)
  }
  const signal = abort.signal
  const result = original ? await service.restart(original.runId, { signal }) : await service.start({ ...input, signal })
  assert.equal(signal.aborted, true)
  assert.equal(result.ok, false)
  assert.match(result.detail, /取消/)
  if (original) {
    assert.equal(service.recordOf(original.runId).state, 'running')
    await service.stop({ runId: original.runId, force: true })
  } else assert.deepEqual(service.list(), [])
})

test('P2/P3: SSH 只为已知安装器复用监听文件一致的依赖', () => {
  const plan = { kind: 'node', root: 'api', init: { policy: 'auto', command: 'npm ci', watch: ['package-lock.json'] } }
  const key = (source, lock) => sshDependencyKey(plan, { files: [{ path: 'api/index.js', sha256: source }, { path: 'api/package-lock.json', sha256: lock }] })
  assert.equal(key('a', '1'), key('b', '1'))
  assert.notEqual(key('a', '1'), key('a', '2'))
  plan.init.command = 'npm ci && npm run build'
  assert.equal(key('a', '1'), undefined)
  plan.init.command = 'python3 -m venv .venv && .venv/bin/python -m pip install -r requirements.txt'
  plan.kind = 'python'
  assert.ok(key('a', '1'))
  plan.init.policy = 'off'
  assert.equal(key('a', '1'), undefined)
})
