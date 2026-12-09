import test from 'node:test'
import assert from 'node:assert/strict'
import { createApplication } from '../src/application.mjs'
import { initialControl } from '../src/schemas.mjs'
import { memoryStorage, operation, provider, route } from './helpers.mjs'
const REF = 'DSH_STOCK_TUSHARE_TOKEN'
const fake = { descriptor: { adapterId: 'fake', capabilities: ['quotes'], markets: ['XSHG'], instruments: ['equity'], maxQuoteBatch: 20 }, async probe(request) { return { status: 'ready', capability: request.capability } }, async quotes() { return { items: [], errors: [] } } }
// 凭据服务的对偶: resolve 的返回值与 set/unset 的写入都落在这张表上, 用来观察插件到底写了什么
function fakeCredentials(initial = {}) {
  const store = new Map(Object.entries(initial))
  return {
    store,
    async resolve(ref) { return store.has(ref) ? { value: store.get(ref), source: 'env' } : undefined },
    async set(ref, value) { store.set(ref, value) },
    async unset(ref) { store.delete(ref) },
  }
}
const configured = { providers: [provider('ts-one', 'fake')], routes: [route('ts-one', 'XSHG', 'quotes')] }

const ALTERNATE_REF = 'DSH_STOCK_ALTERNATE_TOKEN'
const switchedConfig = { ...configured, providers: [{ ...configured.providers[0], credentialRef: ALTERNATE_REF, proxyCredentialRef: ALTERNATE_REF }] }

test('凭据探测异常时已落盘配置仍返回成功，同实例新引用显示未就绪', async t => {
  const credentials = { set() {}, unset() {}, resolve(ref) { if (ref === REF) return { value: 'present' }; throw Error('凭据服务不可用') } }
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [fake], credentials, env: {} })
  t.after(() => app.close())
  await app.configuration({ ...operation(), payload: configured })
  assert.equal(app.snapshot().providerStatus[0].credentialPresent, true)
  const next = { ...operation(2, 1), payload: switchedConfig }
  assert.deepEqual(await app.configuration(next), { revision: 2, unchanged: false })
  assert.deepEqual(await app.configuration(next), { revision: 2, unchanged: false })
  assert.equal(app.snapshot().providerStatus[0].credentialPresent, false)
  assert.equal(app.snapshot().providerStatus[0].proxyCredentialPresent, false)
})

test('迟到的旧配置凭据探测不覆盖较新配置，等待期间状态为未就绪', { timeout: 2000 }, async t => {
  const entered = Promise.withResolvers(), oldProbe = Promise.withResolvers()
  let probe = false
  const credentials = { set() {}, unset() {}, resolve(ref) {
    if (ref !== REF || !probe) return undefined
    entered.resolve()
    return oldProbe.promise
  } }
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [fake], credentials, env: {} })
  t.after(() => app.close())
  probe = true
  const old = app.configuration({ ...operation(), payload: configured })
  old.catch(() => {})
  await entered.promise
  try {
    assert.equal(app.snapshot().providerStatus[0].credentialPresent, false)
    await app.configuration({ ...operation(2, 1), payload: switchedConfig })
    oldProbe.resolve({ value: 'from-first-probe' })
    assert.equal((await old).revision, 1)
    assert.equal(app.snapshot().providerStatus[0].credentialRef, ALTERNATE_REF)
    assert.equal(app.snapshot().providerStatus[0].credentialPresent, false)
  } finally { oldProbe.resolve() }
})

test('同一配置代次的慢探测不能覆盖随后清除的凭据', { timeout: 2000 }, async t => {
  const entered = Promise.withResolvers(), oldProbe = Promise.withResolvers()
  let calls = 0
  const credentials = { set() {}, unset() {}, resolve(ref) {
    if (ref !== REF || ++calls !== 1) return undefined
    entered.resolve()
    return oldProbe.promise
  } }
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [fake], credentials, env: {} })
  t.after(() => app.close())
  const old = app.configuration({ ...operation(), payload: configured })
  old.catch(() => {})
  await entered.promise
  try {
    await app.credential({ ref: REF, value: null })
    oldProbe.resolve({ value: 'removed-secret' })
    await old
    assert.equal(app.snapshot().providerStatus[0].credentialPresent, false)
  } finally { oldProbe.resolve() }
})

test('探测不返回时已保存配置在诊断时限后响应，超时探测迟到也保持未就绪', { timeout: 2000 }, async t => {
  const entered = Promise.withResolvers(), pending = Promise.withResolvers()
  let expire
  const timers = { setTimeout(fn) { expire = fn; return fn }, clearTimeout() {} }
  const credentials = { set() {}, unset() {}, resolve() { entered.resolve(); return pending.promise } }
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [fake], credentials, env: {}, timers })
  t.after(() => app.close())
  const input = { ...operation(), payload: configured }
  const save = app.configuration(input)
  try {
    await entered.promise
    assert.equal(app.snapshot().control.revision, 1)
    assert.equal(app.snapshot().providerStatus[0].credentialPresent, false)
    assert.equal(typeof expire, 'function')
    expire()
    assert.deepEqual(await save, { revision: 1, unchanged: false })
    pending.resolve({ value: 'too-late' })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(app.snapshot().providerStatus[0].credentialPresent, false)
  } finally { pending.resolve() }
})

test('业务侧凭据解析失败时，请求日志使用安全摘要', async t => {
  const privateMessage = 'fixture-private-value'
  const credentials = { set() {}, unset() {}, resolve() { throw Error(privateMessage) } }
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [fake], credentials, env: {} })
  t.after(() => app.close())
  await app.configuration({ ...operation(), payload: configured })
  // 这条验的是日志里的摘要: 日志默认关, 先显式打开
  await app.preferences({ ...operation(2, app.snapshot().control.revision), payload: { requestLog: true } })
  const target = { id: 'XSHG:equity:600519', exchange: 'XSHG', code: '600519' }
  await assert.rejects(app.refresh({ securities: [target] }), { code: 'NETWORK' })
  const status = app.snapshot().providerStatus[0]
  assert.equal(status.credentialPresent, false)
  assert.equal(status.recentRequests.length, 1)
  assert.equal(JSON.stringify(status).includes(privateMessage), false)
})

test('存量分时路由迁移后仍显示已存在的凭据', async t => {
  const storageDomain = memoryStorage()
  const control = initialControl()
  storageDomain.maps.control.set('root', { ...control, ...configured, routeMigration: 0 })
  const adapter = { ...fake, descriptor: { ...fake.descriptor, capabilities: ['quotes', 'trend'] }, async trend() { return { candles: [] } } }
  const app = await createApplication({ storageDomain, providers: [adapter], credentials: fakeCredentials({ [REF]: 'existing-secret' }), env: {} })
  t.after(() => app.close())
  assert.equal(app.snapshot().routingRevision, 1)
  assert.equal(app.snapshot().providerStatus[0].credentialPresent, true)
})

test('配置写入拒绝旧服务实例的 epoch，包括幂等重放', async t => {
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [fake], env: {} })
  t.after(() => app.close())
  const input = { ...operation(), payload: configured }
  const wrongEpoch = crypto.randomUUID()
  await assert.rejects(app.configuration({ ...input, expectedServerEpoch: wrongEpoch }), { code: 'REVISION_CONFLICT', status: 409 })
  assert.equal(app.snapshot().control.revision, 0)
  await app.configuration({ ...input, expectedServerEpoch: app.snapshot().serverEpoch })
  await assert.rejects(app.configuration({ ...input, expectedServerEpoch: wrongEpoch }), { code: 'REVISION_CONFLICT', status: 409 })
})

test('凭据写入拒绝旧服务实例或旧路由版本，且不触碰宿主存储', async t => {
  const credentials = fakeCredentials({ [REF]: 'original' })
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [fake], credentials, env: {} })
  t.after(() => app.close())
  const { serverEpoch, routingRevision } = app.snapshot()
  await app.configuration({ ...operation(), payload: configured })
  await assert.rejects(app.credential({ ref: REF, value: 'stale', expectedServerEpoch: crypto.randomUUID() }), { code: 'REVISION_CONFLICT', status: 409 })
  await assert.rejects(app.credential({ ref: REF, value: null, expectedServerEpoch: serverEpoch, expectedRoutingRevision: routingRevision }), { code: 'ROUTE_CONFLICT', status: 409 })
  assert.equal(credentials.store.get(REF), 'original')
  assert.deepEqual(await app.credential({ ref: REF, value: 'current', expectedServerEpoch: serverEpoch, expectedRoutingRevision: app.snapshot().routingRevision }), { ref: REF, present: true })
  assert.equal(credentials.store.get(REF), 'current')
})

test('密钥写入宿主凭据存储并立即反映在快照的存在性上', async () => {
  const credentials = fakeCredentials()
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [fake], credentials, env: {}, now: () => 1000 })
  await app.configuration({ ...operation(), payload: configured })
  assert.equal(app.snapshot().providerStatus[0].credentialPresent, false, '保存配置时还没有密钥')

  const written = await app.credential({ ref: REF, value: 'real-secret' })
  assert.deepEqual(written, { ref: REF, present: true })
  assert.equal(credentials.store.get(REF), 'real-secret', '值落在宿主凭据存储里')
  assert.equal(app.snapshot().providerStatus[0].credentialPresent, true, '存在性立刻跟上')
  assert.equal(JSON.stringify(app.snapshot()).includes('real-secret'), false, '密钥不回显到快照')
})

test('凭据服务晚到也能用: 装配时只取一次会把缺失固化成永久', async () => {
  // 宿主凭据 fiber 可能晚于插件 apply 就绪: 服务按次取, 晚到之后写密钥/解析密钥都要恢复正常
  let service = null
  const credentials = fakeCredentials()
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [fake], credentials: () => service, env: {}, now: () => 1000 })
  await app.configuration({ ...operation(), payload: configured })
  await assert.rejects(app.credential({ ref: REF, value: 'early' }), e => e.code === 'UNSUPPORTED')
  service = credentials
  assert.deepEqual(await app.credential({ ref: REF, value: 'late-secret' }), { ref: REF, present: true })
  assert.equal(credentials.store.get(REF), 'late-secret')
  await app.close()
})

test('清除密钥后存在性回落且插件状态里不留副本', async () => {
  const credentials = fakeCredentials({ [REF]: 'old-secret' })
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [fake], credentials, env: {}, now: () => 1000 })
  await app.configuration({ ...operation(), payload: configured })
  assert.equal(app.snapshot().providerStatus[0].credentialPresent, true, '启动时就能看到已有密钥')

  await app.credential({ ref: REF, value: null })
  assert.equal(credentials.store.has(REF), false)
  assert.equal(app.snapshot().providerStatus[0].credentialPresent, false)
  assert.equal(JSON.stringify(app.snapshot()).includes('old-secret'), false)
})

test('只允许写本插件已声明的凭据引用', async () => {
  const credentials = fakeCredentials()
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [fake], credentials, env: {}, now: () => 1000 })
  await app.configuration({ ...operation(), payload: configured })
  // 未声明的引用直接拒绝: 插件不能越界写别人的密钥空间
  await assert.rejects(() => app.credential({ ref: 'NEWAPI_API_KEY', value: 'x' }), e => e.code === 'INVALID_REQUEST')
  assert.equal(credentials.store.size, 0)
})

test('存量外部引用可供来源读取，不能经面板写入或清除', async t => {
  const ref = 'FIXTURE_READONLY_TOKEN', seen = []
  const credentials = fakeCredentials({ [ref]: 'from-store' })
  const storageDomain = memoryStorage()
  const source = { ...configured.providers[0], credentialRef: ref }
  storageDomain.maps.control.set('root', { ...initialControl(), ...configured, providers: [source] })
  const adapter = { ...fake, async quotes(_, ctx) { seen.push(ctx.credential()); return { items: [], errors: [] } } }
  const app = await createApplication({ storageDomain, providers: [adapter], credentials, env: {} })
  t.after(() => app.close())
  const writes = []
  credentials.set = credentials.unset = (...args) => { writes.push(args) }
  for (const value of ['replacement', null]) await assert.rejects(app.credential({ ref, value }), { code: 'INVALID_REQUEST' })
  assert.deepEqual(writes, [])
  assert.equal(app.snapshot().providerStatus[0].credentialPresent, true)
  await app.refresh({ securities: [{ id: 'XSHG:equity:600519', exchange: 'XSHG', code: '600519' }] })
  assert.deepEqual(seen, ['from-store'])
})

const externalSource = { ...configured.providers[0], credentialRef: 'FIXTURE_SOURCE', proxyCredentialRef: 'FIXTURE_PROXY', proxy: 'https://proxy.invalid', endpoints: { quotes: 'https://quotes.invalid', catalog: 'https://catalog.invalid' } }
const seeded = source => {
  const storageDomain = memoryStorage()
  storageDomain.maps.control.set('root', { ...initialControl(), ...configured, providers: [source] })
  return storageDomain
}

for (const [label, patch] of Object.entries({
  '新增外部引用': { credentialRef: 'FIXTURE_OTHER' },
  '换实例': { id: 'other-id' },
  '换适配器': { adapterId: 'other' },
  '换槽位': { credentialRef: externalSource.proxyCredentialRef, proxyCredentialRef: externalSource.credentialRef },
  '换端点': { endpoints: { quotes: 'https://other.invalid' } },
  '换代理': { proxy: 'https://other.invalid' },
  '仅代理凭据换出口': { credentialRef: null, proxy: 'https://other.invalid' },
})) test(`存量外部凭据${label}时，检查与配置均拒绝，不解析凭据、不发请求`, async t => {
  let reads = 0, probes = 0
  const adapter = { ...fake, async probe(request) { probes++; return { status: 'ready', capability: request.capability } } }
  const other = { ...adapter, descriptor: { ...adapter.descriptor, adapterId: 'other' } }
  const credentials = { ...fakeCredentials(), async describe() { return { configured: true } }, async resolve() { reads++; return { value: 'fixture' } } }
  const app = await createApplication({ storageDomain: seeded(externalSource), providers: [adapter, other], credentials, env: {} })
  t.after(() => app.close())
  reads = 0
  const changed = { ...externalSource, ...patch }
  const config = { providers: [changed], routes: [route(changed.id)] }
  await assert.rejects(app.providerCheck({ ...config, capabilities: ['quotes'] }), { code: 'INVALID_CONFIGURATION' })
  await assert.rejects(app.configuration({ ...operation(), payload: config }), { code: 'INVALID_CONFIGURATION' })
  assert.equal(reads, 0)
  assert.equal(probes, 0)
  assert.equal(app.snapshot().routingRevision, 0)
})

test('外部凭据保留实例、槽位与出口时允许改额度，端点键的排列不影响检查与保存', async t => {
  const seen = []
  const adapter = { ...fake, async probe(request, ctx) { seen.push(ctx.credential()); return { status: 'ready', capability: request.capability } } }
  const app = await createApplication({ storageDomain: seeded(externalSource), providers: [adapter], credentials: fakeCredentials({ FIXTURE_SOURCE: 'fixture', FIXTURE_PROXY: 'fixture-proxy' }), env: {} })
  t.after(() => app.close())
  const config = { ...configured, providers: [{ ...externalSource, endpoints: { catalog: externalSource.endpoints.catalog, quotes: externalSource.endpoints.quotes }, budget: { ...externalSource.budget, requestsPerMinute: 60 } }] }
  const { checks } = await app.providerCheck({ ...config, capabilities: ['quotes'] })
  assert.equal(checks[0].status, 'ready', checks[0].error?.message)
  assert.deepEqual(seen, ['fixture'])
  assert.equal((await app.configuration({ ...operation(), payload: config })).revision, 1)
})

test('外部引用解析期间撤销绑定时，已进入的非分时探针也不向适配器交付凭据', { timeout: 2000 }, async t => {
  const source = { ...configured.providers[0], credentialRef: 'FIXTURE_READONLY' }
  const config = { ...configured, providers: [source] }
  const reading = Promise.withResolvers(), pending = Promise.withResolvers()
  const credentials = { ...fakeCredentials(), async describe() { return { configured: true } }, async resolve() { reading.resolve(); return pending.promise } }
  let probes = 0
  const adapter = { ...fake, async probe(request) { probes++; return { status: 'ready', capability: request.capability } } }
  const app = await createApplication({ storageDomain: seeded(source), providers: [adapter], credentials, env: {} })
  t.after(() => app.close())
  const checking = app.providerCheck({ ...config, capabilities: ['quotes'] })
  try {
    await reading.promise
    await app.configuration({ ...operation(), payload: { providers: [], routes: [] } })
  } finally { pending.resolve({ value: 'fixture' }) }
  const { checks } = await checking
  assert.equal(checks[0].status, 'denied')
  assert.equal(checks[0].error.code, 'INVALID_CONFIGURATION')
  assert.equal(probes, 0)
})

test('清除覆盖层后的回执为 false，宿主环境层仍生效时快照为已就绪', async t => {
  const credentials = fakeCredentials({ [REF]: 'stored-fixture' })
  const fallback = { [REF]: 'ambient-fixture' }
  credentials.describe = async ref => ({ configured: credentials.store.has(ref) || Boolean(fallback[ref]), writable: true })
  const app = await createApplication({ storageDomain: seeded(configured.providers[0]), providers: [fake], credentials, env: {} })
  t.after(() => app.close())
  assert.deepEqual(await app.credential({ ref: REF, value: null }), { ref: REF, present: false })
  assert.equal(credentials.store.has(REF), false)
  assert.equal(app.snapshot().providerStatus[0].credentialPresent, true)
})

test('宿主已写入后存在性通知失败不改变写入结果', async t => {
  let unhealthy = false
  const credentials = fakeCredentials()
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [fake], credentials, env: {}, publish() { if (unhealthy) throw Error('fixture-publish-error') } })
  t.after(() => app.close())
  await app.configuration({ ...operation(), payload: configured })
  unhealthy = true
  assert.deepEqual(await app.credential({ ref: REF, value: 'fixture' }), { ref: REF, present: true })
  assert.equal(credentials.store.get(REF), 'fixture')
})

test('存在性探测只取宿主 describe 的 configured 标志，不读取完整值或回显预览', async t => {
  let reads = 0
  const credentials = { ...fakeCredentials(), resolve() { reads++; throw Error('unused') }, async describe() { return { configured: true, writable: false, masked: 'fixture-preview' } } }
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [fake], credentials, env: {} })
  t.after(() => app.close())
  await app.configuration({ ...operation(), payload: configured })
  assert.equal(app.snapshot().providerStatus[0].credentialPresent, true)
  assert.equal(reads, 0)
  assert.equal(JSON.stringify(app.snapshot()).includes('fixture-preview'), false)
})

for (const method of ['set', 'unset', 'lookup']) test(`宿主 ${method} 失败时只抛安全错误，不保留错误的内容或附件`, async t => {
  const secret = 'fixture-sensitive-message'
  const fault = () => { throw Object.assign(new Error(secret), { code: secret, snapshot: { secret } }) }
  const service = { ...fakeCredentials(), [method]: fault }
  const credentials = method === 'lookup' ? fault : service
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [fake], credentials, env: {} })
  t.after(() => app.close())
  await app.configuration({ ...operation(), payload: configured })
  await assert.rejects(app.credential({ ref: REF, value: method === 'unset' ? null : 'fixture-value' }), error => {
    assert.equal(error.code, method === 'lookup' ? 'NETWORK' : 'CREDENTIAL_OUTCOME_UNKNOWN')
    assert.equal(error.status, method === 'lookup' ? 502 : 503)
    assert.equal(error.cause, undefined)
    assert.equal(`${error.message} ${JSON.stringify(error)}`.includes(secret), false)
    return true
  })
})

test('宿主没有凭据服务时写密钥报不支持而不是静默丢弃', async () => {
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [fake], env: {}, now: () => 1000 })
  await app.configuration({ ...operation(), payload: configured })
  await assert.rejects(() => app.credential({ ref: REF, value: 'x' }), e => e.code === 'UNSUPPORTED')
})

test('宿主给的凭据服务接口不完整时退回环境变量, 不在取数时炸掉', async () => {
  const partial = { resolve: async () => undefined }
  const seen = []
  const echo = { descriptor: { adapterId: 'fake', capabilities: ['quotes'], markets: ['XSHG'], instruments: ['equity'], maxQuoteBatch: 20 }, async probe(request) { return { status: 'ready', capability: request.capability } }, async quotes(request, ctx) { seen.push(ctx.credential()); return { items: [], errors: [] } } }
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [echo], credentials: partial, env: { [REF]: 'from-env' }, now: () => 1000 })
  await app.configuration({ ...operation(), payload: configured })
  await app.refresh({ securities: [{ id: 'XSHG:equity:600519', exchange: 'XSHG', code: '600519' }] }, new AbortController().signal)
  assert.deepEqual(seen, ['from-env'], '缺 set/unset 就整块不用, 回退到环境变量')
  await assert.rejects(() => app.credential({ ref: REF, value: 'x' }), e => e.code === 'UNSUPPORTED')
})

test('执行层每次操作重新解析凭据, 换密钥不必重启插件', async () => {
  const credentials = fakeCredentials({ [REF]: 'first' })
  const seen = []
  let clock = 1000
  const echo = { descriptor: { adapterId: 'fake', capabilities: ['quotes'], markets: ['XSHG'], instruments: ['equity'], maxQuoteBatch: 20 }, async probe(request) { return { status: 'ready', capability: request.capability } }, async quotes(request, ctx) { seen.push(ctx.credential()); return { items: [], errors: [] } } }
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [echo], credentials, env: {}, now: () => clock })
  await app.configuration({ ...operation(), payload: configured })
  const target = { id: 'XSHG:equity:600519', exchange: 'XSHG', code: '600519' }
  await app.refresh({ securities: [target] }, new AbortController().signal)
  // 同额度组两次请求必须间隔一秒以上(额度层的突发保护), 换密钥的同时把时钟推过去
  clock += 2000
  credentials.store.set(REF, 'second')
  await app.refresh({ securities: [target] }, new AbortController().signal)
  assert.deepEqual(seen, ['first', 'second'], '第二次操作拿到的是新值')
})

test('凭据缺失时执行层报 AUTH 而不是把空串当密钥发出去', async () => {
  const credentials = fakeCredentials()
  const strict = { descriptor: { adapterId: 'fake', capabilities: ['quotes'], markets: ['XSHG'], instruments: ['equity'], maxQuoteBatch: 20 }, async probe(request) { return { status: 'ready', capability: request.capability } }, async quotes() { return { items: [], errors: [] } } }
  const app = await createApplication({ storageDomain: memoryStorage(), providers: [strict], credentials, env: {}, now: () => 1000 })
  await app.configuration({ ...operation(), payload: configured })
  const target = { id: 'XSHG:equity:600519', exchange: 'XSHG', code: '600519' }
  const error = await app.refresh({ securities: [target] }, new AbortController().signal).catch(e => e)
  assert.equal(error.code, 'AUTH')
  // K5: peek(非自选)报价不留在常驻快照里, 失败态只随本次调用返回
  assert.equal(app.snapshot().quotes[target.id], undefined, 'peek 报价不进常驻快照')
})
