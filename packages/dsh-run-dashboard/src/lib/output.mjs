// 运行输出的双份载体:
//   内存环形缓冲 —— 最近 N 行,每行带绝对字节 offset,SSE 断线后按游标续传;
//   全量落盘   —— `<dataDir>/runs/<runId>.log`,按字节追加。
// offset 一律是 UTF-8 字节坐标(与落盘文件对齐),行内截断不会让后续游标错位。
import { mkdir, open, rm } from 'node:fs/promises'
import { join } from 'node:path'

export const DEFAULT_TAIL_LINES = 2000
export const READ_CHUNK_BYTES = 256 * 1024

// 16 色(30-37 前景、40-47 背景、90-107 亮色)与 256 色(38;5;n / 48;5;n)按规范序列剥离。
// TODO: truecolor(38;2;r;g;b)不在本函数范围,遇到时由下面的兜底规则按整个 CSI 序列剥掉参数。
const ANSI_16 = /\u001B\[(?:0|1|2|3|4|5|7|8|9|21|22|23|24|25|27|28|29|3[0-7]|4[0-7]|9[0-7]|10[0-7])(?:;(?:0|1|2|3|4|5|7|8|9|2[1-5]|2[7-9]|3[0-7]|4[0-7]|9[0-7]|10[0-7]))*m/gu
const ANSI_256 = /\u001B\[(?:38|48);5;\d{1,3}m/gu
// 其余 CSI(光标、清行、光标形态)与 OSC(标题、超链接)序列
const ANSI_CSI = /\u001B\[[0-?]*[ -/]*[@-~]/gu
const ANSI_OSC = /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/gu

export function stripAnsi(text) {
  return String(text).replace(ANSI_OSC, '').replace(ANSI_16, '').replace(ANSI_256, '').replace(ANSI_CSI, '')
}

// PTY 换行是 CRLF;ConPTY 的重绘还会单独发 \r。统一按 \r\n / \n / \r 切行。
const LINE_BREAKS = new Set(['\r\n', '\n', '\r'])

/**
 * 一个 run 的输出缓冲。
 * @param options - `{ runId, dataDir?, tailLines? }`;dataDir 为空时只保留内存侧
 */
export function createOutputBuffer({ runId, dataDir = null, tailLines = DEFAULT_TAIL_LINES } = {}) {
  const capacity = Number.isInteger(tailLines) && tailLines > 0 ? tailLines : DEFAULT_TAIL_LINES
  const lines = []
  const listeners = new Set()
  let offset = 0
  let pending = ''
  let file = null
  let handle = null
  let queue = Promise.resolve()
  let closed = false
  let droppedLines = 0

  const emit = () => {
    for (const listener of listeners) listener({ offset, droppedLines })
  }

  // offset 是落盘字节位置(含 ANSI),与文件严格对齐。
  // 每行同时留两份文本:raw 是原样(游标据此才能与字节严格相等),text 是剥离后的渲染结果。
  const pushLine = (text) => {
    offset += Buffer.byteLength(`${text}\r\n`, 'utf8')
    lines.push({ offset, text: stripAnsi(text), raw: text })
    if (lines.length > capacity) {
      lines.shift()
      droppedLines += 1
    }
  }

  const write = (chunk) => {
    if (closed) return
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
    if (text === '') return
    let start = 0
    let index = 0
    while (index < text.length) {
      const char = text[index]
      if (char !== '\r' && char !== '\n') {
        index += 1
        continue
      }
      const pair = text.slice(index, index + 2)
      const width = LINE_BREAKS.has(pair) ? pair.length : 1
      pushLine(pending + text.slice(start, index))
      pending = ''
      index += width
      start = index
    }
    pending += text.slice(start)
    if (handle !== null) {
      const sink = handle
      queue = queue.then(() => sink.write(text))
    }
    emit()
  }

  // 结算时把最后一段(没有换行结尾)也当成一行,再把队列排空
  const flush = () => {
    if (pending !== '') {
      pushLine(pending)
      pending = ''
      emit()
    }
    closed = true
    return queue
  }

  const openSink = async () => {
    if (dataDir === null || handle !== null) return file
    const directory = join(dataDir, 'runs')
    await mkdir(directory, { recursive: true })
    file = join(directory, `${runId.replace(/[#]/gu, '_')}.log`)
    handle = await open(file, 'a')
    return file
  }

  // 按字节游标取增量;游标落在保留窗口之前时 lossy=true,调用方据此补一句"曾有截断"
  const readFrom = (fromByte = 0) => {
    const cursor = Number.isFinite(fromByte) ? Math.max(0, Math.floor(fromByte)) : 0
    const retained = lines.filter((line) => line.offset > cursor)
    // 只有真的丢过行、且游标早于窗口里最旧一行的起点,才算断档
    const retainedHead = lines.length > 0 ? lines[0].offset - Buffer.byteLength('\r\n', 'utf8') : offset
    const lossy = droppedLines > 0 && cursor < retainedHead
    const nextOffset = retained.length > 0 ? retained[retained.length - 1].offset : Math.max(cursor, offset)
    return { lines: retained, nextOffset, lossy, droppedLines }
  }

  // 按绝对字节取纯文本增量:SSE 的 since 只在一个坐标系统里走(字节),不用换算行号
  const readTextFrom = (fromByte = 0) => {
    const slice = readFrom(fromByte)
    return { ...slice, text: slice.lines.map((line) => `${line.text}\n`).join('') }
  }

  return {
    runId,
    get offset() { return offset },
    get file() { return file },
    get closed() { return closed },
    get tailLines() { return lines },
    write,
    flush,
    openSink,
    readFrom,
    readTextFrom,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    async close() {
      await flush()
      listeners.clear()
      if (handle !== null) {
        const closing = handle
        handle = null
        await queue
        await closing.close()
      }
    },
    async remove() {
      await flush()
      listeners.clear()
      const closing = handle
      handle = null
      if (closing !== null) {
        await queue
        await closing.close()
      }
      if (file !== null) await rm(file, { force: true })
    },
  }
}

// 读全量落盘的尾部:进程重启后按 runId 回看历史用
export async function readLogTail(file, maxLines = DEFAULT_TAIL_LINES) {
  const source = await open(file, 'r')
  try {
    const { size } = await source.stat()
    const window = Math.min(size, maxLines * READ_CHUNK_BYTES)
    const buffer = Buffer.alloc(window)
    await source.read(buffer, 0, window, size - window)
    const text = buffer.toString('utf8')
    const normalized = window === size ? text : text.slice(text.indexOf('\n') + 1)
    return { lines: normalized.split(/\r?\n/u).filter((line) => line !== '').slice(-maxLines), size }
  } finally {
    await source.close()
  }
}
