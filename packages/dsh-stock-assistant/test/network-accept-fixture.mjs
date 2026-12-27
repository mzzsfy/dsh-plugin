// 独立的进程内宿主接口夹具：真插件、真共享总线与真东财适配器，只有宿主服务和行情内容是夹具。
import assert from 'node:assert/strict'
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { setupCommonTools } from '@mzzsfy/dsh-common-tools/host'
import { apply } from '../src/index.js'
import { makeSecurity, marketStateOf } from '../src/market-model.mjs'
import { memoryStorage, provider, route } from './helpers.mjs'

export const STOCK = '@mzzsfy/dsh-stock-assistant', PEER = 'fixture-peer'
const name = '网络验收标的', code = '600519'
// 休市报价须归属最近收盘日,否则跨自然日会被判过期并触发补拉
const quoteAt = () => {
  const phase = marketStateOf('XSHG', Date.now())
  if ((phase.state === 'closed' || phase.state === 'preopen') && phase.lastCloseDate) return Math.floor(Date.parse(`${phase.lastCloseDate}T15:00:00+08:00`) / 1000)
  return Math.floor(Date.now() / 1000)
}
const clientAssets = async () => {
  const react = await build({ stdin: { contents: `import React from 'react'; import * as dom from 'react-dom/client'; window.modules={react:React,'react-dom/client':dom}`, resolveDir: fileURLToPath(new URL('..', import.meta.url)) }, bundle: true, write: false, format: 'iife' })
  const setup = `const stop = [], ctx = {fiber:{entry:{options:{name:${JSON.stringify(STOCK)}}}}, effect(fn){const off = fn();stop.push(off);return off}, layout:{panelInfo:{getSnapshot:()=>({activePanelId:'stock-assistant'}),subscribe:()=>()=>{}}}, slots:{inject(_,fn){return fn()},register(opts,render){if(opts.name==='main')root.render(render());return ()=>{}}}};
  const root=modules['react-dom/client'].createRoot(document.querySelector('main'));
  modules[${JSON.stringify(STOCK)}].apply(ctx);
  modules['@mzzsfy/dsh-common-tools'].setupCommonTools({...ctx,fiber:{entry:{options:{name:${JSON.stringify(PEER)}}}}}).subscribe(()=>{});
  window.unmountFixture=()=>{root.unmount();for(const off of stop.reverse())off?.()}`
  const html = `<!doctype html><meta charset=utf-8><style>html,body,main{height:100%;margin:0}</style><main></main><script src="/react.js"></script><script>window.__ModuleLoader__={load(e){modules[e.id]=e.factory(n=>modules[n]);modules[e.id+'/client']=modules[e.id]}}</script><script src="/common.js"></script><script src="/stock.js"></script><script>${setup}</script>`
  // 判定器是 ESM: 打成一个暴露成全局的 IIFE, 与真实宿主同源同一份实现
  return new Map([['/', ['text/html', html]], ['/react.js', ['application/javascript', react.outputFiles[0].text]], ['/common.js', ['application/javascript', await readFile(new URL('../../dsh-common-tools/src/client.js', import.meta.url))]], ['/stock.js', ['application/javascript', await readFile(new URL('../src/client.js', import.meta.url))]]])
}
let assets
async function listen(server, cleanup) {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  cleanup.push(() => new Promise((resolve, reject) => { server.close(err => err ? reject(err) : resolve()); server.closeAllConnections() }))
  return `http://127.0.0.1:${server.address().port}`
}

export async function networkFixture(t) {
  const cleanup = [], blocked = [], upstream = [], sockets = new Set(), holds = new Map()
  t.after(async () => { for (const gate of holds.values()) gate.resolve(); try { for (const fn of cleanup.reverse()) await fn() } finally { assert.deepEqual(blocked, [], '有请求试图越出夹具') } })
  const content = await (assets ??= clientAssets())
  const fake = await listen(http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fixture.invalid'), kind = url.pathname.slice(1), period = url.searchParams.get('klt')
    const row = { kind, ...(period ? { period } : {}), aborted: false }; upstream.push(row)
    res.on('close', () => { if (!res.writableEnded) row.aborted = true })
    const gate = holds.get(period || kind)
    if (gate) await gate.promise
    if (res.destroyed) return
    const data = kind === 'quotes' ? { diff: [{ f12: code, f13: 1, f14: name, f2: 12.35, f18: 12, f124: quoteAt() }] }
      : kind === 'kline' ? { code, market: 1, dktotal: 1, klines: [`${period === '102' ? '2026-10-23' : '2026-10-20'},12,13,14,11,100,1000`] } : null
    res.writeHead(data ? 200 : 404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ rc: 0, data }))
  }), cleanup)
  const storageDomain = memoryStorage(), root = storageDomain.maps.control.get('root')
  const security = { ...makeSecurity('XSHG', code, name), alias: '', pinned: false, marks: [], tags: [] }
  root.watchlist = { order: [security.id], items: { [security.id]: security } }
  root.preferences.refreshSeconds = 60; root.preferences.floatRefreshSeconds = 30
  root.providers = [{ ...provider('local', 'eastmoney'), credentialRef: null, endpoints: Object.fromEntries(['quotes', 'kline', 'trend', 'list', 'search'].map(key => [key, `${fake}/${key}`])) }]
  root.routes = ['quotes', 'kline'].map(cap => route('local', 'XSHG', cap))
  const nativeFetch = globalThis.fetch
  const guard = t.mock.method(globalThis, 'fetch', (url, opts) => {
    if (new URL(url).origin !== fake) { blocked.push(new URL(url).origin); throw new Error('禁止访问非本次 fake 行情源') }
    return nativeFetch(url, { ...opts, redirect: 'error' })
  })
  cleanup.push(() => guard.mock.restore())
  const routes = new Map(), upgrades = new Map()
  const register = table => definition => { table.set(definition.path, definition); return () => table.delete(definition.path) }
  const ctx = { storageDomain, fiber: { entry: { options: { name: STOCK } } }, webServer: { register: register(routes), registerUpgrade: register(upgrades) }, effect(fn) { const off = fn(); cleanup.push(off); return off }, inject(names, factory) { const off = factory(this); cleanup.push(off); return off }, logger: { warn: msg => console.warn(msg) } }
  await apply(ctx)
  assert.ok(routes.has('/api/stock-assistant/snapshot') && upgrades.has('/api/bus/ws'), '插件路由与共享 WS 必须真正装载')
  const bus = setupCommonTools(ctx)
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://fixture.invalid').pathname
    const match = routes.get(path) || [...routes.values()].find(r => r.kind === 'prefix' && path.startsWith(r.path + '/'))
    if (match) return match.handler(req, res)
    if (!content.has(path)) { res.writeHead(404); res.end(); return }
    const [mime, body] = content.get(path)
    res.writeHead(200, { 'Content-Type': `${mime}; charset=utf-8`, 'Content-Security-Policy': `default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:${server.address().port}; img-src 'self' data:` }); res.end(body)
  })
  server.on('upgrade', (req, socket, head) => {
    const def = upgrades.get(req.url)
    if (!def) return socket.destroy()
    sockets.add(socket); socket.once('close', () => sockets.delete(socket)); def.handler(req, socket, head)
  })
  const origin = await listen(server, cleanup)
  cleanup.push(() => { for (const socket of sockets) socket.destroy() })
  return { origin, upstream, blocked, burst(count) { for (let i = 0; i < count; i++) bus.publish({ type: 'invalidate' }) }, drop() { for (const socket of sockets) socket.destroy() },
    hold(key) { const gate = Promise.withResolvers(); holds.set(key, gate); return () => { holds.delete(key); gate.resolve() } } }
}
