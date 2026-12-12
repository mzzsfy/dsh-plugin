// 板块云图: 新浪行业板块一次返回全部板块, 字段是逗号分隔的定长表, 名称是 GBK
import test from 'node:test'
import assert from 'node:assert/strict'
import { sina } from '../src/providers/sina.mjs'

// 真实响应形状: 一个 var 赋值, 值是以板块代码为键的对象, 每项是逗号分隔的字符串
const BODY = 'var S_Finance_bankuai_sinaindustry = {"new_blhy":"new_blhy,玻璃行业,19,12.47,-0.21,-1.70,311961172,4731318041,sz002571,0.937,9.690,0.090,南玻A","new_cbzz":"new_cbzz,船舶制造,8,13.32,0.07,0.56,155267949,3442780845,sh600150,2.003,36.6,0.72,中国船舶"}'
// 真实响应是 GBK: 夹具必须按 GBK 编码, 用 UTF-8 编码测不出解码是否正确
const gbk = text => {
  const out = []
  for (const ch of text) {
    const code = ch.codePointAt(0)
    // 夹具只需要 GBK 双字节覆盖: ASCII 直通, 其余按 GBK 双字节反查
    if (code < 0x80) { out.push(code); continue }
    const bytes = GBK_TABLE.get(ch)
    if (!bytes) throw new Error(`夹具缺 GBK 映射: ${ch}`)
    out.push(bytes >> 8, bytes & 0xff)
  }
  return Uint8Array.from(out)
}
// 只覆盖夹具用到的字: 从真实响应里取出这些字的 GBK 字节太绕, 直接用已知码位
const GBK_TABLE = new Map(Object.entries({ 玻: 0xB2A3, 璃: 0xC1A7, 行: 0xD0D0, 业: 0xD2B5, 船: 0xB4AC, 舶: 0xB2B0, 制: 0xD6C6, 造: 0xD4EC, 坏: 0xBBB5, 的: 0xB5C4, 好: 0xBAC3, 南: 0xC4CF, 中: 0xD6D0, 国: 0xB9FA, 平: 0xC6BD, 安: 0xB0B2, A: 0x41 }))
const ctxWith = body => ({ fetch: async () => ({ ok: true, arrayBuffer: async () => gbk(body) }), now: () => 1793890000000, signal: new AbortController().signal })

test('SB01 板块按涨跌幅解析, 名称与代码来自同一行', async () => {
  const result = await sina.flow({ market: 'XSHG', providerInstanceId: 'sn' }, ctxWith(BODY))
  assert.equal(result.items.length, 2, '两个板块')
  const glass = result.items.find(i => i.code === 'new_blhy')
  assert.equal(glass.name, '玻璃行业')
  assert.equal(glass.changePct, -1.7, '取真实涨跌幅字段')
  assert.equal(glass.count, 19, '成分股数')
  assert.equal(result.items.find(i => i.code === 'new_cbzz').changePct, 0.56)
})

test('SB02 涨跌幅缺失或非数字的板块被丢弃, 不编造 0', async () => {
  // 0 是"平盘", 与"这个字段没给"是两件事: 后者若当成 0 会在云图里画出一个假的平静板块
  const body = 'var S_Finance_bankuai_sinaindustry = {"a":"a,坏的,10,1,0,,1,1,x,0,0,0,x","b":"b,好的,10,1,0,0.5,1,1,x,0,0,0,x"}'
  const result = await sina.flow({ market: 'XSHG', providerInstanceId: 'sn' }, ctxWith(body))
  assert.deepEqual(result.items.map(i => i.code), ['b'])
})

test('SB03 只服务沪深, 其他市场明确拒绝而不是回空表', async () => {
  await assert.rejects(() => sina.flow({ market: 'XNAS', providerInstanceId: 'sn' }, ctxWith(BODY)), /不支持|市场/)
})

test('SB04 响应结构不对时按来源异常报错', async () => {
  await assert.rejects(() => sina.flow({ market: 'XSHG', providerInstanceId: 'sn' }, ctxWith('<html>blocked</html>')), /板块/)
})

test('SB05 成分股数缺失时置 null, 不退成 0', async () => {
  // 0 只成分股的板块不存在, 把它当成真实的 0 会让云图面积算出下限
  const body = 'var S_Finance_bankuai_sinaindustry = {\"a\":\"a,玻璃行业,,1,0,1.5,1,1,x,0,0,0,x\"}'
  const result = await sina.flow({ market: 'XSHG', providerInstanceId: 'sn' }, ctxWith(body))
  assert.equal(result.items[0].count, null)
})

test('SB06 请求显式禁止跟随重定向', async () => {
  // 免凭据公开端点跟随跳转可能拿到非预期内容; 与同文件其余三个请求保持一致
  let seen = null
  const ctx = { fetch: async (url, init) => { seen = init; return { ok: true, arrayBuffer: async () => gbk('var S_Finance_bankuai_sinaindustry = {}') } }, now: () => 1, signal: new AbortController().signal }
  await sina.flow({ market: 'XSHG', providerInstanceId: 'sn' }, ctx)
  assert.equal(seen.redirect, 'error')
})

// 真云图要有个股: 板块接口只给汇总, 双层嵌套必须再拉一次成分股
test('SB07 拉板块成分股, 带出市值与涨跌幅', async () => {
  const { sina } = await import('../src/providers/sina.mjs')
  const calls = []
  const ctx = {
    signal: undefined,
    fetch: async url => {
      calls.push(url)
      const rows = [{ symbol: 'sh600176', code: '600176', name: '中国巨石', trade: '28.130', changepercent: 0.52, mktcap: 1066000, nmc: 1066000, amount: 293880000 }]
      return { ok: true, status: 200, text: async () => JSON.stringify(rows), json: async () => rows, arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(rows)).buffer }
    },
  }
  const out = await sina.members({ sector: 'new_blhy', market: 'XSHG' }, ctx)
  assert.match(calls[0], /node=new_blhy/, '按板块 key 取成分股')
  assert.deepEqual(out.items.map(item => item.name), ['中国巨石'])
  assert.equal(out.items[0].marketCap, 1066000)
  assert.equal(out.items[0].changePct, 0.52)
})
