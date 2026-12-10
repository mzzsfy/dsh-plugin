// 运行输出的双份载体:
//   内存环形缓冲 —— 最近若干 KiB 的输出,每行带绝对字节 offset,SSE 断线后按游标续传;
//   全量落盘   —— `<dataDir>/runs/<runId>.log`,按字节追加。
// offset 一律是 UTF-8 字节坐标(与落盘文件对齐),行内截断不会让后续游标错位。
//
// 缓冲按**字节**限额而不是行数:一条刷屏的服务可以一秒吐出上万行短日志,
// 行数上限既挡不住内存也没法给用户一个可预期的口径。字节口径与落盘文件同一坐标,
// 用户填多少 KiB 就拿到多少 KiB。
import { mkdir, open, rm } from 'node:fs/promises'
import { join } from 'node:path'

export const KIB = 1024
export const MIB = 1024 * KIB
// 缓冲下限:再小就连一次编译输出都装不下,丢日志会让面板失去意义
export const MIN_LOG_BUFFER_BYTES = 16 * KIB
// 缓冲上限:每条 run 都常驻内存,再往上会让多实例直接把宿主拖垮
export const MAX_LOG_BUFFER_BYTES = 16 * MIB
// 每个 run 的内存缓冲默认容量
export const DEFAULT_LOG_BUFFER_BYTES = 256 * KIB
// 单次 REST 分页读取上限(与缓冲容量无关,只是响应体不让一页过大)
export const READ_CHUNK_BYTES = 256 * KIB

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

// 一行的落盘形态:每行都以换行结尾,字节数即游标跨度
const renderedLine = (line) => `${typeof line.raw === 'string' ? line.raw : line.text}\r\n`
const lineBytes = (line) => Buffer.byteLength(renderedLine(line), 'utf8')

/**
 * 一个 run 的输出缓冲。
 * @param options - `{ runId, dataDir?, bufferBytes? }`;dataDir 为空时只保留内存侧。
 *   bufferBytes 是内存侧字节容量,缺省取自调用方注入(registry 从设置读),越界按默认值。
 */
export function createOutputBuffer({ runId, dataDir = null, bufferBytes = DEFAULT_LOG_BUFFER_BYTES } = {}) {
  const capacity = Number.isInteger(bufferBytes) && bufferBytes > 0 ? bufferBytes : DEFAULT_LOG_BUFFER_BYTES
  // 行队列的头指针:丢弃最旧的行只移动 head,不做数组整体搬迁(否则每次裁剪都是 O(n))
  const lines = []
  let head = 0
  let retainedBytes = 0
  const listeners = new Set()
  let offset = 0
  let pending = ''
  let file = null
  let handle = null
  let queue = Promise.resolve()
  let closed = false
  let droppedBytes = 0
  let droppedLines = 0

  const retainedCount = () => lines.length - head

  // 存活行:对外一律给调用方一个不含已丢前缀的视图,零拷贝
  const retainedLines = () => (head === 0 ? lines : lines.slice(head))

  const emit = () => {
    for (const listener of listeners) listener({ offset, droppedLines })
  }

  // 裁掉超出容量的最旧行。一次写入可能涌入多行,所以循环裁到窗口内;
  // 窗口里至多剩一行时停止(最新一行必须保留,哪怕它自己就超过容量)
  const trim = () => {
    while (retainedBytes > capacity && retainedCount() > 1) {
      const dropped = lines[head]
      const size = lineBytes(dropped)
      retainedBytes -= size
      droppedBytes += size
      droppedLines += 1
      lines[head] = undefined
      head += 1
    }
    // 头指针吃掉了大半个数组才整理一次:均摊 O(1),不会出现每次裁剪都整体搬运
    if (head > 0 && head * 2 >= lines.length) {
      lines.splice(0, head)
      head = 0
    }
  }

  // offset 是落盘字节位置(含 ANSI),与文件严格对齐。
  // 每行同时留两份文本:raw 是原样(游标据此才能与字节严格相等),text 是剥离后的渲染结果。
  const pushLine = (text) => {
    const line = { offset: 0, text: stripAnsi(text), raw: text }
    const size = lineBytes(line)
    offset += size
    line.offset = offset
    lines.push(line)
    retainedBytes += size
    trim()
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
    const window = retainedLines()
    const retained = window.filter((line) => line.offset > cursor)
    // 只有真的丢过行、且游标早于窗口里最旧一行的起点,才算断档
    const retainedHead = window.length > 0 ? window[0].offset - lineBytes(window[0]) : offset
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
    // 内存侧当前驻留的字节数:只统计仍在窗口里的行,不含已丢前缀与未成行的半行
    get retainedBytes() { return retainedBytes },
    // 容量与实际驻留量对外可读,便于健康面与测量脚本核对(不在协议里承诺)
    get bufferBytes() { return capacity },
    // 保留窗口:只含仍在内存里的行(不含已丢前缀),测试与诊断用
    get tailLines() { return retainedLines() },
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

// 读全量落盘的尾部:进程重启后按 runId 回看历史用。
// 窗口按字节给:每个 run 只读内存缓冲容量那么多,行数由实际内容决定
export async function readLogTail(file, maxBytes = DEFAULT_LOG_BUFFER_BYTES) {
  const source = await open(file, 'r')
  try {
    const { size } = await source.stat()
    const window = Math.min(size, Math.max(1, Math.floor(maxBytes)))
    const buffer = Buffer.alloc(window)
    await source.read(buffer, 0, window, size - window)
    const text = buffer.toString('utf8')
    const normalized = window === size ? text : text.slice(text.indexOf('\n') + 1)
    return { lines: normalized.split(/\r?\n/u).filter((line) => line !== ''), size }
  } finally {
    await source.close()
  }
}
