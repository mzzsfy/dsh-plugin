// 独立渲染宿主:在真实浏览器里加载真实的 src/client.js,渲染真实 UsagePanelApp 组件。
// 目的:验证读数行进度与布局、窗口均值、预测行在真实 CSS 下的实际表现。
// 不复制任何样式副本:client.js 自带的 <style> 原样生效。
//
// 用法:node test/visual-host.mjs [--port 0] [--fixture quota|balance|plan] [--width 760]
// 依赖 esbuild 与 react/react-dom 来自仓库内已有的 node_modules,不新增安装。
import { createServer } from 'node:http'
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = join(here, '..')
const repoRoot = join(packageRoot, '..', '..')
const depsRoot = join(repoRoot, 'packages', 'dsh-stock-assistant', 'node_modules')

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const MINUTE = 60 * 1000

function quotaFixture(now) {
  return {
    accounts: [{
      id: 'acct-q', name: '智谱号', type: 'zhipu', baseUrl: '', apiKey: '',
      custom: { url: '', method: 'GET', headers: {}, body: '', extract: {} },
      last: {
        ok: true,
        queriedAt: now - 2 * MINUTE,
        reading: {
          kind: 'quota',
          level: 'max',
          windows: [
            { label: '5小时', limit: 1000, remaining: 840, utilization: 16, resetsAt: new Date(now + HOUR).toISOString() },
            { label: '7天', limit: 1000, remaining: 640, utilization: 36, resetsAt: new Date(now + 3 * DAY).toISOString() },
            { label: '工具用量', limit: 1000, remaining: 990, utilization: 1, resetsAt: new Date(now + 6 * DAY).toISOString() },
          ],
        },
      },
      notify: {},
      notifyState: { windows: {}, balanceArmed: {} },
    }],
    revision: 0,
  }
}

function balanceAccount(id, name, cny, usd, now) {
  return {
    id, name, type: 'deepseek', baseUrl: '', apiKey: '',
    custom: { url: '', method: 'GET', headers: {}, body: '', extract: {} },
    last: {
      ok: true,
      queriedAt: now - 90 * 1000,
      reading: {
        kind: 'balance',
        // 上游币种顺序不稳定:夹具故意倒序,验证界面固定排序与按币种出图
        entries: [
          {
            currency: 'USD', total: usd, used: null, remaining: usd,
            granted: 0, toppedUp: usd, isAvailable: true,
          },
          {
            currency: 'CNY', total: cny, used: null, remaining: cny,
            granted: 0, toppedUp: cny, isAvailable: true,
          },
          {
            currency: 'JPY', total: 0, used: null, remaining: 0,
            granted: 0, toppedUp: 0, isAvailable: true,
          },
        ],
      },
    },
    notify: {},
    notifyState: { windows: {}, balanceArmed: {} },
  }
}

function planFixture(now) {
  return {
    accounts: [{
      id: 'acct-q', name: '主力号', type: 'opencode', baseUrl: '', apiKey: '',
      custom: { url: '', method: 'GET', headers: {}, body: '', extract: {} },
      last: {
        ok: true,
        queriedAt: now - 2 * MINUTE,
        reading: {
          kind: 'quota',
          windows: [
            { label: '5小时', utilization: 16, resetsAt: new Date(now + HOUR).toISOString() },
            { label: '7天', utilization: 36, resetsAt: new Date(now + 3 * DAY).toISOString() },
            { label: '月度', utilization: 47, resetsAt: new Date(now + 10 * DAY).toISOString() },
          ],
        },
      },
      notify: {},
      notifyState: { windows: {}, balanceArmed: {} },
    }],
    revision: 0,
  }
}

function balanceFixture(now) {
  return {
    // 两张卡用于多币种与弹层方向覆盖;e2e 通过受限视口分别触发向下/向上
    accounts: [
      balanceAccount('acct-b', 'DeepSeek 官方', 6574.8, 0.01, now),
      balanceAccount('acct-b2', 'DeepSeek 备用', 2189.8, 12.5, now),
    ],
    revision: 0,
  }
}

// 5 小时窗 12 个窗口、峰值 8..52;7 天窗 5 个窗口、峰值 20..92,全部超阈值。
// 当前窗口内另给密集采样,供 forecastQuota 计算当前速率(它只认当前窗口内的点)
function quotaHistory(now, percentOnly = false) {
  const points5h = []
  const points7d = []
  const value = (usedTenths) => percentOnly ? usedTenths / 10 : 1000 - usedTenths
  // 当前 5 小时窗口:resetAt 为 now+1h,故窗口起点是 now-4h;利用率 0→16% 线性爬升
  const current5hStart = now - 5 * HOUR
  for (let step = 0; step <= 30; step += 1) {
    const at = current5hStart + step * 10 * MINUTE
    if (at > now) break
    points5h.push({ t: at, v: value(Math.round((step / 30) * 160)) })
  }
  // 历史窗口(供窗口均值):当前窗口之前回推,每个窗口一个峰值,峰值逐窗抬升
  for (let index = 0; index < 11; index += 1) {
    const peakAt = current5hStart - (index + 1) * 5 * HOUR + (5 * HOUR - 10 * MINUTE)
    points5h.push({ t: peakAt - 10 * MINUTE, v: value(0) })
    points5h.push({ t: peakAt, v: value((8 + index * 4) * 10) })
  }
  // 当前 7 天窗口:resetAt 为 now+3d,窗口起点是 now-4d
  const current7dStart = now - 4 * DAY
  for (let step = 0; step <= 20; step += 1) {
    const at = current7dStart + step * 5 * HOUR
    if (at > now) break
    points7d.push({ t: at, v: value(Math.round((step / 20) * 360)) })
  }
  for (let index = 0; index < 4; index += 1) {
    const peakAt = current7dStart - (index + 1) * 7 * DAY + (7 * DAY - HOUR)
    points7d.push({ t: peakAt - HOUR, v: value(0) })
    points7d.push({ t: peakAt, v: value((20 + index * 18) * 10) })
  }
  return {
    'acct-q:5h': { granularity: '10m', points: points5h },
    'acct-q:7d': { granularity: '1h', points: points7d },
  }
}

// 余额 7 天缓慢下降,负向差额累加后可产出"余额约可用 N 天";多币种各自成序列。
// 最近 24 小时使用 10 分钟原始点,更早使用 1 小时聚合点,覆盖混合精度趋势展示。
function balanceHistory(now) {
  const sequences = {}
  const rawStep = 10 * MINUTE
  const rawWindow = 24 * HOUR
  const historyWindow = 7 * DAY
  const declinePerHour = 0.15
  for (const [id, base, usdBase] of [['acct-b', 6600, 0.01], ['acct-b2', 2215, 12.5]]) {
    const cny = []
    const usd = []
    const jpy = []
    const valueAt = (t) => base - ((t - (now - historyWindow)) / HOUR) * declinePerHour
    for (let t = now - historyWindow; t < now - rawWindow; t += HOUR) {
      cny.push({ t, v: valueAt(t), n: 6 })
      usd.push({ t, v: usdBase, n: 6 })
      jpy.push({ t, v: 0, n: 6 })
    }
    for (let t = now - rawWindow; t <= now; t += rawStep) {
      cny.push({ t, v: valueAt(t) })
      usd.push({ t, v: usdBase })
      jpy.push({ t, v: 0 })
    }
    sequences[id + ':balance:CNY'] = { granularity: '1h', points: cny }
    sequences[id + ':balance:USD'] = { granularity: '1h', points: usd }
    sequences[id + ':balance:JPY'] = { granularity: '1h', points: jpy }
  }
  return sequences
}

const ENTRY = `
import React from 'react'
import { createRoot } from 'react-dom/client'
import { commonToolsStub, createLoaderStub } from './stub.js'

// 桩必须在 client.js 求值前就位,因此把 client 源码作为文本注入到函数里执行,
// 避免打包期 import 提升导致 loader 尚未定义
import clientSourceText from './client-text.js'

const modules = {
  react: React,
  '@mzzfzy/dsh-common-tools/client': commonToolsStub,
  '@mzzsfy/dsh-common-tools/client': commonToolsStub,
}

let plugin = null
window.__ModuleLoader__ = createLoaderStub(
  (name) => {
    if (!(name in modules)) throw new Error('stub runtime: 未提供的模块 ' + name)
    return modules[name]
  },
  (exported) => { plugin = exported },
)

new Function('window', 'document', clientSourceText)(window, document)

let captured = null
const ctx = {
  slots: {
    inject(_name, callback) { if (typeof callback === 'function') callback() },
    register(_meta, render) { captured = render },
  },
  effect(fn) { try { fn() } catch (error) { void error } },
  get() { return undefined },
}

plugin.apply(ctx)
if (captured === null) {
  document.body.insertAdjacentHTML('beforeend', '<p>visual-host: 未捕获到注册组件</p>')
} else {
  // register 的 render 参数返回的是已构造好的元素(内部写成 h(UsagePanelApp)),不是组件
  const element = captured()
  // React 会吞掉渲染期异常,用 ErrorBoundary 把真实错误显示出来
  class Boundary extends React.Component {
    constructor(props) { super(props); this.state = { error: null } }
    static getDerivedStateFromError(error) { return { error } }
    render() {
      if (this.state.error) {
        return React.createElement('pre', { id: 'render-error' },
          String(this.state.error && this.state.error.stack || this.state.error))
      }
      return this.props.children
    }
  }
  createRoot(document.getElementById('root')).render(
    React.createElement(Boundary, null, element),
  )
  window.__visualHostReady = true
}
`

const STUB = `
import React from 'react'

export const commonToolsStub = {
  toast: { show() {} },
  setupCommonTools() {
    return { subscribe() { return () => {} }, publish() {} }
  },
  // Tooltip:真实实现走 portal,这里用最简单的绝对定位还原悬浮内容,足以观察布局
  Tooltip(props) {
    const anchor = props.anchor
    if (!anchor) return null
    const style = {
      position: 'absolute', zIndex: 30,
      left: Math.round(anchor.left) + 'px',
      top: Math.round(anchor.top + anchor.height + 6) + 'px',
      background: '#1a1a1a', color: '#fff', borderRadius: '6px',
      padding: '6px 10px', fontSize: '12px', lineHeight: '18px',
      maxWidth: '360px', pointerEvents: 'none',
    }
    return <div style={style}>{props.children}</div>
  },
  createSnapshotRefresh() {
    return { subscribe() { return () => {} }, refresh() {} }
  },
}

export function createLoaderStub(requireFn, onLoad) {
  return {
    load(definition) {
      const exported = definition.factory(requireFn)
      onLoad(exported)
    },
  }
}
`

const PAGE = (width) => `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>usage-panel visual host</title>
<style>
  :root {
    --dsw-alias-brand-primary:#2b6cf5; --dsw-alias-button-primary-hover:#1c56d1;
    --dsw-alias-state-success-primary:#22c55e; --dsw-alias-state-warn-primary:#f59e0b;
    --dsw-alias-state-error-primary:#dc2626; --dsw-alias-state-business-primary:#2b6cf5;
    --dsw-alias-label-primary:#1a1a1a; --dsw-alias-label-secondary:#5c5c5c; --dsw-alias-label-tertiary:#9a9a9a;
    --dsw-alias-bg-layer-1:#fff; --dsw-alias-bg-layer-2:#fafafa; --dsw-alias-bg-module-platform:#f0f0f0;
    --dsw-alias-bg-skeleton:#eee; --dsw-alias-border-l2:#e2e2e2; --dsw-alias-border-l3:#c9c9c9;
    --dsw-alias-interactive-bg-hover:#f2f2f2; --dsw-alias-interactive-bg-hover-danger:#fdeaea;
    --dsw-radius-sm:4px; --dsw-radius-md:8px; --dsw-radius-lg:12px;
  }
  body { margin:0; padding:24px; background:#fff; box-sizing:border-box;
    font-family:system-ui,-apple-system,"Segoe UI",sans-serif; width:${width}px; }
</style></head>
<body>
<div id="root"></div>
<script type="module" src="/bundle.js"></script>
</body></html>`

function argument(name, fallback) {
  const index = process.argv.indexOf('--' + name)
  return index >= 0 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : fallback
}

async function buildBundle() {
  const workDir = await mkdtemp(join(tmpdir(), 'usage-panel-visual-'))
  await writeFile(join(workDir, 'entry.js'), ENTRY)
  await writeFile(join(workDir, 'stub.js'), STUB)
  // client.js 以文本模块交付:保证桩先就位,且不经过 import 提升
  const clientText = await readFile(join(packageRoot, 'src', 'client.js'), 'utf8')
  await writeFile(
    join(workDir, 'client-text.js'),
    'export default ' + JSON.stringify(clientText) + '\n',
  )
  const esbuild = await import(pathToFileURL(join(depsRoot, 'esbuild', 'lib', 'main.js')).href)
  const result = await esbuild.build({
    entryPoints: [join(workDir, 'entry.js')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    jsx: 'transform',
    loader: { '.js': 'jsx' },
    define: { 'process.env.NODE_ENV': '"development"' },
    nodePaths: [depsRoot],
    logLevel: 'silent',
  })
  return { code: result.outputFiles[0].text, workDir }
}

const port = Number(argument('port', '0'))
const width = Number(argument('width', '760'))
const fixtureName = argument('fixture', 'quota')
let notifyConfig = fixtureName === 'balance'
  ? { enabled: true, quotaThresholdPct: 90, balanceThreshold: 6578, quotaSlope10mPct: null, quotaSlope1hPct: null, balanceSlope10m: null, balanceSlope1h: null, resetNotice: true, toast: true, imTargets: [], webhookConfigured: false }
  : { enabled: true, quotaThresholdPct: 90, balanceThreshold: 20, quotaSlope10mPct: null, quotaSlope1hPct: null, balanceSlope10m: null, balanceSlope1h: null, resetNotice: true, toast: true, imTargets: [], webhookConfigured: false }
// 账号保存模拟:记录已提交的整表与修订号,后续读取按新顺序返回
let savedAccounts = null
let accountsRevision = 0

const { code: bundleCode, workDir } = await buildBundle()

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const now = Date.now()
  if (url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(PAGE(width))
    return
  }
  if (url.pathname === '/bundle.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
    res.end(bundleCode)
    return
  }
  if (url.pathname === '/api/usage-panel/accounts') {
    if (req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += String(chunk)
      let patch = null
      try {
        patch = JSON.parse(body || '{}')
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: '请求体须为 JSON' }))
        return
      }
      if (!patch || !Array.isArray(patch.accounts)) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'accounts 必须是数组' }))
        return
      }
      if (typeof patch.revision === 'number' && patch.revision !== accountsRevision) {
        res.writeHead(409, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: '配置已被其他窗口修改,请刷新后重试', revision: accountsRevision }))
        return
      }
      savedAccounts = patch.accounts
      accountsRevision += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, accounts: savedAccounts, revision: accountsRevision }))
      return
    }
    if (savedAccounts !== null) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ accounts: savedAccounts, revision: accountsRevision }))
      return
    }
    const payload = fixtureName === 'balance'
      ? balanceFixture(now)
      : fixtureName === 'plan'
        ? planFixture(now)
        : quotaFixture(now)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(payload))
    return
  }
  if (url.pathname === '/api/usage-panel/history') {
    const sequences = fixtureName === 'balance'
      ? balanceHistory(now)
      : fixtureName === 'plan'
        ? quotaHistory(now, true)
        : quotaHistory(now)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ sequences }))
    return
  }
  if (url.pathname === '/api/usage-panel/settings') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ settings: {} }))
    return
  }
  if (url.pathname === '/api/usage-panel/notify-config') {
    if (req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += String(chunk)
      let patch = {}
      try {
        patch = JSON.parse(body || '{}')
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: '请求体须为 JSON' }))
        return
      }
      for (const [key, value] of Object.entries(patch)) {
        if ((key.startsWith('quotaSlope') || key.startsWith('balanceSlope'))
          && value !== null && !(typeof value === 'number' && Number.isFinite(value) && value > 0)) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: key + ' 须为正数或 null' }))
          return
        }
        notifyConfig = { ...notifyConfig, [key]: value }
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, notify: notifyConfig }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ notify: notifyConfig, imAvailable: false }))
    return
  }
  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: 'not found' }))
})

server.listen(port, '127.0.0.1', () => {
  const actual = server.address().port
  process.stdout.write('visual-host http://127.0.0.1:' + actual + '/?fixture=' + fixtureName + '\n')
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    server.close()
    await rm(workDir, { recursive: true, force: true })
    process.exit(0)
  })
}
