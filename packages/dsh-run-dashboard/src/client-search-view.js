// 日志搜索的前端半区:浅搜索条(第 7 节「日志搜索交互」)与深度搜索模态框(同节「深度搜索」)。
//
// 分工(冻结):
//   - 浅搜索的两项粘性状态由 createSearchState() 持有:第 6 项(关键词与查找选项)、第 7 项(当前命中)。
//     矩阵的每一行都是它的一个方法:reset 换记录、keepForReload 换代次、resetHits 清空显示、
//     closeBar 关条、recount 内容变了。SearchBar 只管渲染与手势,自己不藏搜索状态。
//   - 深搜模态框自己持有这一次的会话状态(结果、翻页、上下文、快照号),关闭时释放快照。
//   - 本文件不 import './client.js',不读 pageSession,不注入样式(fetchJson、h、hooks 全部由调用方给);
//     类名固定成 rd-find* / rd-deep*,CSS 在 client.js 的样式表里。
//   - 匹配口径与服务端共用 ./search-match.mjs:同一组标志(带 u、不带 g 与 m,caseSensitive 为假时加 i)、
//     同样先剥 ANSI 再匹配、整词同样先正则再验 ASCII 词边界。同一段日志两边的命中一致。

import { compilePattern, findHits, stripAnsiWithMap } from './search-match.mjs'

// 一行里的转义序列(与 search-match 的剥离口径同一组):只用来确定命中末尾该停在哪
const ANSI_SEQUENCE = /\u001b\][\s\S]*?(?:\u0007|\u001b\\)|\u001b[()*+][0-9A-Za-z]|\u001b\[[0-?]*[ -/]*[@-~]|\u009b[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/y

const MIN_POSITIVE = 1

// 一个码点在字符串里占几个 UTF-16 单元:高代理项后面跟着低代理项时是 2,其余是 1(越界给 0)
function codePointWidthAt(text, index) {
  if (index >= text.length) return 0
  const code = text.charCodeAt(index)
  const paired = code >= 0xd800 && code <= 0xdbff && index + MIN_POSITIVE < text.length
  const low = paired ? text.charCodeAt(index + MIN_POSITIVE) : 0
  return paired && low >= 0xdc00 && low <= 0xdfff ? 2 : MIN_POSITIVE
}

// 一段保留内容在原文里的末尾。紧跟在它后面的转义序列不含可见字符,把它一并排除出区间:
// 切片要么正好是关键词,要么带着完整的转义,不会停在半截转义上
function endOfRawHit(raw, unit) {
  const width = codePointWidthAt(raw, unit) || MIN_POSITIVE
  ANSI_SEQUENCE.lastIndex = unit + width
  const next = ANSI_SEQUENCE.exec(raw)
  return unit + width + (next?.[0].length ?? 0)
}

// 剥离后的码点下标 → 原文的 UTF-16 下标。末项=原文末尾
function rawTailMap(raw, text, toRaw) {
  const table = []
  let unit = 0
  while (unit <= text.length) {
    table.push(toRaw[unit] ?? raw.length)
    unit += codePointWidthAt(text, unit) || MIN_POSITIVE
  }
  return table
}
// 深度搜索的四条调用(全部 POST,路由见 routes.mjs)。
// 参数名不在服务端白名单里会被拒成 internal,所以请求体只放表里那几个字段
export const SEARCH_ROUTES = Object.freeze({
  start: (runId) => `/runs/${encodeURIComponent(runId)}/search`,
  page: () => '/search/page',
  context: () => '/search/context',
  release: () => '/search/release',
})

// 查找选项的初值:大小写敏感、整词、正则都关闭
export const DEFAULT_OPTIONS = Object.freeze({ caseSensitive: false, wholeWord: false, regex: false })

// 深搜可翻范围:服务端扫描到第 1001 条即停,最多翻到第 1000 条
export const SEARCH_TRUNCATED_AT = 1000
export const SEARCH_PAGE_SIZE = 100

// 浅搜索的两种文案:命中为零,与「第 i / N 处」。限定语「已加载区间内」是产品要求,不简写
export const hitCounterText = ({ total, index }) => {
  if (total === 0) return '已加载区间内无匹配'
  if (index === 0) return `第 0 / ${total} 处`
  return `第 ${index} / ${total} 处（已加载区间内）`
}

// 深搜结果的终态文案。五种失败各自有明确说法,不统一成一句话
export const DEEP_MESSAGE = Object.freeze({
  cleared: '日志已清空，结果已失效',
  deleted: '记录已删除',
  changed: '选中对象已变更，请重新搜索',
  replaced: '日志已被外部修改，结果已失效',
  notCleared: '这条记录还没有输出',
  corrupted: '运行记录文件损坏，无法搜索',
  badPattern: '搜索词无效：不能为空，正则模式下必须是合法正则表达式',
  // r24 L648:建快照时内存不够。不是「参数不对」也不是「环境坏了」,出路在设置页与搜索词本身
  snapshotLimit: '日志保留窗口超出了内存上限，无法建立搜索快照。可以在宿主设置里调大「日志内存上限」，或换更精确的搜索词后重试',
  rejected: '搜索被拒绝',
  empty: '保留窗口内无匹配',
  truncated: '结果已截断，请换更精确的搜索词',
  searching: '搜索中…',
})

// 失败原因的补语:同一个错误码下 reason 不同,提示也不该一样
const BAD_PATTERN_REASONS = new Set(['bad-pattern'])
// 内存不够建快照:提示已经自带原因与出路,不再把 reason 原文当第二行挂出来
const SNAPSHOT_LIMIT_REASONS = new Set(['snapshot-limit'])

// ---------- 浅搜索:一次整算 ----------

const stepLimit = (value, min, max) => (value < min ? min : value > max ? max : value)

// 内容坐标的字典序:行号优先,同一行按行内偏移
const beforeCoord = (a, b) => a.line < b.line || (a.line === b.line && a.offset < b.offset)

// 第 6 项里的选项部分
const optionsOf = (query) => ({
  caseSensitive: query?.caseSensitive === true,
  wholeWord: query?.wholeWord === true,
  regex: query?.regex === true,
})

// 第 6 项的初值
const INITIAL_QUERY = Object.freeze({ pattern: '', ...DEFAULT_OPTIONS })

// 第 7 项的初值:index 从 1 起,0 表示「有命中但当前不落在任何一处」
const NO_HIT = Object.freeze({ index: 0, total: 0, hit: null })

/**
 * 一次整算。输入:lines、第 6 项(pattern 与三个选项)、已清空态、当前命中锚点(内容坐标)。
 * 输出:命中清单(按行号、行内偏移升序)、行号 → 行内区间、总数、当前序号(0 表示不在任何一处)与命中本身。
 *
 * 坐标口径只有一个:原始文本的 UTF-16 下标。渲染的那一行是 line.text 原样显示(未剥 ANSI),
 * 切片的也是它,所以剥离之后的命中位置一律映射回原文再交出去。行号与锚点也用同一套坐标。
 *
 * 每次都从零算:没有「新内容接在旧命中清单后面」的增量,也就没有把上一轮的命中带进下一轮的路。
 */
function computeHits({ lines = [], pattern = '', options = DEFAULT_OPTIONS, clearedView = false, anchor = null }) {
  const compiled = clearedView === true || pattern.trim() === '' ? null : compilePattern({ pattern, ...optionsOf(options) })
  if (compiled === null || compiled.ok === false) return { hits: [], byLine: new Map(), rawByLine: new Map(), total: 0, index: 0, hit: null }
  const hits = []
  const byLine = new Map()
  const rawByLine = new Map()
  for (const row of lines ?? []) {
    const raw = String(row?.text ?? '')
    // 与深搜同一口径:在剥离转义序列之后的文本上匹配
    const { text, toRaw } = stripAnsiWithMap(raw)
    if (text === '') continue
    const local = findHits(text, compiled)
    if (local.length === 0) continue
    // 剥离后的码点下标 → 原文的 UTF-16 下标,区间直接落在 line.text 上
    const toRawAt = rawTailMap(raw, text, toRaw)
    const at = (point) => toRawAt[point] ?? raw.length
    const spans = []
    for (const item of local) {
      const start = at(item.start)
      // 末端:剥离后的位置换算回原文之后,再把紧跟着的那段转义排除出去
      const span = { start, end: endOfRawHit(raw, at(item.end) - MIN_POSITIVE), byte: item.byte }
      spans.push(span)
      hits.push({ line: row.line, offset: span.start, end: span.end, byte: item.byte })
    }
    byLine.set(row.line, spans)
    // 原文也留一份:渲染时要按它校正区间末尾
    rawByLine.set(row.line, raw)
  }
  const index = anchor === null ? 0 : nearestTo(hits, anchor)
  return { hits, byLine, rawByLine, total: hits.length, index, hit: index === 0 ? null : hits[index - 1] }
}

// 原坐标仍在命中里就取它;不在了先找它之后最近的一处,再没有才找之前最近的一处。返回 1 起的序号,0 表示没有。
// `after` 是「原坐标之后的第一处」:位置相等时不算之后,否则同一位置会先被当成之后又当成之前
function nearestTo(hits, coord) {
  let after = 0
  let before = 0
  for (let at = 0; at < hits.length; at += 1) {
    const hit = hits[at]
    if (hit.line === coord.line && hit.offset === coord.offset) return at + 1
    if (beforeCoord(coord, hit)) {
      if (after === 0) after = at + 1
    } else {
      before = at + 1
    }
  }
  return after !== 0 ? after : before
}

/**
 * 第 6 项与第 7 项的持有者。纯数据,不碰 React 与 DOM;每次改动都用最新一次的 lines 整算一遍。
 *
 * 方法各对应矩阵里的一行,名字即语义:
 *   openBar / closeBar     唤起与关条(不是矩阵事件):关条只清第 7 项,关键词与选项保留
 *   reset                  切换记录、收起再展开、记录被清理或删除:两项都回初值
 *   keepForReload          代次切换、重新加载工作区:第 6 项保留,第 7 项清零
 *   resetHits              「清空显示」:只清第 7 项
 *   recount                已加载内容或输入变了:重算 N,并按内容坐标把第 7 项找回来
 *   step                   上一处 / 下一处:边缘停住,不循环,也不自动加载更多
 *
 * seq 每次改 keyword 或选项都加一,调用方据此知道要重渲。
 */
export function createSearchState(initial = {}) {
  let pattern = typeof initial.pattern === 'string' ? initial.pattern : ''
  let options = { ...DEFAULT_OPTIONS, ...optionsOf(initial.options ?? {}) }
  let seq = 0

  // 最近一次重算用的输入:改动之后要按同一份内容重算
  let view = { lines: [], clearedView: false }
  let suspended = false
  // 第 7 项的锚点(内容坐标):重算时按它把当前命中找回来。null 表示「第 0 / N 处」
  let anchor = null

  const settle = () => {
    const computed = computeHits({ lines: view.lines, pattern, options, clearedView: suspended || view.clearedView, anchor })
    // 记下这一处的新坐标:下一轮拿新坐标去认它,旧坐标在行号整体后移之后就认不出来了
    anchor = computed.hit === null ? null : { line: computed.hit.line, offset: computed.hit.offset }
    state.hits = computed.hits
    state.byLine = computed.byLine
    state.rawByLine = computed.rawByLine
    state.hit = { index: computed.index, total: computed.total, hit: computed.hit === null ? null : { ...computed.hit, index: computed.index, total: computed.total } }
    state.version += 1
    return state.hit
  }

  const state = {
    // 第 6 项
    get pattern() {
      return pattern
    },
    get options() {
      return options
    },
    get seq() {
      return seq
    },
    // 第 7 项
    hit: NO_HIT,
    // 搜索条开着没有
    open: false,
    // 命中清单与按行的区间(原文坐标),以及每行原文:渲染按原文校正区间末尾
    hits: [],
    byLine: new Map(),
    rawByLine: new Map(),
    // 任何一次重算或状态改动都会加一:调用方据此重渲
    version: 0,

    setPattern(next) {
      pattern = String(next ?? '')
      seq += 1
      return settle()
    },

    setOption(key, value) {
      if (Object.hasOwn(DEFAULT_OPTIONS, key) === false) return state.hit
      options = { ...options, [key]: value === true }
      seq += 1
      return settle()
    },

    openBar() {
      state.open = true
      if (suspended) {
        suspended = false
        settle()
      } else state.version += 1
    },

    // 关条只清第 7 项:关键词与选项留着,再唤起时搜索条上还是同一份
    closeBar() {
      state.open = false
      suspended = true
      return state.resetHits()
    },

    resetHits() {
      anchor = null
      return settle()
    },

    // 换记录 / 收起再展开 / 记录被清理或删除:两项都回初值
    reset() {
      pattern = ''
      options = { ...DEFAULT_OPTIONS }
      anchor = null
      seq += 1
      return settle()
    },

    // 代次切换 / 重新加载工作区:第 6 项保留,第 7 项清零
    keepForReload() {
      anchor = null
      return settle()
    },

    /**
     * 重算。内容或输入变了就调一次。参数:
     *   lines        已加载区间:每行 { line, text, byteStart, ended };text 已去行尾 \r、未剥 ANSI
     *   clearedView  「已清空」形态为真:已清空期间写进区间的内容不参与匹配
     *
     * 第 7 项按内容坐标取值:原命中仍在就保持不动,不在了先取之后最近的一处,再没有才取之前最近的一处。
     * 重算本身不滚动视口。
     */
    recount({ lines = [], clearedView = false } = {}) {
      // 关键词或选项变更已按当前不可变视图计算过，紧跟的同视图重算无需再次扫描。
      if (lines === view.lines && (clearedView === true) === view.clearedView) return state.hit
      view = { lines, clearedView: clearedView === true }
      return suspended ? state.hit : settle()
    },

    // 深搜列是剥离 ANSI 后的码点序号；浅搜高亮是原文 UTF-16 下标。
    locate({ lines, item, query }) {
      const text = lines.find(row => row.line === item.line)?.text
      if (!text) return false
      const offset = stripAnsiWithMap(text).toRawAt[item.column - 1]
      const next = computeHits({ lines, pattern: query.pattern, options: query.options, anchor: { line: item.line, offset } })
      if (!next.hit || next.hit.line !== item.line || next.hit.offset !== offset) return false
      suspended = false
      view = { lines, clearedView: false }
      pattern = query.pattern
      options = optionsOf(query.options)
      anchor = { line: item.line, offset }
      seq += 1
      settle()
      return true
    },

    // 把第 7 项设到某一处(1 起);0 表示「有命中但没有当前命中」
    setIndex(next) {
      const total = state.hits.length
      if (total === 0) return state.resetHits()
      const index = stepLimit(Math.trunc(Number(next) || 0), 0, total)
      const hit = index === 0 ? null : state.hits[index - 1]
      anchor = hit === null ? null : { line: hit.line, offset: hit.offset }
      state.hit = index === 0 ? { index: 0, total, hit: null } : { index, total, hit: { ...hit, index, total } }
      state.version += 1
      return state.hit
    },

    // 上一处 / 下一处。当前没有命中时:下一处从第一处起,上一处从最后一处起
    step(direction) {
      const { hits } = state
      if (hits.length === 0) return state.hit
      const forward = direction !== 'prev'
      // 下标是本方法的局部量:anchor 记的是内容坐标,拿它推下标会退回到同一个位置
      const at = anchor === null ? null : nearestTo(hits, anchor) - 1
      const next = at === null ? (forward ? 0 : hits.length - 1) : stepLimit(at + (forward ? 1 : -1), 0, hits.length - 1)
      return state.setIndex(next + 1)
    },

    // 第 6 项的快照:收起再展开时由调用方交回 createSearchState(initial)
    input() {
      return { pattern, options: { ...options } }
    },
  }
  settle()
  return state
}

// 一行里的全部命中区间(原始文本坐标):client.js 拿它切片包 <mark className="rd-find-hit">。
// 当前命中(第 7 项)单独标出:对齐 IDEA/VS Code 查找条,当前处与其他处颜色区分
export const hitsOfLine = (state, line) => {
  const hit = state?.hit?.hit ?? null
  return (state?.byLine?.get(line) ?? []).map((span) => ({
    start: span.start,
    end: span.end,
    current: hit !== null && hit.line === line && span.start === hit.offset && span.end === hit.end,
  }))
}

/**
 * 深搜的四个调用。fetchJson 由调用方注入(client.js 的 fetchJson 已带好面板标识与会话头),
 * 返回服务端原样的响应体;{ ok:false, code, reason } 原样交给模态框去选文案。
 */
export function createDeepSearchClient(fetchJson) {
  const post = (path, body) => fetchJson(path, { method: 'POST', body: JSON.stringify(body) })
  return {
    start: ({ runId, pattern, options }) =>
      post(SEARCH_ROUTES.start(runId), {
        pattern: String(pattern ?? ''),
        caseSensitive: options?.caseSensitive === true,
        wholeWord: options?.wholeWord === true,
        regex: options?.regex === true,
      }),
    page: ({ snapshotId, page }) => post(SEARCH_ROUTES.page(), { snapshotId, page }),
    context: ({ snapshotId, matchIndex }) => post(SEARCH_ROUTES.context(), { snapshotId, matchIndex }),
    // 释放不是「使用」;快照不存在也当成功,所以失败不影响关闭
    release: ({ snapshotId }) =>
      Promise.resolve()
        .then(() => post(SEARCH_ROUTES.release(), { snapshotId }))
        .catch(() => ({ ok: true })),
  }
}

// ---------- 视图 ----------

/**
 * 浅搜索条。props 全部来自 client.js:
 *   state          createSearchState() 的结果:第 6 项、第 7 项与命中清单都住在它里面
 *   onChange(patch)  把手势并进第 6 项并按方向步进一次;改完由调用方重渲
 *   onDeep(patch)    另一条路径:只把输入框里的关键词并进第 6 项,再单独处理深搜入口。
 *                    patch 是 { pattern?, deep? }:deep 非空表示按下了深搜入口,值为这一刻的第 6 项快照。
 *                    深搜不该顺手挪动第 7 项,所以它不走 onChange
 *   onClose()       关条(Esc 与 × 都走它)
 *   deepDisabled     true 时深搜入口置灰(记录没有被清空过,没有内容可搜)
 *   style            'bar' | 'modal' | 'section',缺省 'bar'
 *
 * 组件只持有「输入框这一轮的组合状态」:拼音没上屏之前不替换关键词,否则每敲一个字母都会触发一次全区间重算。
 */
export function createSearchBar({ h, hooks }) {
  const { useState, useRef, useEffect } = hooks

  function SearchBar({ state, onChange, onDeep, onClose, deepDisabled = false, style = 'bar' }) {
    const inputRef = useRef(null)
    // 组合输入(IME):组合中只暂存未上屏的串,不得用它覆盖 input 的值,否则 IME 的组合串会被 React 回写冲掉;
    // 组合结束后落定并重算。普通输入直接以回传的 pattern 为准(输入即匹配)
    const [composing, setComposing] = useState(null)
    const composingRef = useRef(null)
    composingRef.current = composing
    const shown = composing === null ? state.pattern : composing

    // 唤起时把焦点放进输入框:与 VS Code 的查找条一致
    useEffect(() => {
      inputRef.current?.focus?.()
    }, [])

    const commit = (next) => {
      if (next === state.pattern) return
      onChange?.({ pattern: next })
    }

    const isImeEvent = (event) => event?.nativeEvent?.isComposing === true || event?.keyCode === 229

    const onKeyDown = (event) => {
      // 组合输入期间:Enter 落定候选、Esc 取消候选,查找条不处理
      if (composingRef.current !== null || isImeEvent(event)) return
      if (event?.key !== 'Escape') return
      event.preventDefault?.()
      event.stopPropagation?.()
      onClose?.()
    }

    const inputTitle = '输入即匹配，Esc 关闭搜索'

    const toggleOf = (key, label, title) =>
      h('button', {
        key,
        type: 'button',
        className: state.options[key] === true ? 'rd-button rd-find__toggle rd-find__toggle--on' : 'rd-button rd-find__toggle',
        'aria-pressed': state.options[key] === true,
        title,
        'data-find': key,
        onClick: () => onChange?.({ [key]: state.options[key] !== true }),
      }, label)

    const stepOf = (direction, label, title) =>
      h('button', {
        key: direction,
        type: 'button',
        className: `rd-button rd-find__${direction}`,
        title,
        'aria-label': title,
        'data-find': direction,
        disabled: state.hit.total === 0,
        onClick: () => onChange?.({ step: direction }),
      }, label)

    return h('div', { className: `rd-find rd-find--${style}`, role: 'search' }, [
      h('input', {
        key: 'input',
        ref: inputRef,
        className: 'rd-find__input',
        type: 'text',
        value: shown,
        title: inputTitle,
        'aria-label': '搜索日志',
        placeholder: state.options?.regex ? '正则表达式' : '搜索日志',
        autoComplete: 'off',
        spellCheck: false,
        'data-find': 'input',
        onChange: (event) => {
          const next = event.currentTarget.value
          // 组合进行中只暂存,不提交;普通输入立即提交(输入即匹配)
          if (composingRef.current !== null) {
            setComposing(next)
            return
          }
          commit(next)
        },
        onCompositionStart: () => {
          composingRef.current = state.pattern
          setComposing(state.pattern)
        },
        onCompositionEnd: (event) => {
          const next = event.currentTarget.value
          setComposing(null)
          commit(next)
        },
        onBlur: () => {
          if (composingRef.current === null) return
          const next = composingRef.current
          setComposing(null)
          commit(next)
        },
        onKeyDown,
      }),
      toggleOf('caseSensitive', 'Aa', '区分大小写'),
      toggleOf('wholeWord', 'Ab', '整词'),
      toggleOf('regex', '.*', '正则'),
      h('span', { key: 'count', className: 'rd-muted rd-find__count', 'data-find': 'count' }, shown.trim() ? hitCounterText(state.hit) : ''),
      stepOf('prev', '↑', '上一处'),
      stepOf('next', '↓', '下一处'),
      // 深搜入口在搜索条上:没有内容可搜的三种形态下搜索条不出现,所以进不去。
      // 打开那一刻的 pattern 与选项随之冻结,之后改搜索条不影响已经打开的那一次
      h('button', {
        key: 'deep',
        type: 'button',
        className: 'rd-button rd-find__deep',
        'data-find': 'deep',
        disabled: deepDisabled === true,
        onClick: () => {
          // 输入框里还没提交的词先落定,再按落定之后的那一份打开
          const snapshot = { pattern: shown, options: { ...state.options } }
          onDeep?.({ pattern: shown, deep: snapshot })
        },
      }, '深度搜索'),
      h('button', {
        key: 'close',
        type: 'button',
        className: 'rd-button rd-find__close',
        title: '关闭搜索（Esc）',
        'aria-label': '关闭搜索',
        'data-find': 'close',
        onClick: () => onClose?.(),
      }, '×'),
    ])
  }
  return SearchBar
}

// 结果区的四种互斥形态:搜索中、失败、失效、有结果
export const DEEP_VIEW = Object.freeze({
  searching: 'searching',
  failed: 'failed',
  stale: 'stale',
  results: 'results',
})

/**
 * 失败码 → 终态。判定顺序在服务端,这里只挑文案。
 * 「失效」档一律保留「重新搜索」入口、且只有选中对象没有 runId(换成配置行或未选中)时才置灰
 * ——这由视图按此刻的 runId 决定,所以这里只给 rescan 是否成立。
 * tail 是服务端给的 reason:它已经说明是哪一种失败,原样附在文案下面。
 */
export function deepFailureOf(result) {
  const code = result?.code
  const reason = result?.reason
  const tail = typeof reason === 'string' && reason !== '' ? reason : null
  if (code === 'store/corrupted') {
    const path = typeof result.path === 'string' ? result.path : null
    return { view: DEEP_VIEW.stale, text: DEEP_MESSAGE.corrupted, rescan: true, tail: [tail, path].filter(Boolean).join(' · ') || null }
  }
  if (code === 'log/deleted' || code === 'run/not-found') return { view: DEEP_VIEW.stale, text: DEEP_MESSAGE.deleted, rescan: true, tail }
  if (code === 'log/search-rejected') {
    if (reason === 'not-cleared') return { view: DEEP_VIEW.stale, text: DEEP_MESSAGE.notCleared, rescan: true, tail: null }
    if (BAD_PATTERN_REASONS.has(reason) === true) return { view: DEEP_VIEW.failed, text: DEEP_MESSAGE.badPattern, rescan: true, tail: null }
    if (SNAPSHOT_LIMIT_REASONS.has(reason) === true) return { view: DEEP_VIEW.failed, text: DEEP_MESSAGE.snapshotLimit, rescan: true, tail: null }
    return { view: DEEP_VIEW.failed, text: DEEP_MESSAGE.rejected, rescan: true, tail }
  }
  // 快照失效:记录还在而快照没了。文件被外部截短时服务端也给这一条,面板按外部修改说
  if (code === 'log/invalid-cursor') return { view: DEEP_VIEW.stale, text: DEEP_MESSAGE.changed, rescan: true, tail: null }
  return { view: DEEP_VIEW.failed, text: DEEP_MESSAGE.rejected, rescan: true, tail: tail ?? code ?? null }
}

const optionsTextOf = (options) => {
  const on = []
  if (options?.caseSensitive === true) on.push('区分大小写')
  if (options?.wholeWord === true) on.push('整词')
  if (options?.regex === true) on.push('正则')
  return `选项：${on.length === 0 ? '无' : on.join('、')}`
}

/**
 * 深搜模态框。打开与关闭不是矩阵事件:不替换已加载区间、不重置任何粘性状态、不触发日志读取。
 * 关闭(或卸载)时只释放这一次发起的那一个快照,不按记录清空,免得清掉别人的。
 *
 * props(全部由 client.js 注入):
 *   runId       当前选中记录的 id;选中配置行或未选中时为 null
 *   pattern     打开那一刻的关键词;options 打开那一刻的查找选项(两者都冻结)
 *   fetchJson   面板的请求入口
 *   onClose()   收起模态框
 *
 * 挂载即发起一次;runId 变了(选中对象变更)就按新的选择重新发起,旧快照随之作废;
 * 新选择没有 runId 时结果区显示「选中对象已变更」且「重新搜索」置灰。
 * 每一次发起都带自增的号:回来的结果只有号还是最新的那一次才收,免得旧响应盖掉新结果。
 */
export function createDeepSearchModal({ h, hooks }) {
  const { useState, useEffect, useRef } = hooks

  function DeepSearchModal({ runId, pattern = '', options = DEFAULT_OPTIONS, fetchJson, onClose, onLocate }) {
    const clientRef = useRef(null)
    if (clientRef.current === null) clientRef.current = createDeepSearchClient(fetchJson)
    const snapshotRef = useRef(null)
    const aliveRef = useRef(true)
    // 发起代号:在途响应回来时对不上就丢弃
    const ticketRef = useRef(0)
    // 这一次结果冻结的关键词与选项
    const frozenRef = useRef({ pattern, options })
    const [query, setQuery] = useState(pattern)
    const [flags, setFlags] = useState(optionsOf(options))
    const [view, setView] = useState({ view: DEEP_VIEW.searching })
    const [page, setPage] = useState(1)
    const rootRef = useRef(null)
    const closeButtonRef = useRef(null)

    const release = () => {
      const id = snapshotRef.current
      snapshotRef.current = null
      if (typeof id === 'string') void clientRef.current.release({ snapshotId: id })
    }
    // 卸载回调在最后一次渲染之后才跑:用 ref 拿当下的释放,不闭包住旧的那一份
    const releaseRef = useRef(release)
    releaseRef.current = release

    // 发起:先放开手里的旧快照,再按这一次冻结的选项建新快照。
    // 零命中不建快照(服务端给 snapshotId: null),结果区显示「保留窗口内无匹配」
    const start = ({ runId: target, pattern: keyword, options: chosen }) => {
      ticketRef.current += 1
      const ticket = ticketRef.current
      release()
      frozenRef.current = { pattern: keyword, options: chosen }
      setPage(1)
      if (target != null && !keyword.trim()) {
        setView({ view: 'idle' })
        return
      }
      if (target === null) {
        setView(staleOf(DEEP_MESSAGE.changed, false))
        return
      }
      setView({ view: DEEP_VIEW.searching })
      void clientRef.current.start({ runId: target, pattern: keyword, options: chosen }).then((result) => {
        if (!aliveRef.current || ticketRef.current !== ticket) {
          if (result?.snapshotId) void clientRef.current.release({ snapshotId: result.snapshotId })
          return
        }
        if (result?.ok !== true) {
          setView(deepFailureOf(result))
          return
        }
        snapshotRef.current = typeof result.snapshotId === 'string' ? result.snapshotId : null
        setView({ view: DEEP_VIEW.results, result, context: undefined })
      }).catch((caught) => {
        if (aliveRef.current === false || ticketRef.current !== ticket) return
        setView(deepFailureOf({ code: 'internal', reason: String(caught?.message ?? caught) }))
      })
    }

    // 挂载即发起;选中对象变了按新的选择重来(上一批结果整个换掉,不挂在新选择下面)
    // 关键词与选项在这一刻冻结:之后改搜索条不替换已经打开的这一次
    useEffect(() => {
      start({ runId, pattern: frozenRef.current.pattern, options: frozenRef.current.options })
      // 只在选中对象变化时重新发起
    }, [runId])

    useEffect(() => () => {
      aliveRef.current = false
      releaseRef.current()
    }, [])

    // 打开即聚焦模态框内的关闭按钮:键盘用户进来就能看到焦点落点
    useEffect(() => {
      closeButtonRef.current?.focus?.()
    }, [])

    // 关闭后把焦点还回搜索条输入框;输入框已不在时退回日志区/.rd-panel,不把焦点留在 body
    const restoreFocus = () => {
      const doc = globalThis.document
      const input = doc?.querySelector?.('[data-find="input"]')
      if (input !== null && input !== undefined && typeof input.focus === 'function') {
        input.focus()
        return
      }
      const log = doc?.querySelector?.('.rd-log')
      if (log !== null && log !== undefined) {
        log.focus?.()
        return
      }
      const panel = doc?.querySelector?.('.rd-panel')
      if (panel !== null && panel !== undefined) {
        panel.focus?.()
      }
    }
    const close = () => {
      releaseRef.current()
      onClose?.()
      restoreFocus()
    }
    const closeRef = useRef(close)
    closeRef.current = close

    // 模态框开着时 Esc 一律归它,即使焦点跑到模态框外;Tab 在模态框内首尾循环
    useEffect(() => {
      const doc = globalThis.document
      if (doc?.addEventListener === undefined) return undefined
      const focusablesOf = () => {
        const root = rootRef.current
        if (root === null || root === undefined) return []
        return [...root.querySelectorAll('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')]
          .filter((node) => node.getAttribute?.('aria-hidden') !== 'true')
      }
      const onKey = (event) => {
        if (event?.key === 'Escape') {
          if (event.defaultPrevented === true) return
          event.preventDefault?.()
          event.stopPropagation?.()
          closeRef.current()
          return
        }
        if (event?.key !== 'Tab') return
        const list = focusablesOf()
        if (list.length === 0) {
          event.preventDefault?.()
          rootRef.current?.focus?.()
          return
        }
        const first = list[0]
        const last = list[list.length - 1]
        const active = doc.activeElement
        if (event.shiftKey === true && (active === first || !rootRef.current?.contains?.(active))) {
          event.preventDefault?.()
          last.focus?.()
          return
        }
        if (event.shiftKey !== true && (active === last || !rootRef.current?.contains?.(active))) {
          event.preventDefault?.()
          first.focus?.()
        }
      }
      doc.addEventListener('keydown', onKey, true)
      return () => doc.removeEventListener('keydown', onKey, true)
    }, [])

    // 翻页只在该快照内进行,之后再追加的日志不纳入本次结果
    const goPage = (nextPage) => {
      const id = snapshotRef.current
      if (typeof id !== 'string') return
      const ticket = ++ticketRef.current
      void clientRef.current.page({ snapshotId: id, page: nextPage }).then((result) => {
        if (aliveRef.current === false || ticketRef.current !== ticket) return
        if (result?.ok !== true) {
          setView(result?.code === 'log/invalid-cursor' ? staleOf(DEEP_MESSAGE.cleared, true) : deepFailureOf(result))
          return
        }
        setPage(nextPage)
        setView((previous) => ({ ...previous, view: DEEP_VIEW.results, result: { ...previous.result, page: result.page }, context: undefined }))
      }).catch(error => {
        if (aliveRef.current && ticketRef.current === ticket) setView(deepFailureOf({ code: 'internal', reason: error.message }))
      })
    }

    // 重新搜索:按搜索条此刻的关键词与选项、按此刻的选择重新发起
    useEffect(() => {
      if (!view.context) return
      const root = rootRef.current
      root?.querySelector('[data-deep="context-hit"]')?.scrollIntoView?.({ block: 'center' })
      root?.querySelector(`[data-index="${view.context.matchIndex}"]`)?.scrollIntoView?.({ block: 'nearest' })
    }, [view.context])
    const rescan = () => start({ runId, pattern: query, options: flags })
    const dirty = query !== frozenRef.current.pattern || Object.keys(flags).some(key => flags[key] !== !!frozenRef.current.options[key])
    const controls = h('div', { key: 'controls', className: 'rd-deep__controls' },
      h('input', { type: 'search', value: query, placeholder: '搜索当前运行保留的日志', 'aria-label': '高级搜索关键词', 'data-deep': 'query',
        onKeyDown: event => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229 || event.repeat) return
          event.preventDefault()
          if (runId && query.trim()) rescan()
        },
        onChange: e => setQuery(e.target.value) }),
      h('button', { type: 'button', className: 'rd-button', disabled: !runId || !query.trim(), 'data-deep': 'rescan', onClick: rescan }, dirty || view.view === 'idle' ? '搜索' : '重新搜索'),
      h('div', { className: 'rd-deep__flags' }, ...[['caseSensitive', '区分大小写'], ['wholeWord', '全词'], ['regex', '正则']].map(([key, label]) =>
        h('button', { key, type: 'button', className: 'rd-button', 'data-deep': key, 'aria-pressed': flags[key], onClick: () => setFlags(old => ({ ...old, [key]: !old[key] })) }, label))),
      dirty && view.result ? h('small', { role: 'status' }, `条件已修改，当前结果仍为「${frozenRef.current.pattern}」`) : null)

    return h('div', { ref: rootRef, className: 'rd-deep-root', tabIndex: -1, onKeyDown: undefined }, renderDeep(h, {
      controls,
      locate: onLocate && (item => {
        const context = view.context
        const cuts = new Map(context.truncated?.map(cut => [cut.lineIndex, cut]))
        const lines = context.lines.map((text, index) => ({ line: item.line - context.matchLine + index, text, truncated: cuts.get(index) }))
        if (!onLocate({ item, lines, query: frozenRef.current, runSeq: context.runSeq })) {
          setView(staleOf('命中位置已失效或被截短，请重新搜索或查看原始日志', true))
          return
        }
        close()
      }),
      back: () => {
        ticketRef.current++
        setView(previous => ({ ...previous, context: undefined, contextFor: undefined }))
      },
      view,
      page,
      frozen: frozenRef.current,
      runId,
      rescan,
      close,
      goPage,
      closeButtonRef,
      // 模态框打开期间点击遮罩/空白处不改变焦点归属(焦点留在模态框内)
      onMouseDown: (event) => event.preventDefault?.(),
      // 点结果:在模态框内打开命中行前后各至多 20 行的上下文,上下文取自快照
      onItem: (item) => {
        const id = snapshotRef.current
        if (typeof id !== 'string') return
        const ticket = ++ticketRef.current
        const targetPage = Math.ceil(item.index / SEARCH_PAGE_SIZE)
        void Promise.all([
          clientRef.current.context({ snapshotId: id, matchIndex: item.index }),
          targetPage === page ? null : clientRef.current.page({ snapshotId: id, page: targetPage }),
        ]).then(([result, list]) => {
          if (aliveRef.current === false || ticketRef.current !== ticket) return
          if (list && !list.ok) return setView(deepFailureOf(list))
          if (result?.ok !== true) {
            setView(deepFailureOf(result))
            return
          }
          setPage(targetPage)
          setView(previous => ({ ...previous, result: list ? { ...previous.result, page: list.page } : previous.result, context: result, contextFor: item.index }))
        }).catch(error => {
          if (aliveRef.current && ticketRef.current === ticket) setView(deepFailureOf({ code: 'internal', reason: error.message }))
        })
      },
    }))
  }
  return DeepSearchModal
}

// 「失效」档:结果区只剩原因与「重新搜索」,rescan 为假表示新选择没有 runId
const staleOf = (text, rescan, tail = null) => ({ view: DEEP_VIEW.stale, text, rescan, tail })

/**
 * 打开一条命中的上下文窗口。上下文一律取自快照,不读活文件:
 * 命中行前后各至多 20 行,被截短的行带 truncated 标记(含该行在 lines 里的下标)。
 * 点击结果在模态框内打开,不混入日志滚动内容,也不新开窗口。
 */
export function openContext({ client, snapshotId, item, setView }) {
  void client.context({ snapshotId, matchIndex: item.index }).then((result) => {
    if (result?.ok !== true) {
      setView(deepFailureOf(result))
      return
    }
    setView((previous) => ({ ...previous, context: result, contextFor: item.index }))
  })
}

const headOf = (h, view, frozen, close, extra = [], closeRef = null) => {
  const children = [h('div', { key: 'title', className: 'rd-deep__title' }, '深度搜索')]
  children.push(...extra)
  if (view.view === DEEP_VIEW.results) {
    children.push(h('span', { key: 'options', className: 'rd-muted', 'data-deep': 'options' }, optionsTextOf(frozen.options)))
  }
  children.push(h('button', { key: 'close', ref: closeRef, type: 'button', className: 'rd-button rd-deep__close', title: '关闭深度搜索', 'aria-label': '关闭深度搜索', 'data-deep': 'close', onClick: close }, '×'))
  return h('div', { key: 'head', className: 'rd-deep__head' }, children)
}

// 一条命中:行号、摘要、被截掉的尾部标注。摘要已经剥离 ANSI、去掉首尾空白并截到 200 字
const itemOf = (h, item, onItem) =>
  h('button', {
    key: `item-${item.index}`,
    type: 'button',
    className: 'rd-deep__item',
    'data-deep': 'item',
    'data-index': String(item.index),
    onClick: () => onItem?.(item),
  }, [
    h('span', { key: 'position', className: 'rd-muted' }, `行 ${item.line} · 列 ${item.column}`),
    h('span', { key: 'summary', className: 'rd-deep__summary' }, item.summary),
    item.inTruncatedTail === true ? h('span', { key: 'tail', className: 'rd-warn', 'data-deep': 'tail' }, '需打开原始文件') : null,
  ])

// 上下文窗口:命中行按 matchLine 下标高亮,被截短的行按 truncated[].lineIndex 标出字节偏移
function contextOf(h, context) {
  const rows = context.lines ?? []
  const truncated = new Map((context.truncated ?? []).map((entry) => [entry.lineIndex, entry]))
  return [
    h('div', { key: 'ctx-title', className: 'rd-deep__detail', 'data-deep': 'context-title' }, `第 ${context.matchIndex} 处命中的上下文`),
    h('div', { key: 'ctx', className: 'rd-deep__context' }, rows.map((text, index) => {
      const cut = truncated.get(index)
      return h('div', {
        key: `ctx-${index}`,
        className: index === context.matchLine ? 'rd-log-line rd-deep__context-line rd-deep__context-line--hit' : 'rd-log-line rd-deep__context-line',
        'data-deep': index === context.matchLine ? 'context-hit' : 'context-line',
      }, [
        h('span', { key: 'text', className: 'rd-log-text' }, text),
        cut === undefined ? null : h('span', { key: 'cut', className: 'rd-warn', 'data-deep': 'truncated' }, `已截短：字节偏移 ${cut.byteOffset}，保留 ${cut.shownBytes} / ${cut.totalBytes} 字节`),
      ])
    })),
  ]
}

// 结果区。四种形态互斥,一次只画一种
function renderDeep(h, { view, page, frozen, controls, locate, back, close, goPage, onItem, closeButtonRef = null }) {
  const shell = ([head, ...body]) => h('div', { className: 'rd-deep', role: 'dialog', 'aria-modal': 'true', 'aria-label': '深度搜索', 'data-deep': 'modal' }, head, controls, ...body)
  if (view.view === 'idle') return shell([headOf(h, view, frozen, close, [], closeButtonRef), h('div', { className: 'rd-empty' }, '输入关键词后按回车或点击搜索')])
  if (view.view === DEEP_VIEW.searching) {
    return shell([headOf(h, view, frozen, close, [], closeButtonRef), h('div', { key: 'wait', className: 'rd-muted', 'data-deep': 'searching' }, DEEP_MESSAGE.searching)])
  }
  if (view.view === DEEP_VIEW.failed) {
    return shell([
      headOf(h, view, frozen, close, [], closeButtonRef),
      h('div', { key: 'fail', className: 'rd-log-error', 'data-deep': 'error' }, view.text),
      view.tail === null ? null : h('div', { key: 'tail', className: 'rd-muted rd-deep__detail', 'data-deep': 'reason' }, view.tail),
    ])
  }
  if (view.view === DEEP_VIEW.stale) {
    return shell([
      headOf(h, view, frozen, close, [], closeButtonRef),
      h('div', { key: 'stale', className: 'rd-log-error', 'data-deep': 'stale' }, view.text),
      view.tail === null ? null : h('div', { key: 'tail', className: 'rd-muted rd-deep__detail', 'data-deep': 'reason' }, view.tail),
    ])
  }
  const result = view.result
  // 命中数是具体数字或「超过 1000 条」:totalMatches 为 null 当且仅当扫描停在第 1001 条
  const truncated = result.totalMatches === null
  const count = truncated ? `超过 ${result.truncatedAt ?? SEARCH_TRUNCATED_AT} 条` : `${result.totalMatches} 条`
  const items = result.page?.items ?? []
  const lastPage = Math.max(1, Math.ceil((result.totalMatches ?? result.truncatedAt ?? SEARCH_TRUNCATED_AT) / SEARCH_PAGE_SIZE))
  const window = typeof result.windowStart === 'number' ? `保留窗口从第 ${result.windowStart} 行起` : null
  const list = items.length === 0
    ? [
        h('div', { key: 'empty', className: 'rd-empty', 'data-deep': 'empty' }, DEEP_MESSAGE.empty),
        window === null ? null : h('div', { key: 'window', className: 'rd-muted rd-deep__detail', 'data-deep': 'window' }, window),
      ]
    : [h('div', { key: `list-${page}`, className: 'rd-deep__list' }, items.map((item) => itemOf(h, item, onItem)))]
  const index = view.context?.matchIndex
  const active = items.find(item => item.index === index)
  const limit = result.totalMatches ?? result.truncatedAt ?? SEARCH_TRUNCATED_AT
  const context = view.context === undefined ? [] : [
    h('div', { key: 'steps', className: 'rd-deep__pager' },
      h('button', { type: 'button', className: 'rd-button', 'data-deep': 'prev-hit', disabled: index <= 1, onClick: () => onItem({ index: index - 1 }) }, '上一处'),
      h('button', { type: 'button', className: 'rd-button', 'data-deep': 'next-hit', disabled: index >= limit, onClick: () => onItem({ index: index + 1 }) }, '下一处'),
      locate && active ? h('button', { type: 'button', className: 'rd-button', 'data-deep': 'locate',
        disabled: active.inTruncatedTail, title: active.inTruncatedTail ? '命中位于截短部分，请查看原始日志' : '在日志区定位这处命中',
        onClick: () => locate(active) }, '定位原文') : null,
      h('button', { type: 'button', className: 'rd-button', 'data-deep': 'back', onClick: back }, '返回列表')),
    ...contextOf(h, view.context),
  ]
  return shell([
    headOf(h, view, frozen, close, [
      h('span', { key: 'count', className: 'rd-muted', 'data-deep': 'count' }, `命中 ${count}`),
      items.length && window ? h('span', { key: 'window', className: 'rd-muted', 'data-deep': 'window' }, window) : null,
    ], closeButtonRef),
    ...list,
    ...context,
    h('div', { key: 'pager', className: 'rd-deep__pager' }, [
      h('span', { key: 'index', className: 'rd-muted', 'data-deep': 'page' }, `第 ${page} / ${lastPage} 页`),
      h('button', { key: 'prev', type: 'button', className: 'rd-button', 'data-deep': 'prev', disabled: page <= 1, onClick: () => goPage(page - 1) }, '上一页'),
      h('button', { key: 'next', type: 'button', className: 'rd-button', 'data-deep': 'next', disabled: result.page?.hasNext !== true, onClick: () => goPage(page + 1) }, '下一页'),
      truncated ? h('span', { key: 'truncated', className: 'rd-warn', 'data-deep': 'truncated' }, DEEP_MESSAGE.truncated) : null,
    ]),
  ])
}
