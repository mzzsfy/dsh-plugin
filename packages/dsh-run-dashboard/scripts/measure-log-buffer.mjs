// T1 真实测量:持续输出的实例在超过 256 KiB 后,内存缓冲是否停在容量附近。
// 走真实链路:createRegistry -> runner.start -> 真 PTY(宿主 subprocess)? 这里用真 child 进程替身,
// 因为测量目标是"输出管道的字节流与缓冲裁剪",不是 PTY 本身。
// 测量点全部取自 registry.readPage 与 run.logOffset,即协议面看到的数字。
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createRegistry } from '../src/lib/registry.mjs'
import { DEFAULT_LOG_BUFFER_BYTES, MAX_LOG_BUFFER_BYTES, MIN_LOG_BUFFER_BYTES } from '../src/lib/output.mjs'

const quiet = { warn() {}, info() {}, error() {} }
const LINE_BYTES = 1024
const TOTAL_LINES = 600

// 假宿主 subprocess:用真进程持续吐固定长度的行,句柄形状与宿主 spawnTerminal 一致
function realProcessCtx() {
  const script = `
    const line = 'R'.repeat(${LINE_BYTES - 2});
    let n = 0;
    const timer = setInterval(() => {
      if (n >= ${TOTAL_LINES}) { clearInterval(timer); process.exit(0); }
      process.stdout.write(line + '\\r\\n');
      n += 1;
    }, 1);
  `
  return {
    get: (name) => (name !== 'subprocess' ? undefined : {
      async spawnTerminal() {
        const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
        let resolveDone
        const done = new Promise((resolve) => { resolveDone = resolve })
        // 宿主句柄:output 是 EventEmitter 风格的 on('data'),done 在退出时 resolve
        const handle = {
          pid: child.pid,
          done,
          output: { on: (event, listener) => { if (event === 'data') child.stdout.on('data', listener) } },
          async signalForeground() { return 0 },
          async inspectForeground() { return { processGroupId: 0, inputWaiting: false } },
          async terminate() { child.kill() },
        }
        child.on('exit', (code, signal) => resolveDone({ exitCode: code, signal: signal ?? null }))
        child.on('error', () => resolveDone({ exitCode: null, signal: null }))
        return handle
      },
    }),
  }
}

const mb = (value) => `${(value / 1024).toFixed(1)} KiB`

async function measure({ label, logBufferBytes }) {
  const dataDir = await mkdtemp(join(tmpdir(), 'rd-measure-'))
  const ctx = realProcessCtx()
  const registry = createRegistry({ ctx, dataDir, logger: quiet, ...(logBufferBytes === undefined ? {} : { logBufferBytes }) })
  try {
    const started = await registry.startRun({ config: { id: 'spew' }, spec: { command: process.execPath, args: ['-e', ''] }, cwd: process.cwd(), env: {} })
    if (started.error !== undefined) throw new Error(JSON.stringify(started.error))
    const runId = started.run.id

    // 等到进程退出并完成结算(所有输出都进了缓冲)
    const deadline = Date.now() + 30000
    for (;;) {
      const run = registry.get(runId)
      if (run?.state === 'stopped' || run?.state === 'failed') break
      if (Date.now() > deadline) throw new Error(`等不到结算, 当前 ${run?.state}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }

    const run = registry.get(runId)
    // 从游标 0 读整窗:readPage 是协议面唯一读取入口
    const page = registry.readPage(runId, 0)
    const pageBytes = Buffer.byteLength(page.text, 'utf8')
    const windowStart = run.logOffset - pageBytes
    const lines = page.text.split('\r\n').filter((line) => line !== '')

    // 最新可读:页尾必须是缓冲末尾,且末尾内容与总偏移对齐
    const tailReadable = page.nextOffset === run.logOffset
    // 最旧被丢:窗口起点 > 0 且 lossy 为真
    const oldestDropped = windowStart > 0 && page.lossy === true
    // since 续读:用窗口内某个中间游标续读,拼接结果必须与整窗尾部一致且不错位
    const midCursor = windowStart + Math.floor(pageBytes / 2)
    const tailPage = registry.readPage(runId, midCursor)
    const tailText = tailPage.text
    const stitched = page.text.endsWith(tailText)
    const tailFromAligned = tailPage.nextOffset === run.logOffset
    // 丢旧之后再从更早的旧游标读:不能给出窗口之前的行
    const stalePage = registry.readPage(runId, 0)

    return {
      label,
      capacity: logBufferBytes ?? DEFAULT_LOG_BUFFER_BYTES,
      totalBytes: run.logOffset,
      retainedPageBytes: pageBytes,
      windowStart,
      lossy: page.lossy,
      linesInWindow: lines.length,
      lineBytes: lines.length > 0 ? Buffer.byteLength(`${lines[0]}\r\n`, 'utf8') : 0,
      tailReadable,
      oldestDropped,
      sinceStitchOk: stitched,
      sinceTailAligned: tailFromAligned,
      staleReReadFrom: stalePage.from,
      staleReReadLossy: stalePage.lossy,
      bufferBytesField: registry.get(runId) === undefined ? null : undefined,
    }
  } finally {
    await registry.dispose()
    await rm(dataDir, { recursive: true, force: true })
  }
}

const defaultRun = await measure({ label: '默认容量(未传 logBufferBytes)' })
const smallRun = await measure({ label: '注入容量 16 KiB', logBufferBytes: MIN_LOG_BUFFER_BYTES })
const bigRun = await measure({ label: '注入容量 1 MiB', logBufferBytes: 1024 * 1024 })

const report = { defaultRun, smallRun, bigRun }
console.log(JSON.stringify(report, null, 2))

const fail = []
if (defaultRun.capacity !== 256 * 1024) fail.push(`默认容量不是 256 KiB: ${defaultRun.capacity}`)
if (!defaultRun.oldestDropped) fail.push('默认容量下最旧日志没有被丢')
if (!defaultRun.tailReadable) fail.push('默认容量下最新日志不可读')
if (defaultRun.retainedPageBytes > defaultRun.capacity) fail.push(`默认容量下驻留 ${defaultRun.retainedPageBytes} 超过容量`)
if (!defaultRun.sinceStitchOk || !defaultRun.sinceTailAligned) fail.push('since 续读拼接不对齐')
if (!smallRun.oldestDropped) fail.push('小容量下最旧日志没有被丢')
if (smallRun.retainedPageBytes > smallRun.capacity) fail.push(`小容量下驻留 ${smallRun.retainedPageBytes} 超过容量`)
if (bigRun.retainedPageBytes > bigRun.capacity) fail.push(`大容量下驻留 ${bigRun.retainedPageBytes} 超过容量`)
// 大容量应当装下全部输出(600 行 x 1024 字节 = 600 KiB < 1 MiB),不该丢
if (bigRun.lossy) fail.push('1 MiB 容量下不该丢日志')

console.log('\n==== 判定 ====')
console.log(fail.length === 0 ? '全部通过' : `失败 ${fail.length} 项:\n- ${fail.join('\n- ')}`)
console.log('总输出 =', mb(defaultRun.totalBytes), '/ 默认容量 =', mb(defaultRun.capacity), '/ 驻留 =', mb(defaultRun.retainedPageBytes))
process.exitCode = fail.length === 0 ? 0 : 1
