// ConPTY 在终端尺寸变化后发 DSR 查询并阻塞等待应答;宿主把查询当普通输出广播,
// 远端 xterm 的自动应答经用户输入通道回写,延迟或重复时被 ConPTY 当键盘输入。
// 本模块在服务端摘出查询并按 headless 光标即时应答,远端既看不到查询也不产生应答。
const PATCHED = Symbol.for('@mzzsfy/dsh-shared-terminal/terminal-reply')

// 同一批内每种查询只应答一次:ConPTY 500ms 未收到应答会重发,累积出的重复请求
// 若逐条应答,除第一条外都会被它当成键盘输入塞给 shell。
const QUERY_PATTERN = /\x1b\[(?:\?6n|6n|c)/g
const RESPONSES = new Map([
  ['\x1b[6n', (row, col) => `\x1b[${row};${col}R`],
  ['\x1b[?6n', (row, col) => `\x1b[?${row};${col}R`],
  ['\x1b[c', () => '\x1b[?1;2c'],
])

const hasReplyShape = (terminal) => typeof terminal?.output === 'function'
  && typeof terminal?.handle?.write === 'function'
  && Number.isSafeInteger(terminal?.screen?.buffer?.active?.cursorX)
  && Number.isSafeInteger(terminal.screen.buffer.active.cursorY)

async function respond(terminal, query) {
  const build = RESPONSES.get(query)
  const buffer = terminal.screen?.buffer?.active
  if (build === undefined || typeof terminal.handle?.write !== 'function' || !Number.isSafeInteger(buffer?.cursorX)) return
  try {
    await terminal.handle.write(build(buffer.cursorY + 1, buffer.cursorX + 1))
  } catch {
    // 终端已退出:应答无人消费,不打断输出消费循环。
  }
}

// 按查询出现位置分段:先写查询之前的内容,再取当时的光标应答,位置与查询发生的时刻一致。
// matchAll 复制正则,多终端并发消费输出时不会共享 lastIndex。
const createDispatcher = (record) => async function dispatch(terminal, data) {
  if (typeof data !== 'string' || !data.includes('\x1b[')) return record.original.call(terminal, data)
  const answered = new Set()
  let cursor = 0
  for (const match of data.matchAll(QUERY_PATTERN)) {
    const chunk = data.slice(cursor, match.index)
    if (chunk !== '') await record.original.call(terminal, chunk)
    cursor = match.index + match[0].length
    if (answered.has(match[0])) continue
    answered.add(match[0])
    await respond(terminal, match[0])
  }
  if (cursor < data.length) await record.original.call(terminal, data.slice(cursor))
}

export function createTerminalReply(logger) {
  const token = Symbol('terminal reply generation')
  // 每个原型只保留一条包装记录,记录留在原型上;世代只替换记录里的派发器。
  // 卸载后包装若仍被别的插件包在链里,记录退化为直通而不是调用被置空的引用,
  // 新世代则直接接管这条包装(不叠到外层之上,否则外层卸载会把叠上去的那层还原掉)。
  const records = new Map()
  let warned = false

  const isInstalled = () => [...records.values()].some((record) => record.owner === token)

  const adopt = (proto, record) => {
    record.owner = token
    record.dispatcher = createDispatcher(record)
    records.set(proto, record)
    return true
  }

  const install = (terminal) => {
    if (!hasReplyShape(terminal)) return false
    const proto = Object.getPrototypeOf(terminal)
    if (typeof proto?.output !== 'function') return false
    const known = records.get(proto) ?? proto[PATCHED]
    if (typeof known?.patched === 'function') return adopt(proto, known)
    // 包装恒定持有自己的 original,派发器置空只是回到直通,任何世代都不会拿到 undefined
    const record = { original: proto.output, patched: undefined, dispatcher: undefined, owner: undefined }
    record.patched = function output(data) {
      return typeof record.dispatcher === 'function'
        ? record.dispatcher(this, data)
        : record.original.call(this, data)
    }
    proto[PATCHED] = record
    proto.output = record.patched
    return adopt(proto, record)
  }

  return {
    install,
    // 惰性安装:宿主可能尚未创建终端,拿到任意实例即可 patch 原型覆盖全部终端
    ensure(controller) {
      if (isInstalled()) return true
      let seen = false
      for (const owner of controller?.owners?.values?.() ?? []) {
        for (const terminal of owner?.terminals?.values?.() ?? []) {
          seen = true
          if (install(terminal)) return true
        }
      }
      // 没有实例只是尚未创建终端,不算形状漂移
      if (seen && !warned) {
        warned = true
        logger?.warn?.('[dsh-shared-terminal] 终端查询应答结构不匹配,跳过接管(工具仍可用,ConPTY 查询回落到宿主原通路)')
      }
      return false
    },
    get installed() { return isInstalled() },
    dispose() {
      for (const [proto, record] of records) {
        // 已被新世代接管的记录归它所有,本代不得改回直通或叠回原型
        if (record.owner !== token) continue
        record.owner = undefined
        record.dispatcher = undefined
        if (proto[PATCHED] !== record || proto.output !== record.patched) {
          // 外层包装仍在顶部:保留包装供新世代接管,现在起只做直通
          continue
        }
        proto.output = record.original
        delete proto[PATCHED]
      }
      records.clear()
    },
  }
}
