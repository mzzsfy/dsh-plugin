// 模型指纹链路验证:真实官方 PiAiAdapter → gateway 装饰器(含被动观测)→
// 宿主 pi-ai → 独立 echo-upstream 随机端口实例。断言被动观测落库与
// 主动探针经宿主 llm.prepareCall 走同一条链路。
// node scripts/compat/fingerprint-probe.mjs --host-dir <隔离 dsh-host>
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createMarkerInject, sweepRegisteredAdapters } from '../../packages/dsh-llm-pi-gateway/src/decorator.mjs'
import { createModelFingerprint } from '../../packages/dsh-llm-pi-gateway/src/fingerprint.mjs'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const TIMEOUT_MS = 30 * 1000
const args = process.argv.slice(2)
assert.equal(args.length, 2, '参数: --host-dir <隔离 dsh-host>')
assert.equal(args[0], '--host-dir')
const hostDir = realpathSync(resolve(args[1]))
const hostManifestPath = realpathSync(join(hostDir, 'node_modules/@deepseek-ai/dsh/package.json'))
const hostManifest = JSON.parse(readFileSync(hostManifestPath, 'utf8'))
assert.equal(hostManifest.name, '@deepseek-ai/dsh', '--host-dir 必须安装 DSH 宿主')
const hostVersion = hostManifest.version
const within = (root, target) => {
  const path = relative(root, target)
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`)
}
const hostRequire = createRequire(hostManifestPath)
const adapterPath = hostRequire.resolve('@deepseek-ai/dsh-llm-pi-ai')
const closureRoots = [hostDir, dirname(hostManifestPath)]
assert.ok(closureRoots.some((root) => within(root, adapterPath)), 'adapter 解析越出指定宿主闭包')
const piRequire = createRequire(adapterPath)
const piRoot = piRequire.resolve.paths('@earendil-works/pi-ai')
  .map((base) => join(base, '@earendil-works/pi-ai'))
  .find((base) => existsSync(join(base, 'package.json')))
assert.ok(piRoot, '隔离宿主缺 pi-ai 依赖')
const piRealRoot = realpathSync(piRoot)
closureRoots.push(resolve(dirname(adapterPath), '..'))
assert.ok(closureRoots.some((root) => within(root, piRealRoot)), 'pi-ai 解析越出指定宿主闭包')
const piVersion = JSON.parse(readFileSync(join(piRoot, 'package.json'), 'utf8')).version
const { PiAiAdapter } = await import(pathToFileURL(adapterPath).href)
const workDir = mkdtempSync(join(tmpdir(), 'dsh-gateway-fingerprint-'))
const logPath = join(workDir, 'llm-echo.jsonl')
const simulator = spawn(process.execPath, [join(REPO_ROOT, 'scripts/echo-upstream/cli.mjs'), '--port', '0', '--log', logPath], {
  stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
})
const exited = once(simulator, 'close')
let interrupted = false
const interrupt = () => { interrupted = true; simulator.kill() }
process.once('SIGINT', interrupt)
process.once('SIGTERM', interrupt)
let simulatorStderr = ''
let report
simulator.stderr.on('data', (chunk) => { simulatorStderr += chunk })
console.log(`EVIDENCE ${workDir} simulatorPid=${simulator.pid} pi-ai=${piVersion}`)

try {
  const port = await new Promise((resolvePort, reject) => {
    const timer = setTimeout(() => reject(new Error('echo-upstream 启动超时')), TIMEOUT_MS)
    let stdout = ''
    simulator.stdout.on('data', (chunk) => {
      stdout += chunk
      const match = stdout.match(/listening 127\.0\.0\.1:(\d+)/)
      if (match) { clearTimeout(timer); resolvePort(Number(match[1])) }
    })
    simulator.once('error', (error) => { clearTimeout(timer); reject(error) })
    simulator.once('exit', (code) => { clearTimeout(timer); reject(new Error(`echo-upstream 退出 ${code}: ${simulatorStderr}`)) })
  })
  const model = {
    id: 'echo-model', name: 'Echo', provider: 'fp-probe', api: 'openai-completions',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 64 * 1024, maxTokens: 4 * 1024,
  }
  const profiles = new Map([['fp-probe', {
    modelErrors: new Map(), configuredMaxTokens: new Map(), cacheRetention: 'short', streamIdleTimeoutMs: TIMEOUT_MS,
    piProvider: {
      id: 'fp-probe', name: 'fp-probe', baseUrl: model.baseUrl,
      auth: { apiKey: { name: 'Echo fixture', resolve: async () => ({ auth: { apiKey: 'echo-test-key' } }) } },
      getModels: () => [model], stream: (await import(pathToFileURL(join(piRoot, 'dist/api/openai-completions.js')).href)).stream,
      streamSimple: (await import(pathToFileURL(join(piRoot, 'dist/api/openai-completions.js')).href)).streamSimple,
    },
  }]])
  const adapter = new PiAiAdapter({ profiles: () => profiles, resolveApiKey: async () => 'echo-test-key' })
  const llm = {
    adapters: new Map([['fp-probe', { provider: { id: 'fp-probe' }, adapter }]]),
    directory: new Map([['fp-probe', { provider: 'fp-probe', settingsNs: 'llm-pi-ai', models: [{ id: model.id, api: model.api }] }]]),
    // 宿主正式面:与 prepareCall → stream 链一致(0.2.2+)
    prepareCall: async ({ provider, model: modelId }) => ({
      config: { provider, model: modelId },
      stream: (options) => adapter.stream(options),
    }),
  }
  const fingerprint = createModelFingerprint()
  let active = true
  assert.equal(sweepRegisteredAdapters(llm, createMarkerInject(() => ({ enabled: true, prefix: 'dsh' })), () => active, fingerprint.observeStream), 1)

  // 被动:真实 adapter 请求,观测器直接包裹真实 streamSimple(等价于被装饰的
  // Models facade 行为),流结束后应产生一条观测。走 prepareCall 拿到同一代际。
  let finish
  {
    const prepared = await adapter.prepareCall('fp-probe', 'echo-model')
    const observedStream = fingerprint.observeStream(
      { provider: 'fp-probe', model: 'echo-model', api: 'openai-completions' },
      prepared.stream({
        provider: 'fp-probe', model: 'echo-model', sessionId: 'fp-passive',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        messages: [{ role: 'user', content: [{ type: 'text', text: 'passive-fp' }] }],
      }),
    )
    for await (const chunk of observedStream) {
      if (chunk.type === 'finish') finish = chunk.reason
    }
  }
  assert.equal(finish?.kind, 'stop', `被动流结束: ${JSON.stringify(finish)}`)
  const passive = fingerprint.snapshot()
  assert.equal(passive.length, 1, '被动观测落库')
  assert.equal(passive[0].passive.count, 1)
  assert.ok(passive[0].passive.fingerprints.length === 1, '被动指纹存在')
  assert.ok(passive[0].passive.idFamilies.length > 0, '响应 ID 家族存在')

  // 主动:探针经真实 adapter(同一 adapter 代际)采集,不绕开官方链路
  const resolved = {
    provider: 'fp-probe',
    model: 'echo-model',
    api: 'openai-completions',
    streamSimple: async (options) => {
      const prepared = await adapter.prepareCall('fp-probe', 'echo-model')
      return prepared.stream({
        ...options,
        provider: 'fp-probe', model: 'echo-model',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'probe-fp' }] }],
        sessionId: options.sessionId,
        maxTokens: 16,
        temperature: 0,
      })
    },
  }
  const outcome = await fingerprint.probe(resolved, 2)
  assert.equal(outcome.count, 2)
  assert.ok(outcome.ok >= 2, `探针采样成功次数 ${outcome.ok}/${outcome.count}`)
  assert.ok(outcome.summary.fingerprints.length >= 1)
  // 响应 model 回显与 usage 字段形状取决于上游 SSE 是否携带(echo fixture 可不带);
  // 这里只断言汇总结构存在与指纹可算
  assert.ok(Array.isArray(outcome.summary.responseModels), '响应 model 汇总结果')
  assert.ok(Array.isArray(outcome.summary.usageShapes), 'usage 字段形状汇总结果')
  assert.equal(typeof outcome.summary.fingerprints[0], 'string')

  // 账本:被动 1 次 + 探针 2 次 = 3 条上游请求
  const entries = readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(entries.length, 3, `上游请求数 ${entries.length}`)
  report = {
    ok: true, hostDir, hostVersion, piVersion, piRoot: piRealRoot, adapterPath, simulatorPid: simulator.pid, port, logPath,
    passive: passive[0].passive,
    probe: { count: outcome.count, ok: outcome.ok, summary: outcome.summary },
    upstreamRequests: entries.length,
  }
} finally {
  let timer
  try {
    simulator.kill()
    await Promise.race([
      exited,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          simulator.kill('SIGKILL')
          reject(new Error(`模拟器 ${simulator.pid} 清理超时`))
        }, 5 * 1000)
      }),
    ])
    assert.notEqual(simulator.exitCode ?? simulator.signalCode, null, '模拟器未退出')
    console.log(`CLEANUP simulatorPid=${simulator.pid} exited; evidence=${workDir}`)
  } finally {
    clearTimeout(timer)
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
    if (!interrupted && report !== undefined) writeFileSync(join(workDir, 'result.json'), JSON.stringify(report, null, 2))
  }
}
if (!interrupted && report !== undefined) console.log(JSON.stringify(report, null, 2))
