#!/usr/bin/env node
// 兼容性测试调度入口:在宿主上新起一个 worker 会话并投递任务文件
// 用法: node scripts/compat/dispatch.mjs <任务文件> <存档名> [kind]
// 存档名写入 .compat/version-watch/state.json 的 workers 表,worker 完成后由调度会话回收
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

const HOST = 'http://localhost:3080'
const COOKIE = resolve(process.env.TEMP ?? '.', 'dsh-cookie.txt')
const WORKSPACE_ID = '4804224b-8aee-40a5-a16f-6b07e77c650b'
const STATE_FILE = resolve('.compat/version-watch/state.json')

const [taskFile, label, kind = 'test'] = process.argv.slice(2)
if (!taskFile || !label) {
  console.error('用法: node scripts/compat/dispatch.mjs <任务文件> <存档名> [kind]')
  process.exit(2)
}

async function rpc(method, request) {
  const response = await fetch(`${HOST}/api/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: readCookie() },
    body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args: { request } } }),
  })
  const body = await response.json()
  if (!body.result?.ok) throw new Error(`${method} 失败: ${JSON.stringify(body.result?.error ?? body).slice(0, 300)}`)
  return body.result.value
}

function readCookie() {
  return readFileSync(COOKIE, 'utf8')
    .split(/\r?\n/)
    // HttpOnly cookie 行以 # 开头,只跳过注释性表头,其余按 tab 分隔解析
    .filter((line) => line && !/^#\s/.test(line) && !line.startsWith('#Netscape') && !line.startsWith('# https'))
    .map((line) => line.split('\t'))
    .filter((parts) => parts.length >= 7)
    .map((parts) => `${parts[5]}=${parts[6]}`)
    .join('; ')
}

async function main() {
  const text = readFileSync(taskFile, 'utf8')
  const { sessionId } = await rpc('session/create', { workspaceId: WORKSPACE_ID })
  await rpc('session/prompt', {
    requestId: randomUUID(),
    sessionId,
    mode: 'queue',
    content: [{ type: 'text', text }],
    clientTimeZone: 'Asia/Shanghai',
  })
  const record = { sessionId, kind, dispatchedAt: new Date().toISOString(), report: `.compat/version-watch/${label}.md`, task: taskFile }
  if (existsSync(STATE_FILE)) {
    const state = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
    state.workers = { ...state.workers, [label]: record }
    writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  }
  console.log(JSON.stringify(record))
}

main().catch((error) => {
  console.error(error.message)
  process.exit(1)
})
