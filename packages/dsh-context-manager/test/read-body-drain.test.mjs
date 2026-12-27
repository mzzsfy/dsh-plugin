// 请求体超限后必须丢弃剩余字节,否则 keep-alive 连接上的下一请求无法被解析。
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

const indexModule = await import('../src/index.js').catch((error) => {
  const missingPeer = error && error.code === 'ERR_MODULE_NOT_FOUND' && error.message.includes("'@deepseek-ai/")
  if (missingPeer) return error
  throw error
})
const readBody = indexModule.readBody
const skip = typeof readBody === 'function' ? false : 'peer 依赖未安装,请求体测试跳过'

const BODY_MAX_BYTES = 64 * 1024

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}

function collect(res) {
  return new Promise((resolve, reject) => {
    const chunks = []
    res.on('data', (chunk) => chunks.push(chunk))
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }))
    res.on('error', reject)
  })
}

test('请求体超限后同一 keep-alive 连接的下一请求仍可完成', { skip, timeout: 10_000 }, async (t) => {
  const server = http.createServer(async (req, res) => {
    try {
      const body = await readBody(req)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, bytes: Buffer.byteLength(body) }))
    } catch (error) {
      res.writeHead(error.statusCode ?? 400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: error.message }))
    }
  })
  const port = await listen(server)
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
  t.after(() => agent.destroy())

  // 第一个请求不一次发完:先让服务端读体越过上限并回 413,再发送剩余字节。
  const first = http.request({
    host: '127.0.0.1', port, path: '/', method: 'POST', agent,
    headers: { 'content-type': 'application/json' },
  })
  first.on('error', () => {})
  first.write('x'.repeat(BODY_MAX_BYTES))
  first.write('y')
  const firstResponse = await new Promise((resolve, reject) => {
    first.once('response', resolve)
    first.once('error', reject)
  })
  const firstBody = await collect(firstResponse)
  assert.equal(firstBody.status, 413)
  first.write('z'.repeat(BODY_MAX_BYTES))
  await new Promise((resolve) => {
    first.once('finish', resolve)
    first.end()
  })

  const second = http.request({
    host: '127.0.0.1', port, path: '/', method: 'POST', agent,
    headers: { 'content-type': 'application/json', 'content-length': 11 },
  })
  second.setTimeout(3_000, () => second.destroy(new Error('keep-alive 下一请求超时')))
  second.on('error', () => {})
  second.end('{"ok":true}')
  const secondResponse = await new Promise((resolve, reject) => {
    second.once('response', resolve)
    second.once('error', reject)
    second.once('timeout', () => reject(new Error('keep-alive 下一请求超时')))
  })
  const secondBody = await collect(secondResponse)
  assert.equal(secondBody.status, 200)
  assert.equal(JSON.parse(secondBody.body).bytes, Buffer.byteLength('{"ok":true}'))
  assert.equal(second.reusedSocket, true, '413 后连接应保持可复用')
})
