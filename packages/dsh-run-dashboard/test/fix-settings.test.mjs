import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { dockerServerDraftOf, dockerServerPayloadOf } from '../src/client-docker-servers.js'
import { targetValidationOf } from '../src/client-settings-view.js'
import { draftFromProfile, profileOfDraft } from '../src/client-sdk-profiles.js'
import { createService } from '../src/lib/service.mjs'
import { createSettingsStore, settingsPathOf, writeSettings } from '../src/lib/settings.mjs'
import { buildInvocation, resolveConfigTarget } from '../src/lib/targets.mjs'
import { runPrepare } from '../src/lib/prepare.mjs'
import { planHooks } from '../src/model/run-hooks.js'
import { resolveProfileRun } from '../src/model/sdk-profile.js'
import { createRouter } from '../src/routes.mjs'

async function fixture(t, { configs = [], spawnProcess, probeServer } = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-settings-'))
  const dataDir = join(workspace, 'data')
  const store = createSettingsStore({ dataDir })
  const service = createService({
    dataDir, settingsStore: store, containerLogHostDir: join(dataDir, 'containers'),
    loadWorkspace: async () => ({ ok: true, configs }),
    probeServer: probeServer ?? (() => assert.fail('离线设置操作不得探测连接')),
    spawnProcess: spawnProcess ?? (() => assert.fail('离线设置操作不得启动任务')),
  })
  t.after(async () => {
    await service.shutdown()
    await rm(workspace, { recursive: true, force: true, maxRetries: 5 })
  })
  await service.init()
  const router = createRouter({ getService: () => service })
  const post = async (url, body) => {
    const req = Object.assign([Buffer.from(JSON.stringify(body))], { url, method: 'POST' })
    let reply
    await router.handle(req, { writeHead() {}, end(text) { reply = JSON.parse(text) } })
    return reply
  }
  const disk = async () => JSON.parse(await readFile(settingsPathOf(dataDir), 'utf8'))
  return { dataDir, workspace, service, store, post, disk }
}

const profile = executable => ({ schemaVersion: 1, name: '业务工具', id: 'demo-cli', run: { executable } })

test('闭环 03：两窗口同时新建同 ID 命令模板仅一份落盘，不能改写已有绑定', async t => {
  const { post, disk } = await fixture(t)
  const candidates = [profile('alpha'), profile('beta')]
  const results = await Promise.all(candidates.map(item => post('/sdk-profiles', { profile: item })))
  assert.equal(results.filter(item => item.ok).length, 1)
  assert.equal(results.find(item => !item.ok).field, 'id')
  const saved = candidates[results.findIndex(item => item.ok)]
  assert.deepEqual((await disk()).sdkProfiles, [saved])
  assert.equal(resolveProfileRun({ sdkProfileId: 'demo-cli' }, await disk()).config.command, saved.run.executable)
})

test('闭环 03：编辑必须匹配打开的 ID 与完整基准，过期或删除不能变成创建', async t => {
  const { post, store, disk } = await fixture(t)
  const base = profile('alpha')
  const edited = profile('beta')
  assert.ok((await post('/sdk-profiles', { profile: base })).ok)
  assert.ok((await post('/sdk-profiles', { profile: edited, base })).ok)
  assert.equal((await post('/sdk-profiles', { profile: profile('gamma'), base })).ok, false)
  assert.equal((await post('/sdk-profiles', { profile: { ...edited, id: 'other' }, base: edited })).ok, false)
  assert.deepEqual((await disk()).sdkProfiles, [edited])
  assert.ok((await store.removeSdkProfile(edited.id)).ok)
  assert.equal((await post('/sdk-profiles', { profile: base, base: edited })).ok, false)
  assert.deepEqual((await disk()).sdkProfiles, [])
})

test('闭环 09：不同容器引擎的创建、表单和编辑拒绝坏镜像，合法地址允许端口和标签', async t => {
  const { store, disk } = await fixture(t)
  const valid = { type: 'docker', serverId: 'local', image: 'example.invalid:5000/team/node:22-alpine' }
  assert.ok(targetValidationOf(valid).ok)
  for (const image of ['a'.repeat(12), 'sha256:' + 'a'.repeat(64), valid.image + '@sha256:' + 'b'.repeat(64), '[::1]:5000/registry/alpine', 'alpine@sha512:' + 'f'.repeat(128)]) {
    assert.ok(targetValidationOf({ ...valid, image }).ok, image)
  }
  const { targets: [base] } = await store.upsertTargets([valid])
  const before = await disk()
  for (const shape of [{ type: 'docker-local' }, { type: 'docker-remote', sshHost: 'test' },
    { type: 'docker-wsl', distro: 'Ubuntu' }, { type: 'wslc' }, { type: 'docker', serverId: 'local' }]) {
    for (const image of ['node 22', '-invalid', 'alpine\t', '', 'node:', 'node:22:alpine', 'https://registry.example.com/node:22', 'registry:abc/team/node',
      'node@sha256:' + 'b'.repeat(32), 'node@sha256:' + 'b'.repeat(65), 'node@sha512:' + 'b'.repeat(64), 'bad-.example/team/node', 'a'.repeat(256)]) {
      const target = { ...shape, image }
      const created = await store.upsertTargets([target])
      assert.equal(created.ok, false, JSON.stringify(target))
      assert.equal(created.field, 'image')
      assert.equal(targetValidationOf(target).field, 'image')
    }
  }
  assert.equal((await store.editTarget(base, { ...valid, image: 'node 22' })).field, 'image')
  assert.deepEqual(await disk(), before)
})

for (const referenced of [false, true]) {
  test(`闭环 09：${referenced ? '引用' : '主配置'}存量坏镜像在预检及重启均被拒绝，原进程与日志不动`, async t => {
    const configs = [{ configId: 'app', label: 'app', command: 'serve' }]
    const exit = Promise.withResolvers()
    const stdout = new PassThrough()
    const finish = () => { stdout.end(); exit.resolve({ exitCode: 0 }) }
    let signals = 0
    const { service, dataDir, workspace } = await fixture(t, { configs, spawnProcess() {
      return { stdout, done: exit.promise, terminate() { signals++; finish() }, waitForExit: () => exit.promise.then(() => true) }
    } })
    try {
      const old = await service.start({ workspace, configId: 'app' })
      assert.equal(service.recordOf(old.runId).state, 'running')
      await service.processes.appendOutput(old.runId, '旧实例输出')
      const targetId = '1234567890abcdef'
      if (referenced) {
        configs[0].hooks = [{ kind: 'reference', configId: 'dep' }]
        configs.push({ configId: 'dep', label: 'dep', command: 'setup', targetId })
      } else configs[0].targetId = targetId
      for (const image of ['node:', 'node:22:alpine', 'node@sha256:' + 'b'.repeat(32), 'node@sha256:' + 'b'.repeat(65)]) {
        await writeSettings(dataDir, { targets: [{ targetId, type: 'docker-local', image }] })
        const check = await service.runAction('config.check', { configId: 'app' }, { workspace })
        const restarted = await service.restart(old.runId)
        assert.equal(signals, 0, '目标参数在停止前即可核实')
        assert.equal(check.ok, false)
        assert.equal(restarted.ok, false)
        if (referenced) assert.deepEqual(check.chain, ['app', 'dep'])
      }
      const current = service.recordOf(old.runId)
      assert.equal(current.state, 'running')
      assert.equal(await readFile(service.logPathOf(current), 'utf8'), '旧实例输出')
    } finally { finish() }
  })
}

test('闭环 11：从容器管理器保存既有 SSH 连接后直连 SDK 仍可用，只有明确取消才失效', async t => {
  const { post, disk, store } = await fixture(t)
  const server = { name: '构建机', sshHost: 'build.example.invalid', transport: 'ssh' }
  const initial = await post('/docker-servers', { server, asEnvironment: true })
  assert.ok(initial.ok)
  await store.upsertSdks([{ sdkId: 'bound', type: 'node', targetId: initial.serverId, binDir: '/opt/bin' }])
  const listed = initial.servers.find(item => item.serverId === initial.serverId)
  const payload = dockerServerPayloadOf(dockerServerDraftOf(listed))
  assert.equal(Object.hasOwn(payload, 'asEnvironment'), false)
  const saved = await post('/docker-servers', { server: payload })
  assert.equal(saved.serverId, initial.serverId)
  assert.equal(resolveConfigTarget(await disk(), { sdkId: 'bound' }).ok, true)
  assert.ok((await post('/docker-servers', { server: payload, asEnvironment: false })).ok)
  assert.ok((await post('/docker-servers', { server: payload })).ok)
  assert.equal(resolveConfigTarget(await disk(), { sdkId: 'bound' }).reason, 'target-deleted')
})

test('闭环 18：过期基准和已删 ID 都不能更新，无基准不能覆盖原行', async t => {
  const { post, disk, store, workspace } = await fixture(t)
  const sdk = { sdkId: 'one', name: '原始', binDir: workspace, type: 'node' }
  assert.ok((await post('/sdks', { sdk })).ok)
  const [base] = (await disk()).sdks
  assert.ok((await post('/sdks', { sdk: { ...base, name: '已改名' }, base })).ok)
  const stale = await post('/sdks', { sdk: { ...base, isDefault: true }, base })
  assert.equal(stale.reason, 'sdk-conflict')
  const [saved] = (await disk()).sdks
  assert.equal(saved.name, '已改名')
  assert.equal(saved.isDefault, false)
  assert.equal((await post('/sdks', { sdk })).reason, 'sdk-conflict')
  assert.ok((await store.removeSdk('one')).ok)
  const deleted = await post('/sdks', { sdk: { ...saved, isDefault: true }, base: saved })
  assert.equal(deleted.reason, 'sdk-conflict')
  assert.deepEqual((await disk()).sdks, [])
})

test('闭环 18：设默认与删除并发，不复活本行或同组已删除的默认行', async t => {
  const { store, disk, workspace, post } = await fixture(t)
  const sdk = { type: 'generic', binDir: workspace }
  for (const deleted of ['first', 'second']) {
    const { sdks } = await store.upsertSdks([
      { ...sdk, sdkId: 'first', isDefault: true }, { ...sdk, sdkId: 'second' },
    ])
    const base = sdks.find(item => item.sdkId === 'second')
    const [promoted, removed] = await Promise.all([
      post('/sdks', { sdk: { ...base, isDefault: true }, base }), store.removeSdk(deleted),
    ])
    assert.ok(removed.ok)
    assert.ok(promoted.ok || deleted === 'second' && promoted.reason === 'sdk-conflict')
    assert.deepEqual((await disk()).sdks.map(item => item.sdkId), [deleted === 'first' ? 'second' : 'first'])
  }
})

test('闭环 18：并发新建同环境同类型的默认 SDK，锁内仅留下一个默认值', async t => {
  const { store, disk, workspace } = await fixture(t)
  const sdk = { type: 'generic', isDefault: true, binDir: workspace }
  const results = await Promise.all(['first', 'second'].map(sdkId => store.upsertSdks([{ ...sdk, sdkId }], null)))
  assert.ok(results.every(item => item.ok))
  assert.deepEqual((await disk()).sdks.map(item => [item.sdkId, item.isDefault]), [['first', false], ['second', true]])
})

test('闭环 23：开关清空后落盘重读不再生成旧参数，非法空枚举不影响已保存结果', async t => {
  const { post, disk } = await fixture(t)
  const base = {
    ...profile('run'), run: { executable: 'run', args: [{ field: 'watch' }, { field: 'mode' }] },
    fields: [{ id: 'watch', type: 'switch', args: ['--watch'] },
      { id: 'mode', type: 'enum', options: [{ value: 'fast', args: ['--fast'] }] }],
  }
  const args = async () => resolveProfileRun({ sdkProfileId: base.id, sdkValues: { watch: true, mode: 'fast' } }, await disk()).config.args
  assert.ok((await post('/sdk-profiles', { profile: base })).ok)
  assert.deepEqual(await args(), ['--watch', '--fast'])
  const draft = draftFromProfile(base)
  draft.fields[0].args = ''
  assert.ok((await post('/sdk-profiles', { profile: profileOfDraft(draft), base })).ok)
  assert.deepEqual(await args(), ['--fast'])
  const [saved] = (await disk()).sdkProfiles
  draft.fields[1].optionsText = ''
  const bad = await post('/sdk-profiles', { profile: profileOfDraft(draft), base: saved })
  assert.equal(bad.field, 'mode')
  assert.deepEqual(await args(), ['--fast'])
})

for (const type of ['local', 'ssh']) {
  test(`闭环 24：${type} 空脚本保留步骤编号但不拉起，随后的文件脚本与普通命令仍执行`, async () => {
    const target = { type, sshHost: 'build.example.invalid' }
    const config = { configId: 'app', hooks: [
      { kind: 'script', command: '' }, { kind: 'script', command: ' \t ' },
      { kind: 'script', interpreter: 'node', file: 'build.js', args: ['--check'] },
      { kind: 'script', command: 'lint' },
    ] }
    const plan = planHooks(config, [config], {})
    assert.ok(plan.ok)
    const headings = [], launches = []
    const result = await runPrepare({
      steps: plan.steps.map(step => ({ ...step, target })),
      onStep: (_, __, index) => headings.push(index + 1),
      makeInvocation: composed => buildInvocation({ composed, target, targetCwd: '/work', instance: '1'.repeat(32), hostEnv: {} }),
      spawnProcess: (_, step) => {
        launches.push([step.command, step.args])
        return { done: Promise.resolve({ exitCode: 0 }), waitForExit: async () => true }
      },
    })
    assert.ok(result.ok, result.detail)
    assert.deepEqual(headings, [1, 2, 3, 4])
    assert.deepEqual(launches, [['node', ['build.js', '--check']], ['lint', []]])
  })
}

test('闭环 24：空主命令仍拒绝，不按空脚本处理', async t => {
  const { service, workspace } = await fixture(t, { configs: [{ configId: 'app', command: ' \t ' }] })
  const start = await service.start({ workspace, configId: 'app' })
  assert.equal(start.ok, false)
  assert.equal(start.reason, 'command-missing')
})

test('闭环 24：重启切换到含空脚本的 SSH 引用，探测失败不误停，恢复后只执行引用主命令', { timeout: 10000 }, async t => {
  const configs = [{ configId: 'app', label: 'app', command: 'serve' }]
  let available = false
  const calls = []
  const exit = Promise.withResolvers()
  let signals = 0
  const { store, service, workspace } = await fixture(t, {
    configs,
    probeServer: async () => available ? { ok: true } : { ok: false, reason: 'ssh-unreachable' },
    spawnProcess({ argv }) {
      calls.push(argv)
      if (calls.length === 1) return {
        done: exit.promise, waitForExit: () => exit.promise.then(() => true),
        terminate() { signals++; exit.resolve({ exitCode: 0 }) },
      }
      return { done: Promise.resolve({ exitCode: 0 }), waitForExit: async () => true }
    },
  })
  const { runId } = await service.start({ workspace, configId: 'app' })
  const { serverId } = await store.saveDockerServer({ transport: 'ssh', name: '构建', sshHost: 'build.example.invalid' }, { asEnvironment: true })
  configs.push({ configId: 'ssh', label: '远端依赖', command: 'setup', targetId: serverId, options: { cwd: '/repo' }, hooks: [{ kind: 'script', command: ' \t' }] })
  configs[0].hooks = [{ kind: 'reference', configId: 'ssh' }]
  assert.equal((await service.restart(runId)).ok, false)
  assert.equal(signals, 0)
  assert.equal(service.recordOf(runId).state, 'running')
  available = true
  const output = []
  service.events.on('output', (_, chunk) => output.push(chunk.text))
  const completed = once(service.events, 'terminal')
  const restarted = await service.restart(runId)
  assert.ok(restarted.ok, JSON.stringify(restarted))
  const [record] = await completed
  assert.equal(record.runId, restarted.runId)
  assert.equal(record.state, 'exited')
  assert.equal(signals, 1)
  assert.equal(calls.length, 3)
  assert.match(calls[1].at(-1), /setup/)
  assert.match(output.join(''), /执行前置步骤 1\/2：脚本 远端依赖/)
})
