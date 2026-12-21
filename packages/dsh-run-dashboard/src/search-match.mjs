// 匹配口径的唯一真相:剥离 ANSI、编译模式、逐行枚举命中。
// 浏览器与服务端共用这一份:本文件不 import 任何 node: 模块,也不碰 Buffer,
// 字节量一律按 UTF-8 自己算,所以能直接被打进 client 半区。

// 转义序列分四类,必须按 OSC / 字符集 / CSI / 单字符的顺序分别解析:
//   1. OSC(ESC ] ... BEL 或 ESC \)——先判它,否则 ESC ] 会被单字符分支当成两字节序列吃掉,标题残缺
//   2. 字符集选择(ESC ( B 这类三字节序列)
//   3. CSI(ESC [ 参数 终止符,以及 C1 的 \u009b 同构形式)——颜色与光标
//   4. 其余单字符转义(ESC 后跟 @-Z 或 \-_ 之一)
// 引擎按书写顺序先试靠前的分支
const ANSI_PATTERN =
  /\u001b\][\s\S]*?(?:\u0007|\u001b\\)|\u001b[()*+][0-9A-Za-z]|\u001b\[[0-?]*[ -/]*[@-~]|\u009b[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g

// ASCII 空白:摘要去掉首尾用的就是这一组,不含 NUL 与替换字符
const ASCII_WHITESPACE = /^[\t\r\n ]+|[\t\r\n ]+$/g
const ELLIPSIS = '\u2026'
// 摘要保留的字符数(按字符不按字节)
export const SUMMARY_CHARS = 200

const MIN_POSITIVE = 1

export const stripAnsi = (text) => text.replace(ANSI_PATTERN, '')

// 切口可能在转义序列内部，必须用完整原文识别序列。只换算一个坐标，不建逐字符表。
export function plainPointsBefore(raw, cut) {
  let from = 0
  let count = 0
  const advance = (to) => {
    while (from < to) {
      from += codePointWidthAt(raw, from)
      count += 1
    }
  }
  for (const match of raw.matchAll(ANSI_PATTERN)) {
    if (match.index >= cut) break
    advance(match.index)
    from = match.index + match[0].length
    if (from >= cut) return count
  }
  advance(Math.min(raw.length, cut))
  return count
}

/**
 * 剥离 ANSI 转义,并给出剥离后文本到原始文本的坐标映射。
 * 浅搜索与深搜共用这一份口径:都在剥离之后的文本上匹配,再把命中位置映射回原始内容坐标。
 * 返回值:
 *   text     剥离之后的文本(含 NUL,不含转义序列)
 *   toRaw    剥离后下标 → 原始文本下标,按 **UTF-16 单元**给;长度是 text.length + 1,末项是原始文本长度
 *   atRaw    原始文本下表 → 剥离后下标(落在一段被剥掉的转义里时给这一段之后的位置)
 *   toRawAt  剥离后的**码点**下标 → 原始文本下标,与 findHits 给出的 start/end 同一坐标系
 * 纯函数、无副作用:浏览器侧直接复用同一份实现,两边对同一段日志给出相同的命中。
 */
export function stripAnsiWithMap(raw) {
  const kept = []
  const toRaw = []
  const atRaw = new Int32Array(raw.length + MIN_POSITIVE)
  let plainFrom = 0
  // 被剥掉的转义段:原文这些下标一律指向它之后那一个字符
  const fillGap = (from, to, point) => {
    for (let index = from; index < to; index += 1) atRaw[index] = point
  }
  const take = (from, to) => {
    for (let index = from; index < to; index += 1) {
      atRaw[index] = kept.length
      kept.push(raw[index])
      toRaw.push(index)
    }
  }
  ANSI_PATTERN.lastIndex = 0
  for (let match = ANSI_PATTERN.exec(raw); match !== null; match = ANSI_PATTERN.exec(raw)) {
    take(plainFrom, match.index)
    // 转义段本身不参与匹配:这一段里的原文下标都指向剥离后的同一处
    fillGap(match.index, match.index + match[0].length, kept.length)
    plainFrom = match.index + match[0].length
  }
  take(plainFrom, raw.length)
  // 末尾:原文最后一个下标与剥离后末尾都指向末尾
  atRaw[raw.length] = kept.length
  toRaw.push(raw.length)
  const text = kept.join('')
  // 码点坐标系的映射:findHits 的 start/end 按码点数,不能拿 UTF-16 单元表去换算。
  // 每一项指向对应码点在原文里的起点,末尾一项是原文长度
  const toRawAt = []
  let unit = 0
  while (unit <= text.length) {
    toRawAt.push(toRaw[unit] ?? raw.length)
    unit += codePointWidthAt(text, unit) || MIN_POSITIVE
  }
  return { text, toRaw: Int32Array.from(toRaw), atRaw, toRawAt: Int32Array.from(toRawAt) }
}
// 单个码点的 UTF-8 字节数:按码位分段,不依赖 Buffer
const utf8WidthOf = (codePoint) => {
  if (codePoint < 0x80) return 1
  if (codePoint < 0x800) return 2
  if (codePoint < 0x10000) return 3
  return 4
}

// 文本的 UTF-8 字节数
export const utf8BytesOfText = (text) => {
  let total = 0
  for (const point of text) total += utf8WidthOf(point.codePointAt(0))
  return total
}

/**
 * 摘要:剥离 ANSI 转义后去掉首尾 ASCII 空白,按字符数取前 200 个字符,超长时末尾加省略标记。
 */
export function summaryOf(text) {
  // 只复制摘要中的码点，避免为长行展开完整数组或由短切片保留整行。
  const chars = []
  for (const point of stripAnsi(text).replace(ASCII_WHITESPACE, '')) {
    if (chars.length === SUMMARY_CHARS) return `${chars.join('')}${ELLIPSIS}`
    chars.push(point)
  }
  return chars.join('')
}

/**
 * 编译搜索模式:JavaScript RegExp,带 u、不带 g;caseSensitive 为假时加 i。
 * 非正则时把 pattern 当字面量。逐行匹配,匹配范围不跨行(不加 m)。
 * 拒绝空串与纯空白:模式为空时每一行都有命中,不是一次搜索。
 */
export function compilePattern({ pattern, caseSensitive, wholeWord, regex }) {
  if (typeof pattern !== 'string' || pattern.trim() === '') return { ok: false, reason: 'bad-pattern' }
  const source = regex === true ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  let expression
  try {
    // 逐行匹配,范围不跨行
    expression = new RegExp(source, `u${caseSensitive === true ? '' : 'i'}`)
  } catch {
    return { ok: false, reason: 'bad-pattern' }
  }
  return { ok: true, source, flags: expression.flags, wholeWord: wholeWord === true }
}

// ASCII 字母、数字与下划线算「词字符」
const isWordChar = (code) =>
  (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f

// 一个码点在字符串里占几个 UTF-16 单元:高代理项后面跟着低代理项时是 2,其余是 1(越界给 0)
const codePointWidthAt = (text, index) => {
  if (index >= text.length) return 0
  const code = text.charCodeAt(index)
  const paired = code >= 0xd800 && code <= 0xdbff && index + MIN_POSITIVE < text.length
  const low = paired ? text.charCodeAt(index + MIN_POSITIVE) : 0
  return paired && low >= 0xdc00 && low <= 0xdfff ? 2 : MIN_POSITIVE
}

/**
 * 枚举一行字符序列里的全部命中,每个命中带字符区间与行内字节偏移。
 * 整词打开时先按正则找出匹配,再验两端词边界;同一行里的多个命中各自计数。
 * bytes 是字符下标到源字节的前缀和:换算命中字节偏移时不必重新拼一遍前缀。
 *
 * limit 是「最多要几条」:命中数到它就返回(不多枚举),调用方据此在第 1001 条上停住,
 * 不会把超长高密度行里的全部命中一次性驻留。
 *
 * 调用方传进来的应当是**剥离 ANSI 之后**的文本(L676:浅搜索与深搜同一个口径)。
 */
export function findHits(chars, { source, flags, wholeWord }, bytes = undefined, limit = Infinity) {
  const text = typeof chars === 'string' ? chars : chars.join('')
  const expression = new RegExp(source, `${flags}g`)
  // 全局正则按顺序产生互不重叠的区间，推进同一游标即可换算码点和源字节。
  let unit = 0
  let point = 0
  let offset = 0
  function advance(to) {
    while (unit < to) {
      const code = text.codePointAt(unit)
      if (bytes === undefined) offset += utf8WidthOf(code)
      unit += code >= 0x10000 ? 2 : 1
      point += 1
    }
    return point
  }
  const hits = []
  for (;;) {
    const match = expression.exec(text)
    if (match === null) break
    if (match[0].length === 0) {
      // 零宽匹配不推进 lastIndex 就会原地打转,也不算命中。前进一个码点,不能切进代理对中间
      const width = codePointWidthAt(text, match.index)
      if (width === 0) break
      expression.lastIndex = match.index + width
      continue
    }
    // 词字符只含 ASCII，代理项两半和越界的 NaN 均不是词字符。
    if (wholeWord && (isWordChar(text.charCodeAt(match.index - 1)) || isWordChar(text.charCodeAt(expression.lastIndex)))) continue
    const start = advance(match.index)
    const byte = bytes === undefined ? offset : bytes[start]
    hits.push({ start, end: advance(expression.lastIndex), byte })
    // 数到要的那几条即停:后面的不必枚举,也不必存
    if (hits.length >= limit) break
  }
  return hits
}

/**
 * 文本的 UTF-8 前缀和:marks[i] 是前 i 个字符编码后的字节数,末项是总字节数。
 * 按码点走一遍,代理对算一个字符,与 findHits 的码点下标一致。
 */
export function utf8MarksOf(text) {
  const marks = [0]
  let used = 0
  for (const point of text) {
    used += utf8WidthOf(point.codePointAt(0))
    marks.push(used)
  }
  return Uint32Array.from(marks)
}
