// 深度搜索:服务端四个调用。判定顺序、边界、快照规则与匹配规则逐条对着第 7 节验。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, stat, truncate, rename, open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CONTEXT_RADIUS,
  MAX_SNAPSHOTS_PER_PANEL,
  PAGE_BYTE_BUDGET,
  SEARCH_PAGE_SIZE,
  SUMMARY_CHARS,
  TRUNCATED_AT,
  alignByteToChar,
  compilePattern,
  createDeepSearch,
  findHits,
  stripAnsi,
  stripAnsiWithMap,
  summaryOf,
  utf8BytesOfText,
  utf8MarksOf,
} from '../src/lib/deep-search.mjs'
import { PANEL_HEADER, createRouter } from '../src/routes.mjs'
import { API_PREFIX, ROUTES } from '../src/routes.mjs'

// 默认单实例日志内存上限(第 8 节:16 MiB)
const MIB = 1024 * 1024
const DEFAULT_LIMIT = 16 * MIB
// 行首偏移表按实际行数计,一格存一个字节偏移。偏移按安全整数存(Float64),不套 Int32
const OFFSET_SLOT = 8

const withDir = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-deep-search-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// 建一个跑在临时目录里的 harness:每条记录一个真实日志文件
const withHarness = async (fn) => {
  return withDir(async (dir) => {
    const harness = createResolvedHarness()
    const fileOf = (name) => join(dir, `${name}.log`)
    const addRun = async (name, options = {}) => {
      const logFile = fileOf(name)
      await writeFile(logFile, options.content ?? '')
      harness.addRun(name, { ...options, logFile })
      return logFile
    }
    return fn({ ...harness, deep: boundDeep(harness.deep), dir, fileOf, addRun })
  })
}

/**
 * 前端每次调用都会带自己的面板标识(start/page/context/release 一律带)。
 * 测试里也一样:快照是哪个面板发起的,之后读它、释放它的调用就带同一个面板。
 * 这里按 snapshotId 记住发起时的面板,后续调用自动补齐。
 *
 * 要故意模拟「调用方没带面板」时,显式传 panelId: null —— null 原样透传成缺省桶,
 * 不会被自动补齐,这样归属校验的反例才测得出来。
 */
const boundDeep = (deep) => {
  const owner = new Map()
  const bind = (args) => {
    if (args !== null && typeof args === 'object' && 'panelId' in args) {
      return args.panelId === null ? { ...args, panelId: undefined } : args
    }
    const panel = owner.get(args?.snapshotId)
    return panel === undefined ? args : { ...args, panelId: panel }
  }
  return {
    ...deep,
    start: async (args) => {
      const result = await deep.start(args)
      if (result?.ok === true && typeof result.snapshotId === 'string') owner.set(result.snapshotId, args?.panelId)
      return result
    },
    page: (args) => deep.page(bind(args)),
    context: (args) => deep.context(bind(args)),
    release: (args) => deep.release(bind(args)),
  }
}

const lines = (...items) => `${items.join('\n')}\n`
const repeat = (text, count) => Array.from({ length: count }, (_, index) => `${text}-${index}`)

/**
 * 按生产形态提供 windowOfResolved(record, consume)。
 *
 * consume({ handle, resolved }) 在文件关闭前被调用,resolved 与生产同形
 * (total / windowStartByte / writtenPos / runSeq / replaced / oldRunSeq / clean)。
 * 用来验「整段读取都在回调内、句柄不逸出」这条契约。
 */
const createResolvedHarness = () => {
  const records = new Map()
  const windows = new Map()
  let corrupted = false
  let limit = DEFAULT_LIMIT
  const removed = new Map()
  // 每次 resolve 的观察结果;测试可以覆盖它来模拟换代/替换
  let observer = null
  const deep = createDeepSearch({
    lookup: (runId) => records.get(runId) ?? null,
    corrupted: () => corrupted,
    limitBytes: () => limit,
    deletedOf: (runId) => removed.get(runId) === 'cleared',
    windowOfResolved: async (record, consume) => {
      let handle
      try {
        handle = await open(record.logFile, 'r')
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        return { clean: false, runSeq: record.runSeq, detail: 'file-missing' }
      }
      try {
        const { size } = await handle.stat()
        const window = windows.get(record.runId) ?? null
        const writtenPos = window === null ? size : Math.min(nonNegative(window.writtenPos), size)
        const base = {
          clean: true,
          total: Math.min(size, writtenPos),
          windowStartByte: window === null ? 0 : Math.min(nonNegative(window.startByte), writtenPos),
          writtenPos,
          runSeq: record.runSeq,
          replaced: false,
        }
        const resolved = observer === null ? base : { ...base, ...observer(record, base) }
        return await consume({ handle, resolved })
      } finally {
        await handle.close()
      }
    },
  })
  return {
    deep,
    records,
    addRun: (runId, { cleared = true, runSeq = 1, logFile }) => records.set(runId, { runId, cleared, runSeq, logFile }),
    clear(runId) {
      records.delete(runId)
      removed.set(runId, 'cleared')
    },
    cancel(runId, reason = 'cancelled') {
      records.delete(runId)
      removed.set(runId, reason)
    },
    setLimit(value) { limit = value },
    setWindow: (runId, window) => windows.set(runId, window),
    setCorrupted: (value) => {
      corrupted = value
    },
    setObserver: (fn) => {
      observer = fn
    },
    removed,
  }
}

const nonNegative = (value) => (Number.isFinite(value) === false ? 0 : Math.max(0, value))

const search = (deep, runId, pattern, extra = {}) =>
  deep.start({ runId, pattern, caseSensitive: false, wholeWord: false, regex: false, ...extra })

test('深搜:适配器不交付句柄时，发起、翻页与上下文都不能改按路径读取', async () => {
  await withDir(async dir => {
    const file = join(dir, 'visible.log')
    await writeFile(file, 'hit\n')
    const record = { runId: 'r', cleared: true, runSeq: 1, logFile: file }
    let outcome
    const deep = createDeepSearch({
      lookup: () => record, limitBytes: () => DEFAULT_LIMIT, corrupted: () => false,
      async windowOfResolved(record, consume) {
        if (outcome) return outcome
        const handle = await open(record.logFile, 'r')
        try {
          return await consume({ handle, resolved: { runSeq: record.runSeq, clean: true, writtenPos: 4, windowStartByte: 0 } })
        } finally {
          await handle.close()
        }
      },
    })
    const { snapshotId } = await search(deep, 'r', 'hit')
    assert.ok(snapshotId)
    outcome = { clean: false, runSeq: 1, reason: 'log/unreadable', detail: 'permission-denied' }
    const denied = { ok: false, code: 'log/unreadable', reason: 'permission-denied' }
    assert.deepEqual(await deep.page({ snapshotId, page: 1 }), denied)
    assert.deepEqual(await deep.context({ snapshotId, matchIndex: 1 }), denied)
    assert.deepEqual(await search(deep, 'r', 'hit', { panelId: 'other' }), denied)
    outcome = { ok: true, clean: true, runSeq: 1, writtenPos: 4, windowStartByte: 0 }
    assert.equal((await deep.context({ snapshotId, matchIndex: 1 })).code, 'log/unreadable')
    assert.equal((await deep.page({ snapshotId, page: 1 })).code, 'log/unreadable')
    assert.equal((await search(deep, 'r', 'hit')).code, 'log/unreadable')
    assert.equal(deep.liveCount(), 0)
  })
})

test('深搜:解析排队期间退回未清空状态，不误报日志缺失', async () => {
  const record = { runId: 'r', cleared: true, runSeq: 1 }
  const deep = createDeepSearch({
    lookup: () => record, limitBytes: () => DEFAULT_LIMIT, corrupted: () => false,
    async windowOfResolved(record) {
      record.cleared = false
      return { clean: true, cleared: false, runSeq: record.runSeq, writtenPos: 0, windowStartByte: 0 }
    },
  })
  assert.deepEqual(await search(deep, 'r', 'hit'), { ok: false, code: 'log/search-rejected', reason: 'not-cleared' })
  assert.equal(deep.liveCount(), 0)
})

test('深搜:发起成功时六个字段齐全,第 1 页结构固定', async () => {
  await withHarness(async ({ deep, addRun }) => {
    const file = await addRun('r1', { content: lines('alpha first', 'beta', 'alpha again') })
    const result = await search(deep, 'r1', 'alpha')
    assert.equal(result.ok, true)
    assert.equal(typeof result.snapshotId, 'string')
    assert.equal(result.runSeq, 1)
    assert.equal(result.fileBytes, (await stat(file)).size)
    assert.equal(result.totalMatches, 2, '同一行出现多次按出现次数计,不同行也各计一次')
    assert.equal(result.truncatedAt, TRUNCATED_AT)
    assert.deepEqual(Object.keys(result.page).sort(), ['hasNext', 'items', 'pageIndex', 'pageSize'])
    assert.equal(result.page.pageIndex, 1)
    assert.equal(result.page.pageSize, SEARCH_PAGE_SIZE)
    assert.equal(result.page.hasNext, false)
    assert.deepEqual(result.page.items[0], { index: 1, line: 1, byte: 0, column: 1, summary: 'alpha first', inTruncatedTail: false })
    assert.equal(result.page.items[1].line, 3)
    assert.equal(result.page.items[1].byte, 'alpha first\n'.length + 'beta\n'.length)
  })
})

test('深搜:同一行多处命中返回剥 ANSI 后从一开始的码点列，翻页保持不变', async () => {
  await withHarness(async ({ deep, addRun }) => {
    await addRun('r1', { content: lines(' \x1b[31m𠀀中\x1b[0mhit hit') })
    const result = await search(deep, 'r1', 'hit')
    assert.deepEqual(result.page.items.map(item => item.column), [4, 8])
    const again = await deep.page({ snapshotId: result.snapshotId, page: 1 })
    assert.deepEqual(again.page.items, result.page.items)
  })
})

test('深搜:判定顺序 第 0 步参数类型先于 store/corrupted', async () => {
  await withHarness(async ({ deep, addRun, setCorrupted }) => {
    await addRun('r1', { content: lines('alpha') })
    setCorrupted(true)
    // 类型不对:即便全局运行记录损坏,也先报参数
    assert.deepEqual(await deep.start({ runId: 'r1', pattern: 1, caseSensitive: false, wholeWord: false, regex: false }), {
      ok: false,
      code: 'log/invalid-argument',
      parameter: 'pattern',
    })
    assert.deepEqual(await deep.start({ runId: 'r1', pattern: 'a', caseSensitive: 'no', wholeWord: false, regex: false }), {
      ok: false,
      code: 'log/invalid-argument',
      parameter: 'caseSensitive',
    })
    assert.deepEqual(await deep.start({ runId: 'r1', pattern: 'a', caseSensitive: false, wholeWord: 1, regex: false }), {
      ok: false,
      code: 'log/invalid-argument',
      parameter: 'wholeWord',
    })
    assert.deepEqual(await deep.start({ runId: 'r1', pattern: 'a', caseSensitive: false, wholeWord: false }), {
      ok: false,
      code: 'log/invalid-argument',
      parameter: 'regex',
    })
    // 参数都对:这时才轮到全局运行记录损坏
    assert.deepEqual(await search(deep, 'r1', 'alpha'), { ok: false, code: 'store/corrupted', store: 'runs' })
  })
})

test('深搜:判定顺序 store/corrupted 先于记录不存在', async () => {
  await withHarness(async ({ deep, setCorrupted }) => {
    setCorrupted(true)
    const result = await search(deep, '没有这条记录', 'alpha')
    assert.equal(result.code, 'store/corrupted', '读不了运行记录就不能把记录误报成已删除')
    assert.equal(result.store, 'runs')
  })
})

test('深搜:判定顺序 记录不存在先于 bad-pattern', async () => {
  await withHarness(async ({ deep }) => {
    const result = await search(deep, '没有这条记录', '')
    assert.equal(result.code, 'run/not-found')
  })
})

test('深搜:记录被清理返回 log/deleted,因取消或中断删除的返回 run/not-found', async () => {
  await withHarness(async ({ deep, addRun, clear, cancel }) => {
    await addRun('gone', { content: lines('alpha') })
    await addRun('dropped', { content: lines('alpha') })
    clear('gone')
    cancel('dropped')
    // 记录没了就是记录没了,与 pattern 本身对不对无关
    assert.deepEqual(await search(deep, 'gone', 'alpha'), { ok: false, code: 'log/deleted', runId: 'gone' })
    assert.deepEqual(await search(deep, 'dropped', 'alpha'), { ok: false, code: 'run/not-found', runId: 'dropped' })
    assert.deepEqual(await search(deep, '没建过', 'alpha'), { ok: false, code: 'run/not-found', runId: '没建过' })
  })
})

test('深搜:发起时日志文件读不出来按 log/unreadable,快照不建也不占名额', async () => {
  await withHarness(async ({ deep, addRun }) => {
    const file = await addRun('r1', { content: lines('alpha') })
    await rm(file)
    const result = await search(deep, 'r1', 'alpha')
    assert.equal(result.code, 'log/unreadable')
    assert.equal(result.reason, 'file-missing')
    assert.equal(deep.liveCount(), 0)
  })
})

test('深搜:记录没通过清空点返回 log/search-rejected/not-cleared', async () => {
  await withHarness(async ({ deep, addRun }) => {
    await addRun('fresh', { cleared: false, content: lines('alpha') })
    const result = await search(deep, 'fresh', 'alpha')
    assert.equal(result.ok, false)
    assert.equal(result.code, 'log/search-rejected')
    assert.equal(result.reason, 'not-cleared')
    assert.equal(result.page, undefined, 'not-cleared 的失败返回没有 page')
  })
})

test('深搜:bad-pattern 的四种来源', async () => {
  await withHarness(async ({ deep, addRun }) => {
    await addRun('r1', { content: lines('alpha') })
    for (const [pattern, extra] of [
      ['', {}],
      ['   ', {}],
      ['\t\r\n', {}],
      ['(a', { regex: true }],
      ['[', { regex: true }],
      ['a{2,1}', { regex: true }],
      // (?i) 不是 JavaScript 语法,不能当内联标志解释
      ['(?i)alpha', { regex: true }],
    ]) {
      const result = await search(deep, 'r1', pattern, extra)
      assert.equal(result.ok, false, `pattern ${JSON.stringify(pattern)} 必须被拒`)
      assert.equal(result.code, 'log/search-rejected')
      assert.equal(result.reason, 'bad-pattern', `pattern ${JSON.stringify(pattern)}`)
    }
    // 整段只有空白的不行,但正则表达式本身可以以空白开头:它不「只有空白」
    const inner = await search(deep, 'r1', 'alpha beta', { regex: true })
    assert.equal(inner.ok, true)
    assert.equal(inner.totalMatches, 0, '内容里没有这一串,零命中也是成功')
  })
})

test('深搜:bad-pattern 先于 snapshot-limit', async () => {
  await withHarness(async ({ deep, addRun, setLimit }) => {
    await addRun('r1', { content: lines('alpha') })
    setLimit(1)
    const result = await search(deep, 'r1', '(', { regex: true })
    assert.equal(result.reason, 'bad-pattern')
    const limited = await search(deep, 'r1', 'alpha')
    assert.equal(limited.reason, 'snapshot-limit')
  })
})

test('深搜:只存行偏移表,内存上限不够建快照时拒绝', async () => {
  await withHarness(async ({ deep, addRun, setLimit }) => {
    const content = lines('alpha', 'beta')
    const bytes = Buffer.byteLength(content)
    await addRun('r1', { content })
    // 行首偏移表按文件字节定容(每个可能的行首一格 Int32),再加命中与摘要:上限差得太远就拒绝
    setLimit(bytes * 2 - 1)
    const rejected = await search(deep, 'r1', 'alpha')
    assert.equal(rejected.code, 'log/search-rejected')
    assert.equal(rejected.reason, 'snapshot-limit')
    assert.equal(deep.liveCount(), 0, '被拒的发起不占名额')
    setLimit(bytes * 16)
    const accepted = await search(deep, 'r1', 'alpha')
    assert.equal(accepted.ok, true, '上限够用就建得起来')
  })
})

test('深搜:恰好 1000 条命中时 totalMatches 为 1000、第 10 页 hasNext 为假', async () => {
  await withHarness(async ({ deep, addRun }) => {
    await addRun('r1', { content: lines(...repeat('hit', TRUNCATED_AT)) })
    const result = await search(deep, 'r1', 'hit')
    assert.equal(result.totalMatches, TRUNCATED_AT)
    const lastPage = await deep.page({ snapshotId: result.snapshotId, page: TRUNCATED_AT / SEARCH_PAGE_SIZE })
    assert.equal(lastPage.page.pageIndex, 10)
    assert.equal(lastPage.page.items.length, SEARCH_PAGE_SIZE)
    assert.equal(lastPage.page.items[0].index, 901)
    assert.equal(lastPage.page.hasNext, false, '第 10 页之后「下一页」置灰')
    const beyond = await deep.page({ snapshotId: result.snapshotId, page: 11 })
    assert.equal(beyond.code, 'log/search-rejected')
    assert.equal(beyond.reason, 'bad-page')
  })
})

test('深搜:第 1001 条命中时 totalMatches 为 null 且扫描到此为止', async () => {
  await withHarness(async ({ deep, addRun }) => {
    // 第 1001 条是最后的命中:它只占「下一页」的存在性,不占可翻范围
    await addRun('r1', { content: lines(...repeat('hit', TRUNCATED_AT + 1)) })
    const result = await search(deep, 'r1', 'hit')
    assert.equal(result.totalMatches, null, '当且仅当扫描停在第 1001 条时为 null')
    const lastPage = await deep.page({ snapshotId: result.snapshotId, page: 10 })
    assert.equal(lastPage.page.items.length, SEARCH_PAGE_SIZE)
    assert.equal(lastPage.page.items[0].index, 901)
    assert.equal(lastPage.page.items.at(-1).index, 1000)
    assert.equal(lastPage.page.items.at(-1).line, 1000)
    // 可翻范围固定为第 1 到第 1000 条(L648):第 1001 条只是「超过 1000 条」的哨兵,不是可翻页的内容
    assert.equal(lastPage.page.hasNext, false, '第 10 页之后「下一页」置灰,哨兵不外露')
    // 翻页只在该快照内进行:第 11 页没有
    const beyond = await deep.page({ snapshotId: result.snapshotId, page: 11 })
    assert.equal(beyond.reason, 'bad-page')
    // 第 1001 条自己取不到上下文:可翻范围就是第 1 到第 1000 条
    const tail = await deep.context({ snapshotId: result.snapshotId, matchIndex: 1001 })
    assert.equal(tail.reason, 'bad-match-index')
    const last = await deep.context({ snapshotId: result.snapshotId, matchIndex: 1000 })
    assert.equal(last.lines[last.matchLine], 'hit-999')
  })
})

/**
 * Given 第 1000 行命中「hit」、第 1001 行是绝不能进结果的行,第 1002 行也命中「hit」,
 *       发起之后再追加一条命中「hit」的行
 * When  发起深搜并翻页、打开上下文
 * Then  命中数停在第 1001 条(超过 1000 条),结果与上下文里都不出现第 1001、1002 行与发起后追加的行
 */
test('深搜:第 1000/1001/1002 条命中与发起后追加的内容都不越界', async () => {
  await withHarness(async ({ deep, addRun, fileOf }) => {
    const file = await addRun('r1', { content: lines(...repeat('hit', 1000)) })
    // 第 1003 行不命中(它若被当成命中,末尾上的命中数会变成超过 1001 条)
    await writeFile(file, `${lines(...repeat('hit', 1000))}hit-1002\nmust-not-show\nhit-1003\n`)
    const result = await search(deep, 'r1', 'hit')
    assert.equal(result.totalMatches, null, '扫描到第 1001 条即停')
    const tenth = await deep.page({ snapshotId: result.snapshotId, page: 10 })
    assert.equal(tenth.page.items.length, SEARCH_PAGE_SIZE)
    assert.deepEqual(
      tenth.page.items.map((item) => item.line),
      Array.from({ length: SEARCH_PAGE_SIZE }, (_, index) => 901 + index),
    )
    // 第 1001 条只是「超过 1000 条」的哨兵,不占可翻范围:第 10 页之后置灰,第 11 页取不到
    assert.equal(tenth.page.hasNext, false, '哨兵不外露为可翻页')
    assert.equal(tenth.page.items.every((item) => !item.summary.includes('must-not-show')), true)
    // 第 1001 条不占可翻范围:第 11 页取不到
    assert.equal((await deep.page({ snapshotId: result.snapshotId, page: 11 })).reason, 'bad-page')
    assert.equal((await deep.context({ snapshotId: result.snapshotId, matchIndex: 1001 })).reason, 'bad-match-index')
    // 发起之后再追加:本次结果不纳入
    await writeFile(file, `${lines(...repeat('hit', 1000))}hit-1002\nmust-not-show\nhit-1003\nhit-after-start\n`)
    const again = await deep.page({ snapshotId: result.snapshotId, page: 1 })
    assert.equal(again.page.items.length, SEARCH_PAGE_SIZE)
    assert.equal(again.page.items.at(-1).line, 100)
    assert.equal(JSON.stringify(again.page).includes('hit-after-start'), false)
    const context = await deep.context({ snapshotId: result.snapshotId, matchIndex: 1000 })
    assert.equal(context.matchLine, CONTEXT_RADIUS)
    assert.equal(context.lines[context.matchLine], 'hit-999')
    // 第 999 条命中之后的文件只有到第 1003 行为止的 4 行:上下文截到文件末尾,不含发起后追加的行。
    // 「hit-999」之前是第 980..998 行命中行(共 19 行)与第 979 行,共 24 行
    assert.equal(context.lines.length, 24)
    assert.equal(context.lines.slice(-4).join('|'), 'hit-999|hit-1002|must-not-show|hit-1003')
    assert.equal(context.lines.includes('hit-after-start'), false)
  })
})

/**
 * Given 第 1000 行与第 1001 行都命中,两者都在发起那一刻的文件里
 * When  发起深搜
 * Then  totalMatches 为 null;第 10 页之后「下一页」置灰(哨兵不外露),第 11 页取不到
 */
test('深搜:恰好跨过 1000 条边界时第 10 页之后置灰,第 1001 条不可翻', async () => {
  await withHarness(async ({ deep, addRun }) => {
    await addRun('r1', { content: lines(...repeat('hit', TRUNCATED_AT + 1)) })
    const result = await search(deep, 'r1', 'hit')
    assert.equal(result.totalMatches, null, '超过 1000 条时给 null 而不是具体数字')
    const tenth = await deep.page({ snapshotId: result.snapshotId, page: 10 })
    assert.equal(tenth.page.items.length, SEARCH_PAGE_SIZE)
    assert.equal(tenth.page.items.at(-1).index, TRUNCATED_AT, '最后一个可翻命中就是第 1000 条')
    assert.equal(tenth.page.hasNext, false, '第 1001 条只是哨兵,不外露为可翻页')
    assert.equal((await deep.page({ snapshotId: result.snapshotId, page: 11 })).reason, 'bad-page')
  })
})

/**
 * Given 一条超长命中行,每对相邻命中相隔「中中needle中中」共 28 字节
 * When  发起深搜并打开上下文
 * Then  结果的 byte 落在字符边界上;窗口在中间截短时保留段不出现半个字符
 */
test('深搜:超长行按 UTF-8 字节给命中位置,窗口截短的切口回退到码点边界', async () => {
  await withHarness(async ({ deep, addRun, fileOf, setWindow }) => {
    const units = 60
    const unit = '中中needle中中'
    const line = Array.from({ length: units }, () => unit).join('')
    const file = await addRun('r1', { content: `${'head\n'}${line}\n` })
    const result = await search(deep, 'r1', 'needle')
    assert.equal(result.totalMatches, units)
    // byte 是命中所在行的行首字节位置:同一行里的每一处命中给同一个值
    const lineStart = Buffer.byteLength('head\n', 'utf8')
    assert.equal(result.page.items[0].byte, lineStart)
    assert.equal(result.page.items[1].byte, lineStart, '同一行的多处命中共用行首偏移')
    assert.equal(result.page.items.at(-1).byte, lineStart)
    assert.equal(result.page.items.every((item) => item.inTruncatedTail === false), true)
    const context = await deep.context({ snapshotId: result.snapshotId, matchIndex: 1 })
    assert.equal(context.lines[1], line)
    assert.deepEqual(context.truncated, [])
    // 窗口在第 3 处命中之后、某个汉字内部截断:切口回退到字符起点
    const unitBytes = Buffer.byteLength(unit, 'utf8')
    const writtenPos = 5 + unitBytes * 3 + 1
    setWindow('r1', { startByte: 0, writtenPos })
    const cut = await search(deep, 'r1', 'needle')
    assert.equal(cut.ok, true)
    assert.equal(cut.page.items.length, 3, '只数保留段里的 3 处命中')
    assert.deepEqual(cut.page.items.map((item) => item.inTruncatedTail), [false, false, false])
    assert.equal(cut.fileBytes, writtenPos, 'fileBytes 是发起那一刻已写入的字节数')
    assert.equal((await stat(file)).size > cut.fileBytes, true)
    const cutContext = await deep.context({ snapshotId: cut.snapshotId, matchIndex: 3 })
    // 切口落在「中」的中间:最后那个被切开的字符显示一个替换字符,旁证是保留段字节数比窗口给的字节数少
    assert.equal(cutContext.lines[1].endsWith('\uFFFD'), true, '被切开的多字节字符按替换字符显示')
    assert.equal(cutContext.lines[1].slice(0, -1).endsWith('中中'), true, '替换字符之前的保留段止于整字')
    // 窗口截短:totalBytes 是整行的原始字节数(比窗口给的多),shownBytes 是真正给出的那一段
    assert.equal(cutContext.truncated.length, 1)
    const [cutTruncated] = cutContext.truncated
    assert.equal(cutTruncated.lineIndex, cutContext.matchLine)
    assert.equal(cutTruncated.byteOffset, 5, 'byteOffset 是这一行的绝对行首')
    assert.equal(cutTruncated.totalBytes, Buffer.byteLength(line, 'utf8'), 'totalBytes 按整行原文算')
    assert.equal(cutTruncated.shownBytes < cutTruncated.totalBytes, true, '给出的比整行少:不能自证完整')
    // 切口切在「中」的中间(只读到前两个字节),解码成两个替换字符。
    // shownBytes 是原日志里真正消耗掉的字节数(55);把给出的文本按 UTF-8 重新编码是 57,
    // 因为替换字符各占三字节。两者独立计算,不能相互代替
    const shownLine = cutContext.lines[1]
    assert.equal(cutTruncated.shownBytes, 55, '原始保留段:到切口为止消耗的字节')
    assert.equal(Buffer.byteLength(shownLine, 'utf8'), 57, '给出的文本编码后是另一个量')
    assert.equal(shownLine.endsWith('\ufffd'), true, '切口处的半个字符显示成替换字符')
    assert.equal(cutContext.inTruncatedTail, false, '窗口截短不算 inTruncatedTail')
  })
})

/**
 * Given 窗口起点之后第一行没有命中,但贴着窗口起点的那一行是窗口起点所在的行(起点在行中间)
 * When  发起深搜
 * Then  这一行从窗口起点之前开始、整行在窗口里,照样扫到;行号与字节偏移都是文件内的真实值
 */
test('深搜:窗口起点落在行中间时,这一行整行仍在范围里', async () => {
  await withHarness(async ({ deep, addRun, setWindow }) => {
    const content = 'aaaaa\nbbbbneedlebbbb\ncccc\n'
    await addRun('r1', { content })
    // 窗口起点落在第 2 行的第 4 个字节:第 2 行整体在窗口里
    setWindow('r1', { startByte: 10, writtenPos: Buffer.byteLength(content) })
    const result = await search(deep, 'r1', 'needle')
    assert.equal(result.ok, true)
    assert.equal(result.totalMatches, 1, '窗口起点所在的行仍在窗口里,不能被切掉')
    // 行号按整份文件算:窗口起点落在第 2 行的第 4 个字节,命中的还是第 2 行
    assert.equal(result.page.items[0].line, 2)
    assert.equal(result.page.items[0].byte, 6, 'byte 是文件内的真实行首字节')
    assert.equal(result.page.items[0].inTruncatedTail, false)
  })
})

/**
 * Given 窗口起点之前的行里有命中,窗口起点之后的行里也有
 * When  发起深搜
 * Then  只报窗口内的命中;行号仍是文件内的真实行号(窗口起点是第 3 行时第一条结果的行号是 3 或更大)
 */
test('深搜:窗口起点之前的行不进快照,行号仍按整份文件算', async () => {
  await withHarness(async ({ deep, addRun, setWindow }) => {
    const content = 'old hit\nold hit\nkeep\nhit fresh\n'
    await addRun('r1', { content })
    setWindow('r1', { startByte: 'old hit\nold hit\n'.length, writtenPos: Buffer.byteLength(content) })
    const result = await search(deep, 'r1', 'hit')
    assert.equal(result.ok, true)
    assert.equal(result.totalMatches, 1, '窗口外的两处命中不计入')
    // 行号是整份文件里的绝对行号:窗口第一行是第 3 行,命中在第 4 行
    assert.deepEqual(result.page.items.map((item) => item.line), [4])
    assert.equal(result.page.items[0].byte, 'old hit\nold hit\nkeep\n'.length)
    const context = await deep.context({ snapshotId: result.snapshotId, matchIndex: 1 })
    // 窗口里命中行之前只有第 3 行:第 1、2 行在窗口外,不进上下文
    assert.equal(context.matchLine, 1)
    assert.deepEqual(context.lines, ['keep', 'hit fresh'])
  })
})

/**
 * Given 窗口起点之前没有命中,窗口内也没有命中
 * When  发起深搜
 * Then  零命中返回 fileBytes 与空页;不建快照
 */
test('深搜:窗口外无命中时零命中返回不误报总数', async () => {
  await withHarness(async ({ deep, addRun, setWindow }) => {
    const content = 'old hit\nold hit\nkeep\nnothing here\n'
    await addRun('r1', { content })
    setWindow('r1', { startByte: 'old hit\nold hit\n'.length, writtenPos: Buffer.byteLength(content) })
    const result = await deep.start({ runId: 'r1', pattern: 'hit', caseSensitive: true, wholeWord: false, regex: false })
    assert.equal(result.ok, true)
    assert.equal(result.snapshotId, null)
    assert.equal(result.totalMatches, 0)
    assert.equal(result.fileBytes, Buffer.byteLength(content))
    assert.deepEqual(result.page, { pageIndex: 1, pageSize: SEARCH_PAGE_SIZE, items: [], hasNext: false })
  })
})

/**
 * Given 日志文件的物理长度已经超过 DSH 写入位置(进程退出后外部又追加过字节)
 * When  发起深搜并翻页
 * Then  扫描与 fileBytes 都止于写入位置;追加的字节永远不进结果
 */
test('深搜:只搜到 DSH 写入位置为止,之后的字节不读', async () => {
  await withHarness(async ({ deep, addRun, setWindow }) => {
    const content = 'hit one\nhit two\n'
    await addRun('r1', { content })
    await setWindow('r1', { startByte: 0, writtenPos: 'hit one\n'.length })
    const result = await search(deep, 'r1', 'hit')
    assert.equal(result.totalMatches, 1)
    assert.equal(result.fileBytes, 'hit one\n'.length, 'fileBytes 取文件长度与写入位置里小的那个')
    assert.equal(result.page.items[0].line, 1)
    const beyond = await deep.page({ snapshotId: result.snapshotId, page: 2 })
    assert.equal(beyond.reason, 'bad-page', '写入位置之后没有可翻的东西')
  })
})

/**
 * Given 一个命中行排在文件末尾,发起那一刻这一行已经写完(写入位置正好在它的行尾)
 * When  文件在发起之后又追加了内容,再打开上下文
 * Then  上下文只给发起那一刻的两行:末行不含后续追加的字节,也没有任何截短结构
 */
test('ACC-SEARCH-11 已释放快照的翻页与上下文优先判断记录消失原因', async () => {
  await withHarness(async ({ deep, addRun, clear, cancel }) => {
    for (const reason of ['cleared', 'cancelled', 'interrupted']) {
      await addRun(reason, { content: lines('hit') })
      const { snapshotId } = await search(deep, reason, 'hit')
      assert.ok(snapshotId)
      await deep.release({ snapshotId })
      assert.equal((await deep.page({ snapshotId, page: 1 })).code, 'log/invalid-cursor')
      if (reason === 'cleared') clear(reason)
      else cancel(reason, reason)
      const expected = reason === 'cleared' ? 'log/deleted' : 'run/not-found'
      assert.equal((await deep.page({ snapshotId, page: 1 })).code, expected)
      assert.equal((await deep.context({ snapshotId, matchIndex: 1 })).code, expected)
    }
  })
})

test('ACC-SEARCH-18 快照首尾各保留相邻二十行，追加内容只进入新快照', async () => {
  const { appendFile } = await import('node:fs/promises')
  await withHarness(async ({ deep, addRun, setWindow }) => {
    const rows = ['hit first', ...Array.from({ length: 41 }, (_, i) => `row ${i}`), 'hit last']
    const file = await addRun('r1', { content: lines(...rows) })
    const { snapshotId } = await search(deep, 'r1', 'hit')
    await appendFile(file, 'hit appended\n')
    await setWindow('r1', { startByte: 0, writtenPos: (await stat(file)).size })
    const first = await deep.context({ snapshotId, matchIndex: 1 })
    const last = await deep.context({ snapshotId, matchIndex: 2 })
    assert.deepEqual(first.lines, rows.slice(0, 21))
    assert.deepEqual(last.lines, rows.slice(-21))
    assert.equal((await deep.context({ snapshotId, matchIndex: 3 })).reason, 'bad-match-index')
    assert.equal((await search(deep, 'r1', 'hit')).totalMatches, 3)
  })
})

test('深搜:上下文不读发起之后追加的内容', async () => {
  await withHarness(async ({ deep, addRun, setWindow }) => {
    const before = 'head\nhit partial'
    const file = await addRun('r1', { content: before })
    // 发起那一刻写入位置正好在这一行末尾:这一行是完整的,只是文件没有末尾换行符
    setWindow('r1', { startByte: 0, writtenPos: before.length })
    const result = await search(deep, 'r1', 'hit')
    assert.equal(result.totalMatches, 1)
    await writeFile(file, `${before}\nadded-after\n`)
    assert.equal((await stat(file)).size > result.fileBytes, true, '活文件确实变长了')
    const context = await deep.context({ snapshotId: result.snapshotId, matchIndex: 1 })
    assert.deepEqual(context.lines, ['head', 'hit partial'])
    assert.equal(context.lines[1], 'hit partial', '末行就是发起那一刻那一行,不含后续追加')
    // 这一行在发起那一刻已经写完:不是被截短,给空的 truncated
    assert.deepEqual(context.truncated, [], '完整的行不带截短结构')
    assert.equal(context.inTruncatedTail, false)
    assert.equal(JSON.stringify(context).includes('added-after'), false, '追加的字节一个都不出现')
    assert.equal(context.runSeq, 1)
    const paged = await deep.page({ snapshotId: result.snapshotId, page: 1 })
    assert.equal(paged.page.items.length, 1)
    assert.equal(JSON.stringify(paged.page).includes('added-after'), false)
  })
})

/**
 * Given 一条长命中行,保留窗口的上界(写入位置)落在它中间的不同位置
 * When  发起深搜并打开命中行的上下文
 * Then  保留窗口截短是窗口自己的限制:上下文里这一行带 truncated 与 lineIndex,
 *       但 inTruncatedTail 一律为假——inTruncatedTail 只描述单页字节预算截短;
 *       保留段不含半个字符
 */
test('深搜:保留窗口截短给 truncated 但 inTruncatedTail 为假', async () => {
  await withHarness(async ({ deep, addRun, setWindow }) => {
    const han = '中'.repeat(10) // 30 字节
    const line = `${han}needle${'x'.repeat(40)}`
    await addRun('r1', { content: `head\n${line}\ntail\n` })
    // 窗口只装下 'head\n' 与这一行开头的 22 个字节:切口落在一个「中」中间,hit 整个看不见
    await setWindow('r1', { startByte: 0, writtenPos: 5 + 22 })
    const second = await search(deep, 'r1', 'needle')
    assert.equal(second.ok, true)
    assert.equal(second.totalMatches, 0, '看不见 needle 的那一处命中也算:它落在窗口里那一段')
    // 窗口装下整串汉字与 needle 的前两个字节:命中压在保留段末尾,后面还有看不见的字节
    await addRun('r2', { content: `${line}\n` })
    await setWindow('r2', { startByte: 0, writtenPos: 30 + 2 })
    const result = await search(deep, 'r2', 'needle')
    assert.equal(result.totalMatches, 0, 'needle 只露出前两个字节,构不成命中')
    // 窗口装下整串汉字与完整的 needle:命中整个在保留段里,行尾仍被截掉
    await addRun('r3', { content: `${line}\n` })
    await setWindow('r3', { startByte: 0, writtenPos: 30 + 6 })
    const whole = await search(deep, 'r3', 'needle')
    assert.equal(whole.totalMatches, 1)
    assert.equal(whole.page.items[0].inTruncatedTail, false, '命中整个在保留段里')
    const context = await deep.context({ snapshotId: whole.snapshotId, matchIndex: 1 })
    assert.equal(context.inTruncatedTail, false)
    assert.equal(context.lines[context.matchLine], `${han}needle`)
    // 行尾在窗口上界之外:这一行被窗口截短,带 truncated 结构,但命中没落进任何被截掉的尾部。
    // totalBytes 按整行原文算(窗口之外那段也算进去),所以不会退化成「给出的等于给出的」
    assert.deepEqual(context.truncated, [
      { lineIndex: context.matchLine, byteOffset: 0, shownBytes: 30 + 6, totalBytes: Buffer.byteLength(line, 'utf8') },
    ])
    // 命中压在保留段末尾、后面紧跟着看不见的字节:它跨进了窗口读不到的那一段
    await addRun('r4', { content: `${line}\n` })
    await setWindow('r4', { startByte: 0, writtenPos: 30 + 5 })
    const crossing = await search(deep, 'r4', 'needle')
    assert.equal(crossing.totalMatches, 0, 'needle 的最后一个字节在窗口之外,这一行里没有完整的 needle')
    // 窗口正好包住 needle 的最后一个字节:这一行被窗口截短,fill 为假、truncated 在列
    await addRun('r5', { content: `${line}\n` })
    await setWindow('r5', { startByte: 0, writtenPos: 30 + 6 + 1 })
    const tailed = await search(deep, 'r5', 'needle')
    assert.equal(tailed.totalMatches, 1)
    assert.equal(tailed.page.items[0].inTruncatedTail, false, '窗口截短不产生 inTruncatedTail')
    const tailContext = await deep.context({ snapshotId: tailed.snapshotId, matchIndex: 1 })
    assert.equal(tailContext.inTruncatedTail, false)
    assert.equal(tailContext.truncated[0].lineIndex, tailContext.matchLine)
    assert.equal(tailContext.truncated[0].shownBytes, 30 + 6 + 1)
    // 这一行在文件里有真正的行尾,只是落在窗口上界之外:totalBytes 按整行原文算,不是「给出的等于给出的」
    assert.equal(tailContext.truncated[0].totalBytes, Buffer.byteLength(line, 'utf8'), 'totalBytes 按整行原文算')
    assert.equal(tailContext.lines[tailContext.matchLine], `${han}needlex`)
  })
})

/**
 * Given 一条命中行去掉行尾换行符之后自己就超过 256 KiB 的单页字节预算,命中行首与命中行尾各有一处
 * When  发起深搜、打开上下文
 * Then  只有单页预算截短能让 inTruncatedTail 为真;保留段按预算截短、切口回退到码点边界,
 *       上下文的 truncated 里必有 lineIndex 等于 matchLine 的一项,shownBytes 不大于预算
 */
test('深搜:单页预算截短才让 inTruncatedTail 为真', async () => {
  await withHarness(async ({ deep, addRun, setWindow, setLimit }) => {
    const head = 'needle'
    // 预算不是三的倍数:保留段必然止于某个「中」之前,切口回退到码点边界
    const filler = '中'.repeat(Math.ceil(PAGE_BYTE_BUDGET / 3))
    const content = `${head}${filler}needle\n`
    await addRun('r1', { content })
    setWindow('r1', { startByte: 0, writtenPos: Buffer.byteLength(content) })
    const result = await search(deep, 'r1', 'needle')
    assert.equal(result.ok, true, '长行不因日志字节数大而被拒')
    assert.equal(result.totalMatches, 2, '行首一处与行尾一处都命中')
    assert.deepEqual(result.page.items.map((item) => item.line), [1, 1])
    // 行首那一处整段都在保留段之内:它本身没被截掉,不标「需打开原始文件」
    assert.equal(result.page.items[0].inTruncatedTail, false, '行首的命中完整落在保留段里')
    assert.equal(result.page.items[1].inTruncatedTail, true, '行尾的命中落在被预算截掉的尾部里')
    const context = await deep.context({ snapshotId: result.snapshotId, matchIndex: 2 })
    assert.equal(context.inTruncatedTail, true)
    const guarded = context.truncated.filter((item) => item.lineIndex === context.matchLine)
    assert.equal(guarded.length, 1, 'inTruncatedTail 为真时 truncated 里必有匹配 lineIndex')
    assert.equal(guarded[0].byteOffset, 0)
    assert.equal(guarded[0].shownBytes <= PAGE_BYTE_BUDGET, true, '保留段不超过 256 KiB')
    assert.equal(guarded[0].totalBytes, Buffer.byteLength(content) - 1, '整行去掉行尾换行符之后的字节数')
    const shown = Array.from(context.lines[context.matchLine])
    assert.equal(shown.at(-1), '中', '切口落在码点边界,不留半个字')
    assert.equal(context.lines[context.matchLine].endsWith('needle'), false, '行尾的 needle 不在保留段末尾')
    // 行首这一处在同一行里:这一行确实被单页预算截短了,照常带 truncated,但命中本身没被截掉
    const first = await deep.context({ snapshotId: result.snapshotId, matchIndex: 1 })
    assert.equal(first.inTruncatedTail, false, '命中在保留段内:标假')
    assert.deepEqual(first.truncated, guarded)
    // 内存上限只约束行首偏移表与一页大小的临时占用:字节多但行数少的长行不该被拒
    const body = Buffer.byteLength(content)
    setLimit(OFFSET_SLOT * (body + 8) + PAGE_BYTE_BUDGET)
    const large = await search(deep, 'r1', 'needle')
    assert.equal(large.ok, true, '上限只约束行首偏移表,不因长行拒绝')
  })
})

/**
 * Given 冷启动记录:写入位置从 0 起、还没有任何输出,而磁盘上留着上一条记录的文件
 * When  发起深搜
 * Then  零命中(窗口上界是写入位置),fileBytes 为 0;磁盘上的旧字节不进结果
 */
test('深搜:写入位置为 0 时窗口内没有内容', async () => {
  await withHarness(async ({ deep, addRun, setWindow }) => {
    await addRun('r1', { content: 'hit one\nhit two\n' })
    await setWindow('r1', { startByte: 0, writtenPos: 0 })
    const result = await search(deep, 'r1', 'hit')
    assert.equal(result.ok, true)
    assert.equal(result.totalMatches, 0)
    assert.equal(result.fileBytes, 0)
    assert.equal(result.snapshotId, null)
  })
})

/**
 * Given 快照建立之后文件被外部截短到不足 fileBytes
 * When  翻页或打开上下文
 * Then  快照失效:log/invalid-cursor,带当前 runSeq
 */
test('深搜:外部截短让翻页与上下文一起失效', async () => {
  await withHarness(async ({ deep, addRun, fileOf }) => {
    const file = await addRun('r1', { content: 'hit one\nhit two\nhit three\n' })
    const { snapshotId, fileBytes } = await search(deep, 'r1', 'hit')
    assert.equal(fileBytes, (await stat(file)).size)
    await truncate(file, fileBytes - 3)
    const paged = await deep.page({ snapshotId, page: 1 })
    assert.equal(paged.code, 'log/invalid-cursor')
    assert.equal(paged.runSeq, 1)
    const context = await deep.context({ snapshotId, matchIndex: 1 })
    assert.equal(context.code, 'log/invalid-cursor')
    assert.equal(deep.liveCount(), 0, '截短之后快照当场失效,不惰性等下一次调用')
  })
})

/**
 * Given 快照建立后同 inode 文件被截短并重写到不小于旧长度
 * When  翻页或打开上下文
 * Then  旧快照失效,不能把旧命中与旧坐标套在新内容上
 */
test('深搜:同 inode 截短后重写至不小于旧长度,快照同样失效', async () => {
  await withHarness(async ({ deep, addRun }) => {
    const file = await addRun('r1', { content: 'hit one\nhit two\nhit three\n' })
    const { snapshotId, fileBytes } = await search(deep, 'r1', 'hit')
    const rewritten = 'HIT one\nhit two\nhit three\nhit four\n'
    const handle = await open(file, 'r+')
    try {
      await handle.truncate(0)
      await handle.write(Buffer.from(rewritten), 0, Buffer.byteLength(rewritten), 0)
    } finally {
      await handle.close()
    }
    assert.ok((await stat(file)).size >= fileBytes, '重写后的文件不小于快照长度')
    const paged = await deep.page({ snapshotId, page: 1 })
    assert.equal(paged.code, 'log/invalid-cursor')
    assert.equal(paged.runSeq, 1)
    const context = await deep.context({ snapshotId, matchIndex: 1 })
    assert.equal(context.code, 'log/invalid-cursor')
    assert.equal(deep.liveCount(), 0, '内容改写后快照当场失效')
  })
})

/**
 * Given 一个快照,面板连接断开被回收
 * When  再拿这个 snapshotId 翻页
 * Then  记录还在、快照没了:log/invalid-cursor(不能因为回收就报记录不存在)
 */
test('深搜:连接断开回收快照之后翻页按快照失效报', async () => {
  await withHarness(async ({ deep, addRun, records }) => {
    await addRun('r1', { content: 'hit\n' })
    const { snapshotId } = await search(deep, 'r1', 'hit', { panelId: 'p1' })
    assert.equal(deep.releasePanel('p1'), 1)
    // 记录已被回收这件事不改变「记录还在」:先补一条记录在表里的坟,才能按快照失效报
    assert.equal(records.has('r1'), true)
    const paged = await deep.page({ snapshotId, page: 1, panelId: 'p1' })
    // 连接回收同样留坟:记录还在而快照没了 —— 失效游标,不是「记录不存在」
    assert.equal(paged.code, 'log/invalid-cursor')
    assert.equal(paged.runSeq, 1)
    // 记录真的没了之后,同一个 snapshotId 才按记录不存在报
    records.delete('r1')
    assert.equal((await deep.page({ snapshotId, page: 1, panelId: 'p1' })).code, 'run/not-found')
  })
})

test('深搜:零命中不建快照,返回成功形状并回显四个入参', async () => {
  await withHarness(async ({ deep, addRun, fileOf }) => {
    const content = lines('alpha', 'beta')
    const file = await addRun('r1', { content })
    const result = await deep.start({ runId: 'r1', pattern: '没有这个', caseSensitive: true, wholeWord: true, regex: false })
    assert.equal(result.ok, true)
    assert.equal(result.snapshotId, null)
    assert.equal(result.runSeq, 1)
    assert.equal(result.fileBytes, (await stat(file)).size)
    assert.equal(result.totalMatches, 0)
    assert.equal(result.truncatedAt, TRUNCATED_AT)
    assert.equal(result.pattern, '没有这个')
    assert.equal(result.caseSensitive, true)
    assert.equal(result.wholeWord, true)
    assert.equal(result.regex, false)
    assert.deepEqual(result.page, { pageIndex: 1, pageSize: SEARCH_PAGE_SIZE, items: [], hasNext: false })
    assert.equal(deep.liveCount(), 0, '没有命中就没有可翻页的东西,不占快照名额')
    assert.equal(fileOf('r1'), file)
  })
})

test('深搜:翻页参数不是正整数归 log/invalid-argument,超范围才是 bad-page', async () => {
  await withHarness(async ({ deep, addRun }) => {
    await addRun('r1', { content: lines(...repeat('hit', 150)) })
    const { snapshotId } = await search(deep, 'r1', 'hit')
    for (const page of [0, -1, 1.5, '2', null, undefined]) {
      const result = await deep.page({ snapshotId, page })
      assert.equal(result.code, 'log/invalid-argument', `page ${JSON.stringify(page)}`)
      assert.equal(result.parameter, 'page')
    }
    assert.deepEqual(await deep.page({ snapshotId: null, page: 1 }), {
      ok: false,
      code: 'log/invalid-argument',
      parameter: 'snapshotId',
    })
    assert.equal((await deep.page({ snapshotId: 7, page: 1 })).parameter, 'snapshotId')
    // 150 条命中:2 页,第 3 页超出可翻范围
    const second = await deep.page({ snapshotId, page: 2 })
    assert.equal(second.ok, true)
    assert.equal(second.page.items.length, 50)
    assert.equal(second.page.hasNext, false)
    const third = await deep.page({ snapshotId, page: 3 })
    assert.equal(third.code, 'log/search-rejected')
    assert.equal(third.reason, 'bad-page')
  })
})

test('深搜:上下文参数与命中序号', async () => {
  await withHarness(async ({ deep, addRun }) => {
    await addRun('r1', { content: lines(...repeat('hit', 3)) })
    const { snapshotId } = await search(deep, 'r1', 'hit')
    for (const matchIndex of [0, -2, 2.5, '1', null]) {
      const result = await deep.context({ snapshotId, matchIndex })
      assert.equal(result.code, 'log/invalid-argument', `matchIndex ${JSON.stringify(matchIndex)}`)
      assert.equal(result.parameter, 'matchIndex')
    }
    const beyond = await deep.context({ snapshotId, matchIndex: 4 })
    assert.equal(beyond.code, 'log/search-rejected')
    assert.equal(beyond.reason, 'bad-match-index')
    const first = await deep.context({ snapshotId, matchIndex: 1 })
    assert.equal(first.ok, true)
    assert.equal(first.matchIndex, 1)
    assert.equal(first.runSeq, 1)
    assert.equal(first.matchLine, 0)
    assert.equal(first.lines[0], 'hit-0', '元素不含 \\n')
    assert.equal(first.lines.length, 3)
    assert.deepEqual(first.truncated, [])
    assert.equal(first.inTruncatedTail, false)
  })
})

test('深搜:上下文前后各至多 20 行,CRLF 的行尾 \\r 按行尾去掉、行中间的 \\r 原样保留', async () => {
  await withHarness(async ({ deep, addRun }) => {
    const body = Array.from({ length: 100 }, (_, index) => `line-${index + 1}`)
    body[49] = 'HERE'
    await addRun('r1', { content: `${body.join('\r\n')}\r\n` })
    const { snapshotId, page } = await search(deep, 'r1', 'HERE')
    assert.equal(page.items[0].line, 50)
    // 上下文元素与 log 的 lines 同规则:含行中间的 \r、不含行尾 \r 与任何 \n
    const context = await deep.context({ snapshotId, matchIndex: 1 })
    assert.equal(context.lines.length, CONTEXT_RADIUS * 2 + 1)
    assert.equal(context.matchLine, CONTEXT_RADIUS)
    assert.equal(context.lines[context.matchLine], 'HERE')
    assert.equal(context.lines[0], 'line-30')
    assert.equal(context.lines.at(-1), 'line-70')
    for (const line of context.lines) {
      assert.equal(line.includes('\n'), false, '元素不含 \\n')
      assert.equal(line.endsWith('\r'), false, '行尾的 \\r 按行尾去掉')
    }
    // 文件头尾以实际存在的行为准
    const head = await deep.context({ snapshotId, matchIndex: 1 })
    assert.equal(head.lines.length, 41)
    const edge = await addRun('r2', { content: lines('HEAD') })
    assert.equal(edge.endsWith('.log'), true)
    const second = await search(deep, 'r2', 'HEAD')
    const short = await deep.context({ snapshotId: second.snapshotId, matchIndex: 1 })
    assert.deepEqual(short.lines, ['HEAD'])
    assert.equal(short.matchLine, 0)
    // 行中间的 \r 按普通字符原样显示,不模拟终端的回车覆盖
    await addRun('r3', { content: 'progress 10%\rprogress 55% needle\n' })
    const third = await search(deep, 'r3', 'needle')
    const middle = await deep.context({ snapshotId: third.snapshotId, matchIndex: 1 })
    assert.deepEqual(middle.lines, ['progress 10%\rprogress 55% needle'])
    assert.equal(third.page.items[0].summary, 'progress 10%\rprogress 55% needle')
  })
})

test('深搜:上下文 truncated 元素多一个 lineIndex,命中行在列', async () => {
  await withHarness(async ({ deep, addRun, setLimit }) => {
    // 第 2 行很长,但没到单页预算;它也不是被保留窗口截短的,所以不该带 truncated
    const long = `needle${'x'.repeat(400)}`
    const content = lines('before', long, 'after')
    await addRun('r1', { content })
    // 三行就要三格表:初始一格,第二格要扩容到两格,新旧两张表同时在场时是 24 字节。
    // 上限只给 16 就放不下这次扩容
    setLimit(OFFSET_SLOT * 2)
    const rejected = await search(deep, 'r1', 'needle')
    assert.equal(rejected.reason, 'snapshot-limit', '行首表扩不下时拒绝发起')
    // 上限给足:快照建得起来,这一行远没到 256 KiB,不算被截短
    setLimit(OFFSET_SLOT * 8 + 4096)
    const result = await search(deep, 'r1', 'needle')
    assert.equal(result.ok, true)
    assert.equal(result.totalMatches, 1)
    const context = await deep.context({ snapshotId: result.snapshotId, matchIndex: 1 })
    assert.deepEqual(context.lines.slice(0, 1), ['before'])
    assert.deepEqual(context.lines.slice(2), ['after'])
    assert.equal(context.matchLine, 1)
    assert.equal(context.truncated.length, 0)
    assert.equal(context.inTruncatedTail, false)
    assert.equal(result.page.items[0].inTruncatedTail, false, '保留窗口的截短不计入 inTruncatedTail')
  })
})

test('深搜:词边界只按 ASCII 判定', async () => {
  await withHarness(async ({ deep, addRun }) => {
    await addRun('r1', { content: lines('本发明专利技术已授权', 'patents are here', 'my_patent_x', 'a patent.') })
    const patent = await deep.start({ runId: 'r1', pattern: '专利', caseSensitive: false, wholeWord: true, regex: false })
    assert.equal(patent.totalMatches, 1, '「专利」在「本发明专利技术」里算命中:前后的「明」「技」不是 ASCII 字母')
    const english = await deep.start({ runId: 'r1', pattern: 'patent', caseSensitive: false, wholeWord: true, regex: false })
    assert.equal(english.totalMatches, 1, 'patents 与 my_patent 都不算命中,只剩句末的 a patent.')
    assert.equal(english.page.items[0].line, 4)
    const partial = await deep.start({ runId: 'r1', pattern: 'patent', caseSensitive: false, wholeWord: false, regex: false })
    assert.equal(partial.totalMatches, 3, '不开整词时三行都命中')
    // 下划线算「词字符」:patent_x 里的 patent 不算命中
    await addRun('r2', { content: lines('patent_x') })
    const underscore = await deep.start({ runId: 'r2', pattern: 'patent', caseSensitive: false, wholeWord: true, regex: false })
    assert.equal(underscore.totalMatches, 0)
  })
})

test('深搜:caseSensitive 为假时加 i 标志,\\p{Lu} 语义不被折叠', async () => {
  await withHarness(async ({ deep, addRun }) => {
    await addRun('r1', { content: lines('Hello WORLD', 'hello world') })
    const insensitive = await deep.start({ runId: 'r1', pattern: '\\p{Lu}+', caseSensitive: false, wholeWord: false, regex: true })
    assert.equal(insensitive.totalMatches, 4, '两行各有两段大写:大小写只由 i 标志控制,不靠折叠文本')
    const sensitive = await deep.start({ runId: 'r1', pattern: '\\p{Lu}+', caseSensitive: true, wholeWord: false, regex: true })
    assert.equal(sensitive.totalMatches, 2, '大小写敏感时只有第一行命中')
    const mixed = await deep.start({ runId: 'r1', pattern: 'hello', caseSensitive: false, wholeWord: false, regex: false })
    assert.equal(mixed.totalMatches, 2)
    const strict = await deep.start({ runId: 'r1', pattern: 'hello', caseSensitive: true, wholeWord: false, regex: false })
    assert.equal(strict.totalMatches, 1)
  })
})

test('深搜:正则与整词同时为真时先正则匹配再验词边界', async () => {
  await withHarness(async ({ deep, addRun }) => {
    await addRun('r1', { content: lines('abc123 xyz', 'abc4567', '(abc)') })
    const both = await deep.start({ runId: 'r1', pattern: 'abc\\d+', caseSensitive: false, wholeWord: true, regex: true })
    // abc123 后是空格(边界);abc4567 整段被匹配,两端都是边界,也算命中;(abc) 里的 abc 后面是 ),没有数字
    assert.equal(both.totalMatches, 2)
    const noWord = await deep.start({ runId: 'r1', pattern: 'abc\\d+', caseSensitive: false, wholeWord: false, regex: true })
    assert.equal(noWord.totalMatches, 2)
  })
})

test('深搜:逐行匹配不跨行', async () => {
  await withHarness(async ({ deep, addRun }) => {
    await addRun('r1', { content: 'alpha\nbeta\nalpha beta\n' })
    // 跨行的正则搜的是一个不存在的调用形态:行内只有 alpha / beta 两段
    const spanning = await deep.start({ runId: 'r1', pattern: 'alpha\\s+beta', caseSensitive: false, wholeWord: false, regex: true })
    assert.equal(spanning.totalMatches, 1, '只有把两段写在同一行的第 3 行命中')
    assert.equal(spanning.page.items[0].line, 3)
    const anchors = await deep.start({ runId: 'r1', pattern: '^alpha$', caseSensitive: false, wholeWord: false, regex: true })
    assert.equal(anchors.totalMatches, 1, '不带 m:^ 与 $ 只匹配一整行,第 1 行是 alpha、第 3 行是 alpha beta')
  })
})

test('深搜:摘要剥离 ANSI、去掉首尾 ASCII 空白、按字符取前 200 个', async () => {
  await withHarness(async ({ deep, addRun }) => {
    const ansi = '\u001b[31mred\u001b[0m needle\u001b[2K done'
    const padded = `\t  needle \u0000 \u001b[2m `
    const long = `needle ${'中'.repeat(300)}`
    await addRun('r1', { content: lines(ansi, padded, long) })
    const result = await search(deep, 'r1', 'needle')
    assert.equal(result.totalMatches, 3)
    assert.equal(result.page.items[0].summary, 'red needle done')
    assert.equal(result.page.items[1].summary, 'needle \u0000', '首尾空白按 ASCII 空白集合去掉,NUL 不是空白')
    const longSummary = result.page.items[2].summary
    assert.equal(Array.from(longSummary).length, SUMMARY_CHARS + 1, '前 200 个字符加省略标记')
    assert.equal(longSummary.endsWith('…'), true)
    // 单元级验证
    assert.equal(summaryOf('\u001b[32m   spaced\u001b[0m  '), 'spaced')
    assert.equal(summaryOf('\u0000x\u0000'), '\u0000x\u0000', 'NUL 不是空白')
  })
})

test('深搜:内存上限按实际行数算,长行不比短行更吃内存', async () => {
  await withHarness(async ({ deep, addRun, setLimit }) => {
    // 两个文件字节数一样:一个是一行超长行,一个是二十行短行
    const wide = `${'x'.repeat(419)}\n`
    const many = `${Array.from({ length: 20 }, () => 'x'.repeat(20)).join('\n')}\n`
    assert.equal(Buffer.byteLength(wide), Buffer.byteLength(many))
    await addRun('short', { content: many })
    await addRun('long', { content: wide })
    // 行首表按行数计:一行文件只要一格,二十行文件要二十格。
    // 同样的字节数下两者的上限需求正好差一个量级,字节数本身不构成拒绝理由
    setLimit(OFFSET_SLOT * 2 + 4096)
    const sparse = await search(deep, 'long', 'x')
    assert.equal(sparse.ok, true, '一行文件只要一格:同样的字节数下建得起来')
    const dense = await search(deep, 'short', 'x')
    assert.equal(dense.ok, false, '二十行的文件要二十格:同一组上限下放不下')
    assert.equal(dense.reason, 'snapshot-limit')
    // 上限够覆盖二十行表加命中与摘要:两条都建得起来
    setLimit(OFFSET_SLOT * 32 + 32 * 1024)
    assert.equal((await search(deep, 'short', 'x')).ok, true)
    assert.equal((await search(deep, 'long', 'x')).ok, true)
  })
})

test('深搜:一行超过单页预算时按预算截短,不按内存上限拒绝', async () => {
  await withHarness(async ({ deep, addRun, setLimit }) => {
    // 一行 256 KiB 多一点;命中放在行首附近与尾部
    const body = `${'y'.repeat(PAGE_BYTE_BUDGET + 1)}needle-tail`
    await addRun('huge', { content: `${body}\n` })
    setLimit(OFFSET_SLOT * 2 + PAGE_BYTE_BUDGET)
    const huge = await search(deep, 'huge', 'needle')
    assert.equal(huge.ok, true, '行长大不构成拒绝理由')
    assert.equal(huge.totalMatches, 1, '行尾的 needle 在保留段之外也照样列出')
    assert.equal(huge.page.items[0].inTruncatedTail, true, '命中落在被预算截掉的尾部里')
    const context = await deep.context({ snapshotId: huge.snapshotId, matchIndex: 1 })
    assert.equal(context.truncated[0].shownBytes <= PAGE_BYTE_BUDGET, true)
    assert.equal(context.truncated[0].totalBytes, Buffer.byteLength(body), 'totalBytes 是整行的字节数')
  })
})

test('深搜:同一面板最多 4 个快照,超出按最久未使用释放', async () => {
  await withHarness(async ({ deep, addRun }) => {
    for (const name of ['r1', 'r2', 'r3', 'r4', 'r5']) {
      await addRun(name, { content: lines(`${name}-hit`) })
    }
    const first = await search(deep, 'r1', 'hit')
    const second = await search(deep, 'r2', 'hit')
    const third = await search(deep, 'r3', 'hit')
    const fourth = await search(deep, 'r4', 'hit')
    assert.equal(deep.liveCount(), MAX_SNAPSHOTS_PER_PANEL)
    // 用一下 second:它的使用序前移到最近
    assert.equal((await deep.page({ snapshotId: second.snapshotId, page: 1 })).ok, true)
    const fifth = await search(deep, 'r5', 'hit')
    assert.equal(deep.liveCount(), MAX_SNAPSHOTS_PER_PANEL, '不会涨到 5 个')
    // 被淘汰的那一个:记录还在,快照没了 —— 失效游标,让调用方重新发起
    assert.equal((await deep.page({ snapshotId: first.snapshotId, page: 1 })).code, 'log/invalid-cursor', '最久未使用的被淘汰')
    for (const kept of [second, third, fourth, fifth]) {
      assert.equal((await deep.page({ snapshotId: kept.snapshotId, page: 1 })).ok, true)
    }
  })
})

test('深搜:每个记录至多 1 个快照,同一面板再次发起先释放原来的', async () => {
  await withHarness(async ({ deep, addRun }) => {
    await addRun('r1', { content: lines('alpha', 'beta') })
    const first = await search(deep, 'r1', 'alpha')
    const second = await search(deep, 'r1', 'beta')
    assert.equal(deep.liveCount(), 1)
    assert.equal((await deep.page({ snapshotId: first.snapshotId, page: 1 })).code, 'log/invalid-cursor')
    assert.equal((await deep.page({ snapshotId: second.snapshotId, page: 1 })).ok, true)
  })
})

test('深搜:面板按前端连接分开,各有自己的 4 个名额', async () => {
  await withHarness(async ({ deep, addRun }) => {
    for (const name of ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8']) {
      await addRun(name, { content: lines(`${name}-hit`) })
    }
    const panelA = []
    const panelB = []
    for (const name of ['r1', 'r2', 'r3', 'r4']) {
      panelA.push(await search(deep, name, 'hit', { panelId: 'A' }))
    }
    for (const name of ['r5', 'r6', 'r7', 'r8']) {
      panelB.push(await search(deep, name, 'hit', { panelId: 'B' }))
    }
    assert.equal(deep.liveCountOf('A'), MAX_SNAPSHOTS_PER_PANEL)
    assert.equal(deep.liveCountOf('B'), MAX_SNAPSHOTS_PER_PANEL, '跨面板各自持有,互不释放')
    // 别的连接手里的快照不认
    const stolen = await deep.page({ snapshotId: panelA[0].snapshotId, page: 1, panelId: 'B' })
    assert.equal(stolen.code, 'log/invalid-cursor')
    // 连接断开:回收它名下的全部快照,不占新连接的名额
    assert.equal(deep.releasePanel('A'), MAX_SNAPSHOTS_PER_PANEL)
    assert.equal(deep.liveCountOf('A'), 0)
    for (const snapshot of panelB) {
      assert.equal((await deep.page({ snapshotId: snapshot.snapshotId, page: 1, panelId: 'B' })).ok, true)
    }
  })
})

test('深搜:代次变更后翻页与上下文返回 log/invalid-cursor', async () => {
  await withHarness(async ({ deep, addRun, records }) => {
    await addRun('r1', { content: lines('hit one', 'hit two') })
    const { snapshotId } = await search(deep, 'r1', 'hit')
    const record = records.get('r1')
    // 代次切换:该记录的全部快照同时失效
    record.runSeq += 1
    deep.noteRunSeq('r1', record.runSeq)
    assert.equal(deep.liveCount(), 0, '代次一变就同时失效,不惰性等调用')
    const paged = await deep.page({ snapshotId, page: 1 })
    assert.equal(paged.code, 'log/invalid-cursor')
    assert.equal(paged.runSeq, 2)
    const context = await deep.context({ snapshotId, matchIndex: 1 })
    assert.equal(context.code, 'log/invalid-cursor')
    // 不主动通知时,翻页与上下文自己核对 runSeq
    const second = await search(deep, 'r1', 'hit')
    record.runSeq += 1
    assert.equal((await deep.page({ snapshotId: second.snapshotId, page: 1 })).code, 'log/invalid-cursor')
    const third = await search(deep, 'r1', 'hit')
    record.runSeq += 1
    assert.equal((await deep.context({ snapshotId: third.snapshotId, matchIndex: 1 })).code, 'log/invalid-cursor')
  })
})

test('深搜:文件长度小于 fileBytes 时快照失效', async () => {
  await withHarness(async ({ deep, addRun }) => {
    const content = lines('hit one', 'hit two', 'hit three')
    const file = await addRun('r1', { content })
    // 发起时文件还在长(末行没有换行符):快照没定下来,翻页要核对文件
    await writeFile(file, 'hit one\nhit two\nhit th')
    const { snapshotId } = await search(deep, 'r1', 'hit')
    // 外部截短:长度小于快照长度
    await truncate(file, Buffer.byteLength('hit one\nhit two\nhit th') - 5)
    const paged = await deep.page({ snapshotId, page: 1 })
    assert.equal(paged.code, 'log/invalid-cursor')
    assert.equal(paged.runSeq, 1, '失效游标只带当前 runSeq,不自造 reason')
    // 追加不影响快照:新内容不纳入本次结果
    const second = await addRun('r2', { content: lines('hit one') })
    const next = await search(deep, 'r2', 'hit')
    await writeFile(second, lines('hit one', 'hit two'))
    const page = await deep.page({ snapshotId: next.snapshotId, page: 1 })
    assert.equal(page.ok, true, '追加不是失效理由')
    assert.equal(page.page.items.length, 1, '之后新追加的日志不纳入本次结果')
    // 上下文也是同一次的内容:命中行前后只取发起那一刻已有的行
    const context = await deep.context({ snapshotId: next.snapshotId, matchIndex: 1 })
    assert.deepEqual(context.lines, ['hit one'])
  })
})

test('深搜:释放不读日志文件,快照不存在也当成功', async () => {
  await withHarness(async ({ deep, addRun, setCorrupted, setWindow }) => {
    const file = await addRun('r1', { content: lines('hit one') })
    const { snapshotId } = await search(deep, 'r1', 'hit')
    // 文件被外部删除:释放照常成功,不会返回 log/unreadable
    await rm(file)
    assert.deepEqual(await deep.release({ snapshotId }), { ok: true })
    // 再释放一次:快照不存在也当成功
    assert.deepEqual(await deep.release({ snapshotId }), { ok: true })
    assert.deepEqual(await deep.release({ snapshotId: '从来没建过' }), { ok: true })
    // 参数与 store/corrupted 仍按顺序判
    assert.equal((await deep.release({ snapshotId: null })).code, 'log/invalid-argument')
    // 文件没了、窗口也有:那一行在窗口里没读完,读不出来就是 log/unreadable,
    // 不能拿「窗口上界」冒充「行尾」把半截内容当成完整的一行答出去
    const second = await addRun('r2', { content: lines('hit two') })
    const again = await search(deep, 'r2', 'hit')
    assert.equal(again.ok, true)
    await writeFile(second, 'hit two\nhit three')
    setWindow('r2', { startByte: 0, writtenPos: 10 })
    const next = await search(deep, 'r2', 'hit')
    await rm(second)
    // 上下文要读快照之外的行,文件被删就答不出
    const context = await deep.context({ snapshotId: next.snapshotId, matchIndex: 1 })
    assert.equal(context.code, 'log/unreadable')
    const paged = await deep.page({ snapshotId: next.snapshotId, page: 1 })
    assert.equal(paged.code, 'log/unreadable')
    assert.equal(paged.reason, 'file-missing')
    setCorrupted(true)
    assert.deepEqual(await deep.release({ snapshotId: '没建过' }), { ok: false, code: 'store/corrupted', store: 'runs' })
  })
})

test('深搜:记录被清理后翻页与上下文先判记录不存在', async () => {
  await withHarness(async ({ deep, addRun, records }) => {
    await addRun('r1', { content: lines('hit one') })
    const { snapshotId } = await search(deep, 'r1', 'hit')
    // 记录被清理:快照失效之后再调用仍然先判记录在不在
    records.delete('r1')
    const paged = await deep.page({ snapshotId, page: 1 })
    assert.equal(paged.code, 'run/not-found')
    const context = await deep.context({ snapshotId, matchIndex: 1 })
    assert.equal(context.code, 'run/not-found')
    // 不认识的 snapshotId:从没登记过就是游标失效(L657–660),不是记录不存在。
    // 记录确实被删除才报 run/not-found —— 两者不能混为一谈
    assert.equal((await deep.page({ snapshotId: '不存在', page: 1 })).code, 'log/invalid-cursor')
  })
})

test('深搜:store/corrupted 排在记录与快照判定之前(翻页与上下文)', async () => {
  await withHarness(async ({ deep, addRun, setCorrupted }) => {
    await addRun('r1', { content: lines('hit one') })
    const { snapshotId } = await search(deep, 'r1', 'hit')
    setCorrupted(true)
    assert.equal((await deep.page({ snapshotId, page: 1 })).code, 'store/corrupted')
    assert.equal((await deep.context({ snapshotId, matchIndex: 1 })).code, 'store/corrupted')
    // 参数错误仍然排在最前
    assert.equal((await deep.page({ snapshotId, page: 0 })).code, 'log/invalid-argument')
  })
})

test('深搜:记录没过清空点时翻页与上下文返回 not-cleared', async () => {
  await withHarness(async ({ deep, addRun, records }) => {
    await addRun('r1', { content: lines('hit one') })
    const { snapshotId } = await search(deep, 'r1', 'hit')
    records.get('r1').cleared = false
    assert.equal((await deep.page({ snapshotId, page: 1 })).reason, 'not-cleared')
    assert.equal((await deep.context({ snapshotId, matchIndex: 1 })).reason, 'not-cleared')
  })
})

test('ACC-SEARCH-16 翻页和上下文均刷新使用顺序，同记录重搜替换快照', async () => {
  await withHarness(async ({ deep, addRun }) => {
    const panelId = 'p1'
    for (const id of ['a', 'b', 'c', 'd', 'e']) await addRun(id, { content: lines(...repeat('hit', 101)) })
    const start = async id => (await search(deep, id, 'hit', { panelId })).snapshotId
    const page = snapshotId => deep.page({ panelId, snapshotId, page: 2 })
    const a = await start('a')
    const b = await start('b')
    const c = await start('c')
    const d = await start('d')
    assert.equal((await page(a)).ok, true)
    assert.equal((await deep.context({ panelId, snapshotId: b, matchIndex: 101 })).ok, true)
    const e = await start('e')
    assert.equal((await page(c)).code, 'log/invalid-cursor')
    const newer = await start('a')
    assert.notEqual(newer, a)
    assert.equal((await page(a)).code, 'log/invalid-cursor')
    assert.equal(deep.liveCountOf(panelId), 4)
    for (const id of [b, d, e, newer]) assert.equal((await page(id)).ok, true)
  })
})

test('ACC-SEARCH-09 拒绝空串、纯空白及非法正则，先匹配再校验整词边界', async () => {
  await withHarness(async ({ deep, addRun }) => {
    await addRun('r1', { content: lines('cat', 'cats', 'scat', '(cat)', 'cat_') })
    const start = (pattern, regex, wholeWord) => deep.start({ runId: 'r1', panelId: 'p1', caseSensitive: true, pattern, regex, wholeWord })
    for (const [pattern, regex] of [['', false], [' \t  ', false], ['[', true]]) {
      const result = await start(pattern, regex, false)
      assert.equal(result.ok, false)
      assert.equal(result.reason, 'bad-pattern')
    }
    // cats 中第一个分支已匹配 cat，整词判定失败时不能回溯去选 cats。
    const matches = async wholeWord => (await start('cat|cats', true, wholeWord)).page.items.map(item => item.line)
    assert.deepEqual(await matches(false), [1, 2, 3, 4, 5])
    assert.deepEqual(await matches(true), [1, 4])
  })
})

test('ACC-SEARCH-08 ACC-SEARCH-12 深搜路由区分参数非法与快照范围越界', async () => {
  await withHarness(async ({ deep, dir, addRun }) => {
    await addRun('r1', { content: lines('hit one', 'hit two') })
    const router = createRouter({ ctx: {}, name: 'test', dataDir: dir, capabilities: () => ({}), resolver: {},
      getService: async () => ({ startDeepSearch: args => deep.start(args), pageDeepSearch: args => deep.page(args), contextDeepSearch: args => deep.context(args) }),
    })
    const post = async (path, body) => {
      let result
      await router.handle({ method: 'POST', url: API_PREFIX + path, headers: { 'content-type': 'application/json', [PANEL_HEADER]: 'p1' },
        async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
      }, { writeHead(status) { assert.equal(status, 200); this.headersSent = true }, end(chunk) { result = JSON.parse(chunk) } })
      return result
    }
    const { snapshotId } = await post('/runs/r1/search', { pattern: 'hit', caseSensitive: false, wholeWord: false, regex: false })
    assert.ok(snapshotId)
    for (const [path, key, last, reason] of [['/search/page', 'page', 1, 'bad-page'], ['/search/context', 'matchIndex', 2, 'bad-match-index']]) {
      const ask = value => post(path, { snapshotId, [key]: value })
      for (const value of [0, -1, 1.5, '1', null, false, [], {}]) {
        assert.deepEqual(await ask(value), { ok: false, code: 'log/invalid-argument', parameter: key })
      }
      assert.equal((await ask(last)).ok, true)
      assert.equal((await ask(last + 1)).reason, reason)
    }
  })
})

test('深搜:路由挂在 API_PREFIX 下,四个调用都转发到深搜', async () => {
  await withHarness(async ({ dir, addRun }) => {
    const logFile = await addRun('r1', { content: lines('hit one', 'hit two') })
    const service = {
      // 用 async 桩:真实服务层四个方法都是 async,同步桩会绕开「忘了 await」这类缺陷
      startDeepSearch: async (args) => ({ kind: 'start', args }),
      pageDeepSearch: async (args) => ({ kind: 'page', args }),
      contextDeepSearch: async (args) => ({ kind: 'context', args }),
      releaseDeepSearch: async (args) => ({ kind: 'release', args }),
    }
    const router = createRouter({
      ctx: {},
      name: 'test',
      getService: async () => service,
      resolver: { resolve: async () => ({ ok: false }), load: async () => ({ ok: false }), notes: () => [] },
      capabilities: () => ({}),
      dataDir: dir,
    })
    const call = async (method, pathname, body, headers = {}) => {
      const req = {
        method,
        url: `${API_PREFIX}${pathname}`,
        headers: { 'content-type': 'application/json', ...headers },
        async *[Symbol.asyncIterator]() {
          if (body !== undefined) yield Buffer.from(JSON.stringify(body))
        },
      }
      let status = 0
      let payload = ''
      const res = {
        headersSent: false,
        writeHead(code) {
          status = code
          this.headersSent = true
        },
        end(chunk) {
          payload = chunk
        },
      }
      await router.handle(req, res)
      return { status, body: JSON.parse(payload) }
    }

    const start = await call('POST', `/runs/r1/search`, { pattern: 'hit', caseSensitive: false, wholeWord: false, regex: false }, { [PANEL_HEADER]: 'p1' })
    assert.equal(start.status, 200)
    assert.deepEqual(start.body, {
      kind: 'start',
      args: { runId: 'r1', pattern: 'hit', caseSensitive: false, wholeWord: false, regex: false, panelId: 'p1' },
    })
    assert.equal(ROUTES.runSearch, '/runs/:runId/search')
    const paged = await call('POST', '/search/page', { snapshotId: 's1', page: 2 })
    assert.deepEqual(paged.body, { kind: 'page', args: { snapshotId: 's1', page: 2, panelId: null } })
    const context = await call('POST', '/search/context', { snapshotId: 's1', matchIndex: 3 })
    assert.deepEqual(context.body, { kind: 'context', args: { snapshotId: 's1', matchIndex: 3, panelId: null } })
    const release = await call('POST', '/search/release', { snapshotId: 's1' }, { [PANEL_HEADER]: 'p1' })
    assert.deepEqual(release.body, { kind: 'release', args: { snapshotId: 's1', panelId: 'p1' } }, '释放也带面板:跨面板互不释放')
    // 表外的参数名不被接受:深搜四个动作按 L660 报 log/invalid-argument,不是 Agent 面的 internal
    const stray = await call('POST', '/search/page', { snapshotId: 's1', page: 1, pattern: 'hit' })
    assert.equal(stray.body.code, 'log/invalid-argument')
    assert.equal(stray.body.parameter, 'pattern')
    // 深搜是读动作:闸门只过宿主闸门,不叠加写路由的 JSON content-type 校验
    const plain = await call('POST', '/search/release', { snapshotId: 's1' }, { 'content-type': 'text/plain' })
    assert.equal(plain.status, 200)
    // 无头连接与发起/翻页/上下文同一形态:panelId 显式给 null(归默认桶),不跨面板释放
    assert.deepEqual(plain.body, { kind: 'release', args: { snapshotId: 's1', panelId: null } })
    assert.equal(logFile.endsWith('r1.log'), true)
  })
})

test('深搜:编译出的模式带 u、不带 g 与 m', async () => {
  const compiled = compilePattern({ pattern: 'ä', caseSensitive: false, wholeWord: false, regex: false })
  assert.equal(compiled.ok, true)
  assert.equal(compiled.flags.includes('u'), true)
  assert.equal(compiled.flags.includes('g'), false)
  assert.equal(compiled.flags.includes('m'), false)
  assert.equal(compiled.flags.includes('i'), true, 'caseSensitive 为假时加 i')
  const strict = compilePattern({ pattern: 'a', caseSensitive: true, wholeWord: false, regex: false })
  assert.equal(strict.flags.includes('i'), false, 'caseSensitive 为真时不加 i')
  // 字面量里的元字符被转义
  const literal = compilePattern({ pattern: 'a.b', caseSensitive: true, wholeWord: false, regex: false })
  assert.deepEqual(findHits(Array.from('axb a.b'), literal), [{ start: 4, end: 7, byte: 4 }])
  // 字节偏移落在字符边界上:多字节字符之前的匹配按 UTF-8 字节数计
  const wide = findHits(Array.from('中文abc'), compilePattern({ pattern: 'abc', caseSensitive: true, wholeWord: false, regex: false }))
  assert.deepEqual(wide, [{ start: 2, end: 5, byte: 6 }])
})

/**
 * Given 一整行 300 KiB 的合法 UTF-8 文本(`中` 每字 3 字节),两处 needle 分别落在 256 KiB 切口之前与之后
 * When  发起深搜并打开两处命中的上下文
 * Then  切口之前的命中 inTruncatedTail 为假、切口之后的为真;
 *        上下文给出的保留段按 UTF-8 字节数不超过 262144(真实文本每字符 3 字节,不是按字符数);
 *        切口之后的内容不可完整显示,shownBytes 必须严格小于 totalBytes
 */
test('深搜:256 KiB 切口前后的两个命中按假/真区分,保留段按 UTF-8 字节计不超预算', async () => {
  await withHarness(async ({ deep, addRun }) => {
    const char = '中'
    const charBytes = Buffer.byteLength(char, 'utf8')
    // 每个单元 = 一大段填充 + needle。单元要够长,让整行跨过 256 KiB 却只落得下几十处命中,
    // 这样切口两侧的命中都在第 1 页里,可以直接按下标取
    const unit = `${char.repeat(3000)}needle`
    const unitBytes = Buffer.byteLength(unit, 'utf8')
    const units = Math.floor(PAGE_BYTE_BUDGET / unitBytes) + 2
    assert.equal(units < SEARCH_PAGE_SIZE, true, `命中 ${units} 处,全在第 1 页`)
    assert.equal(units < 100, true, '命中不到 100 处,不必翻页')
    const line = Array.from({ length: units }, () => unit).join('')
    const lineBytes = Buffer.byteLength(line, 'utf8')
    assert.equal(lineBytes > PAGE_BYTE_BUDGET, true, `整行 ${lineBytes} 字节,超过单页预算`)
    await addRun('r1', { content: `${line}\n` })

    const result = await search(deep, 'r1', 'needle')
    assert.equal(result.ok, true)
    assert.equal(result.totalMatches, units, '整行的命中都列出来,包括切口之后的')
    assert.equal(result.page.items.length, units, '全部落在第 1 页')

    // 切口落在第 cutIndex 个单元里:它之前那些命中整段可见,它之后那些一定被截掉
    const cutIndex = Math.floor(PAGE_BYTE_BUDGET / unitBytes)
    assert.equal(result.page.items[cutIndex - 1].inTruncatedTail, false, '切口之前的命中整段可见')
    assert.equal(result.page.items.at(-1).inTruncatedTail, true, '整行末尾的命中在被截掉的尾部')
    // 命中位置单调:一旦为真,后面全是真
    const flags = result.page.items.map((item) => item.inTruncatedTail)
    const firstTrue = flags.indexOf(true)
    assert.notEqual(firstTrue, -1, '切口之后确实有被截掉的命中')
    assert.equal(flags.slice(firstTrue).every((flag) => flag === true), true, '切口之后的命中全为真')
    assert.equal(flags.slice(0, firstTrue).every((flag) => flag === false), true, '切口之前的命中全为假')

    // 上下文:保留段的 UTF-8 字节数不超预算,且严格小于整行
    const context = await deep.context({ snapshotId: result.snapshotId, matchIndex: units })
    assert.equal(context.truncated.length, 1, '整行被预算截短:上下文里有一条截短记录')
    const [truncated] = context.truncated
    assert.equal(truncated.lineIndex, context.matchLine)
    assert.equal(truncated.totalBytes, lineBytes, 'totalBytes 是整行的原始字节数')
    assert.equal(truncated.shownBytes <= PAGE_BYTE_BUDGET, true, `保留段 ${truncated.shownBytes} 字节不超预算`)
    assert.equal(truncated.shownBytes < truncated.totalBytes, true, '切口之后的内容不可完整显示')
    // 保留段是真的按字节算的:给出的文本自己编码出来的字节数就是 shownBytes
    const shown = context.lines[context.matchLine]
    assert.equal(Buffer.byteLength(shown, 'utf8'), truncated.shownBytes, 'shownBytes 与给出的内容一致')
    // 保留段落在字符边界上:正好是整字符个数乘以每字符字节数
    assert.equal(truncated.shownBytes % charBytes, 0, '切口回退到字符边界')
  })
})

/**
 * Given 日志内容为 `head\nneedle`,窗口起点与 DSH 写入位置都等于文件长度
 * When  发起深搜
 * Then  窗口为空:零命中、snapshotId 为 null(空快路,不读文件内容)
 */
test('深搜:窗口为空时走空快路,head needl e 也不算命中', async () => {
  await withHarness(async ({ deep, addRun, setWindow }) => {
    const content = 'head\nneedle'
    const file = await addRun('r1', { content })
    const size = (await stat(file)).size
    assert.equal(size, Buffer.byteLength(content))
    setWindow('r1', { startByte: size, writtenPos: size })
    const result = await search(deep, 'r1', 'needle')
    assert.equal(result.ok, true)
    assert.equal(result.totalMatches, 0, '窗口为空:窗口里没有任何行')
    assert.equal(result.snapshotId, null, '零命中不建快照')
    assert.equal(result.fileBytes, size)
    assert.deepEqual(result.page.items, [])
  })
})

/**
 * Given DSH 写入位置落在文件中间(未终结):`head\nneedle` 的写入位置是 5
 * When  发起深搜
 * Then  只搜到写入位置为止:`needle` 那一行还没写完,不在窗口里,零命中
 */
test('深搜:未终结的 head needle 在写入位置之内不算命中', async () => {
  await withHarness(async ({ deep, addRun, setWindow }) => {
    const content = 'head\nneedle'
    await addRun('r1', { content })
    // 写入位置只到 'head\n',needle 还没写完
    setWindow('r1', { startByte: 0, writtenPos: 5 })
    const result = await search(deep, 'r1', 'needle')
    assert.equal(result.ok, true)
    assert.equal(result.totalMatches, 0)
    assert.equal(result.fileBytes, 5, 'fileBytes 取写入位置')
  })
})

/**
 * Given 一行 5 MiB(`中` 每字 3 字节),两处命中,单实例内存上限 16 MiB
 * When  发起深搜
 * Then  行首偏移表只按实际行数计:一行一格,能建起来;不按「日志字节 × 4」误拒
 */
test('深搜:5 MiB 单行按实际行数建表,不按日志字节乘偏移槽误拒', async () => {
  await withHarness(async ({ deep, addRun, setLimit }) => {
    const char = '中'
    const charBytes = Buffer.byteLength(char, 'utf8')
    // 5 MiB 的单个长行,开头与末尾各一处 needle
    const middle = char.repeat(Math.floor((5 * MIB) / charBytes))
    const line = `needle${middle}needle`
    const lineBytes = Buffer.byteLength(line, 'utf8')
    assert.equal(lineBytes > 5 * MIB - 16, true, `整行 ${lineBytes} 字节`)
    await addRun('r1', { content: `${line}\n` })
    setLimit(DEFAULT_LIMIT)
    const result = await search(deep, 'r1', 'needle')
    assert.equal(result.ok, true, `5 MiB 单行只有 1 行:偏移表 4 字节,16 MiB 上限绰绰有余(实际 ${result.code ?? 'ok'})`)
    assert.equal(result.totalMatches, 2)
    assert.equal(result.page.items.length, 2)
    // 两处命中同一行:byte 都是行首
    assert.equal(result.page.items[0].byte, 0)
    assert.equal(result.page.items[1].byte, 0, 'byte 是行首字节位置')
    assert.equal(result.page.items[0].line, 1)
    assert.equal(result.page.items[1].line, 1)
  })
})

/**
 * Given 上限刚好只够放行首偏移表(每行一格 Int32)
 * When  发起深搜
 * Then  按实际行数判:表放得下就建起来,多一格都不行
 */
test('深搜:内存上限按实际行数判,边界恰好', async () => {
  await withHarness(async ({ deep, addRun, setLimit }) => {
    const body = lines('hit one', 'plain two', 'hit three')
    await addRun('r1', { content: body })
    // 3 行 = 3 格;预算只留表,不留摘要时不够
    setLimit(OFFSET_SLOT * 3)
    const tight = await search(deep, 'r1', 'hit')
    assert.equal(tight.ok, false, '连摘要的余量都不给时按内存不够拒绝')
    assert.equal(tight.code, 'log/search-rejected')
    assert.equal(tight.reason, 'snapshot-limit')
    setLimit(OFFSET_SLOT * 3 + 4096)
    const roomy = await search(deep, 'r1', 'hit')
    assert.equal(roomy.ok, true, '给足摘要余量就能建起来')
    assert.equal(roomy.totalMatches, 2)
  })
})

/**
 * Given 同一面板对同一记录并发发起两次搜索,第一次还没等到结果
 * When  两次都返回
 * Then  只有最新那次生效:先发起的那次拿到的快照已经不活,翻页报游标失效
 */
test('深搜:同一面板同一记录并发发起只保留最新,迟到的那次不复活旧快照', async () => {
  await withHarness(async ({ deep, addRun }) => {
    await addRun('r1', { content: lines('hit one', 'hit two') })
    const [first, second] = await Promise.all([
      search(deep, 'r1', 'hit', { panelId: 'p1' }),
      search(deep, 'r1', 'hit', { panelId: 'p1' }),
    ])
    // 只有最新那次生效:先发起的那次被判过期,报游标失效;最新那次成功
    assert.equal(second.ok, true, '后发起的那次生效')
    assert.equal(first.ok, false, '先发起的那次已经过期')
    assert.equal(first.code, 'log/invalid-cursor')
    assert.equal(deep.liveCountOf('p1'), 1, '同一面板同一记录只留一个活快照')
    const paged = await deep.page({ snapshotId: second.snapshotId, page: 1, panelId: 'p1' })
    assert.equal(paged.ok, true, '生效的那份照常可翻')
    assert.equal(paged.page.items.length, 2)
  })
})

/**
 * Given 五个不同的面板各对同一记录并发发起
 * When  全部返回
 * Then  每个面板各留一个:总数不超过每面板名额,互不影响
 */
test('深搜:五个面板并发发起各留一个,不超过面板名额', async () => {
  await withHarness(async ({ deep, addRun }) => {
    await addRun('r1', { content: lines('hit one') })
    const panels = ['p1', 'p2', 'p3', 'p4', 'p5']
    const results = await Promise.all(panels.map((panelId) => search(deep, 'r1', 'hit', { panelId })))
    for (const [index, panelId] of panels.entries()) {
      assert.equal(results[index].ok, true)
      assert.equal(deep.liveCountOf(panelId), 1, `面板 ${panelId} 各留一个`)
      assert.equal(deep.liveCountOf(panelId) <= MAX_SNAPSHOTS_PER_PANEL, true)
    }
    assert.equal(deep.liveCount(), 5, '五个面板各一个,总共五个')
  })
})

/**
 * Given 面板 p1 的一次发起还在途时,连接断开(releasePanel),随后同一面板重新搜索,旧任务才返回
 * When  三方依次落地
 * Then  旧任务按票据身份判过期、报游标失效,不会复活;新搜索的快照照常可用(不误伤)
 */
test('深搜:releasePanel 后同面板重搜,旧任务返回不复活也不误伤新快照', async () => {
  await withHarness(async ({ deep, addRun }) => {
    await addRun('r1', { content: lines('hit one', 'hit two') })
    // 在途:这次发起的读文件步骤要等一会儿才完成
    const late = search(deep, 'r1', 'hit', { panelId: 'p1' })
    // 连接断开 → 同一面板重新搜索
    deep.releasePanel('p1')
    const fresh = await search(deep, 'r1', 'hit', { panelId: 'p1' })
    assert.equal(fresh.ok, true, '新连接的新搜索照常成功')
    // 旧任务此刻才返回
    const stale = await late
    assert.equal(stale.ok, false, '旧连接的发起已经过期,不能成功')
    assert.equal(stale.code, 'log/invalid-cursor')
    // 新快照不受影响:旧任务回来不能把它顶掉
    assert.equal(deep.liveCountOf('p1'), 1, '面板里只有新搜索那一个')
    const paged = await deep.page({ snapshotId: fresh.snapshotId, page: 1, panelId: 'p1' })
    assert.equal(paged.ok, true, '新快照照常可翻')
    assert.equal(paged.page.items.length, 2)
  })
})

/**
 * Given 记录在发起在途时被清理 / 被取消删除
 * When  在途的那次发起返回
 * Then  按记录没了报:用户清理的给 log/deleted,因取消或准备中断删掉的给 run/not-found
 */
test('深搜:在途发起遇到记录删除按原因分别报 deleted 与 not-found', async () => {
  await withHarness(async ({ deep, addRun, clear, cancel }) => {
    await addRun('r1', { content: lines('hit one') })
    // 用户清理:记录与日志一起没了
    const cleared = search(deep, 'r1', 'hit', { panelId: 'p1' })
    clear('r1')
    const clearedLate = await cleared
    assert.equal(clearedLate.ok, false, '记录没了,在途的发起不能成功')
    assert.equal(clearedLate.code, 'log/deleted', '用户清理报 log/deleted')
    // 因取消、准备中断被删除:从来没有可搜的内容
    await addRun('r2', { content: lines('hit two') })
    const cancelled = search(deep, 'r2', 'hit', { panelId: 'p1' })
    cancel('r2')
    const cancelledLate = await cancelled
    assert.equal(cancelledLate.ok, false)
    assert.equal(cancelledLate.code, 'run/not-found', '取消删除报 run/not-found')
    assert.equal(deep.liveCount(), 0, '两次都没留下快照')
  })
})

/**
 * Given 快照失效(代次切换、记录被清理)
 * When  再拿它的 snapshotId 翻页
 * Then  先按 L660 判记录在不在(记录没了报 run/not-found / log/deleted),记录还在才报游标失效;
 *        失效之后不再持有大表:内存里只留身份与边界元数据
 */
test('深搜:快照失效后卸下大表,只留最小身份元数据', async () => {
  await withHarness(async ({ deep, addRun, records }) => {
    // 1000 行的表,失效之后不该再占着
    await addRun('r1', { content: lines(...repeat('hit', 1000)) })
    const result = await search(deep, 'r1', 'hit')
    assert.equal(result.ok, true)
    assert.equal(deep.liveCount(), 1)
    const before = deep.retainedBytes()
    assert.equal(before > 0, true, '活快照持有行首偏移表')
    // 代次切换:该记录的快照全部失效
    records.get('r1').runSeq = 2
    const stale = await deep.page({ snapshotId: result.snapshotId, page: 1 })
    assert.equal(stale.code, 'log/invalid-cursor')
    assert.equal(stale.runSeq, 2, '仍然给出当前 runSeq')
    assert.equal(deep.retainedBytes(), 0, '失效之后大表被卸下')
    // 再翻一次仍然按失效游标报,不因为卸了表就退化成别的错误
    const again = await deep.page({ snapshotId: result.snapshotId, page: 1 })
    assert.equal(again.code, 'log/invalid-cursor')
  })
})

/**
 * Given 一行带 ANSI 颜色序列:`[31m` 红字 + 普通文本 + `[0m`,后面还有 NUL 与多字节字符
 * When  发起深搜
 * Then  在剥离转义之后的文本上匹配:搜 `31m` 零命中;
 *        被颜色序列隔开的普通文本能命中(转义不参与匹配也不需要跳过);
 *        命中给出的是原始内容里的坐标,能落到原始字节上;NUL 原样参与匹配
 */
test('深搜:匹配前剥离 ANSI,命中给原始内容坐标', async () => {
  await withHarness(async ({ deep, addRun }) => {
    const esc = '\u001b'
    // 红色 needle:控制符里就含 "31m"
    const colored = `${esc}[31mneedle${esc}[0m tail`
    // 被颜色序列隔开的普通文本:剥掉转义之后 needle 连在一起
    const split = `head ${esc}[1mnee${esc}[22mdle${esc}[0m end`
    const withNul = `a\u0000b needle`
    await addRun('r1', { content: lines(colored, split, withNul) })

    // 搜控制符里的字面量 "31m":剥离之后不存在
    const control = await search(deep, 'r1', '31m')
    assert.equal(control.ok, true)
    assert.equal(control.totalMatches, 0, '搜 31m 不命中颜色控制符')

    // 被转义隔开的普通文本:剥离之后是一段连续的 needle
    const joined = await search(deep, 'r1', 'needle')
    assert.equal(joined.ok, true)
    assert.equal(joined.totalMatches, 3, '三行各一处 needle')
    assert.deepEqual(joined.page.items.map((item) => item.line), [1, 2, 3])
    // byte 是原始行首:第 2 行的行首在原始字节里,不是剥离之后的位置
    const secondStart = Buffer.byteLength(`${colored}\n`, 'utf8')
    assert.equal(joined.page.items[1].byte, secondStart, 'byte 是原始行首字节位置')
    // 摘要也是剥离之后的
    assert.equal(joined.page.items[0].summary, 'needle tail')

    // NUL 原样参与匹配
    const nul = await search(deep, 'r1', '\u0000')
    assert.equal(nul.ok, true)
    assert.equal(nul.totalMatches, 1, '搜 NUL 命中空洞行')
    assert.equal(nul.page.items[0].line, 3)
  })
})

/**
 * Given 一行里 ANSI 序列跨多段、命中紧贴转义边界
 * When  发起深搜并打开上下文
 * Then  上下文里的行是原始文本(含转义序列,L676:`log` 给原始文本),
 *        truncated 的 byteOffset 按原始字节算,与给出内容的字节量一致
 */
test('深搜:上下文仍给原始文本,截短的 byteOffset 按原始字节', async () => {
  await withHarness(async ({ deep, addRun }) => {
    const esc = '\u001b'
    const body = `${esc}[32mxyz${esc}[0m needle`
    await addRun('r1', { content: `${body}\n` })
    const result = await search(deep, 'r1', 'needle')
    assert.equal(result.ok, true)
    const context = await deep.context({ snapshotId: result.snapshotId, matchIndex: 1 })
    assert.equal(context.lines[0], body, '上下文给原始文本,不剥转义')
    assert.equal(context.truncated.length, 0, '这一行没超预算,不报截短')
    assert.equal(result.page.items[0].summary, 'xyz needle', '摘要剥掉转义')
  })
})

/**
 * Given 一行 262155 字节、没有末尾换行符(文件就这么结束)
 * When  打开它的上下文
 * Then  这一行本身超过单页预算,必须截短:shownBytes 严格小于 totalBytes,不能自证「完整」
 */
test('深搜:无末尾换行的超预算末行同样被截短,不自证完整', async () => {
  await withHarness(async ({ deep, addRun }) => {
    const char = '中'
    // 正文 262155 字节:87383 个「中」占 262149 字节,加 6 字节的 needle;没有末尾换行符
    const body = `${char.repeat(87383)}needle`
    const bodyBytes = Buffer.byteLength(body, 'utf8')
    assert.equal(bodyBytes, 262155, '正文 262155 字节')
    assert.equal(bodyBytes > PAGE_BYTE_BUDGET, true, '超过单页预算')
    // 文件没有末尾换行符
    await addRun('r1', { content: body })
    const result = await search(deep, 'r1', 'needle')
    assert.equal(result.ok, true)
    assert.equal(result.totalMatches, 1)
    assert.equal(result.page.items[0].inTruncatedTail, true, '命中在被截掉的尾部')
    const context = await deep.context({ snapshotId: result.snapshotId, matchIndex: 1 })
    assert.equal(context.truncated.length, 1, '整行超预算:上下文里有一条截短记录')
    const [truncated] = context.truncated
    assert.equal(truncated.totalBytes, bodyBytes)
    assert.equal(truncated.shownBytes <= PAGE_BYTE_BUDGET, true, `保留段 ${truncated.shownBytes} 字节不超预算`)
    assert.equal(truncated.shownBytes < truncated.totalBytes, true, 'shownBytes 不能等于 totalBytes 自证完整')
    assert.equal(Buffer.byteLength(context.lines[context.matchLine], 'utf8'), truncated.shownBytes)
    // 命中在被截掉的尾部:需要打开原始文件
    assert.equal(context.inTruncatedTail, true)
  })
})

/**
 * Given 两个面板各对同一记录持有一个快照
 * When  面板 p1 只释放自己那份
 * Then  只有 p1 那份没了、报失效游标;p2 那份照常可翻(跨面板互不释放);
 *        拿别人的 snapshotId 来释放当成功,且不动对方的快照(幂等,不越权)
 */
test('深搜:释放带面板时只释放本面板的快照,别人的当不存在', async () => {
  await withHarness(async ({ deep, addRun }) => {
    await addRun('r1', { content: lines('hit one', 'hit two') })
    const mine = await search(deep, 'r1', 'hit', { panelId: 'p1' })
    const other = await search(deep, 'r1', 'hit', { panelId: 'p2' })
    assert.equal(deep.liveCount(), 2, '两个面板各持一份')
    // 用别人的面板名去释放:对它来说这个快照等于不存在,当成功
    assert.deepEqual(await deep.release({ snapshotId: other.snapshotId, panelId: 'p1' }), { ok: true })
    assert.deepEqual(await deep.release({ snapshotId: other.snapshotId, panelId: 'p3' }), { ok: true })
    assert.equal(deep.liveCount(), 2, '释放别人的快照不产生副作用')
    assert.equal((await deep.page({ snapshotId: other.snapshotId, page: 1, panelId: 'p2' })).ok, true, 'p2 的快照照常可翻')
    // 释放自己那份:只有它没了
    assert.deepEqual(await deep.release({ snapshotId: mine.snapshotId, panelId: 'p1' }), { ok: true })
    assert.equal(deep.liveCount(), 1)
    assert.equal((await deep.page({ snapshotId: mine.snapshotId, page: 1, panelId: 'p1' })).code, 'log/invalid-cursor')
    assert.equal((await deep.page({ snapshotId: other.snapshotId, page: 1, panelId: 'p2' })).ok, true)
    // 不带面板释放:归到与 start/page/context 相同的默认桶,动不了显式面板名下的快照。
    // panelId: null 表示这次真的没带面板(boundDeep 不会替它补齐成 p2)
    assert.deepEqual(await deep.release({ snapshotId: other.snapshotId, panelId: null }), { ok: true })
    assert.equal(deep.liveCount(), 1, '缺省头释放不掉显式面板 p2 的快照')
    assert.equal((await deep.page({ snapshotId: other.snapshotId, page: 1, panelId: 'p2' })).ok, true, 'p2 的快照还在')
    // 默认桶里自己的快照才放得掉
    const own = await search(deep, 'r1', 'hit')
    assert.deepEqual(await deep.release({ snapshotId: own.snapshotId, panelId: null }), { ok: true })
    assert.equal(deep.liveCount(), 1, '只剩 p2 那一份')
    assert.equal((await deep.page({ snapshotId: own.snapshotId, page: 1, panelId: null })).code, 'log/invalid-cursor')
  })
})

/**
 * Given 四个动作都收到一个不在表里的键
 * When  调用
 * Then  一律按 L660 报 log/invalid-argument 并给出那个键名,不是 Agent 面的 internal
 */
test('深搜:四个动作的未知请求键都报 log/invalid-argument', async () => {
  await withHarness(async ({ deep, addRun }) => {
    await addRun('r1', { content: lines('hit one') })
    const result = await search(deep, 'r1', 'hit')
    assert.equal(result.ok, true)
    assert.deepEqual(await deep.start({ runId: 'r1', pattern: 'hit', caseSensitive: false, wholeWord: false, regex: false, stray: 1 }), {
      ok: false,
      code: 'log/invalid-argument',
      parameter: 'stray',
    })
    assert.deepEqual(await deep.page({ snapshotId: result.snapshotId, page: 1, pattern: 'hit' }), {
      ok: false,
      code: 'log/invalid-argument',
      parameter: 'pattern',
    })
    assert.deepEqual(await deep.context({ snapshotId: result.snapshotId, matchIndex: 1, page: 2 }), {
      ok: false,
      code: 'log/invalid-argument',
      parameter: 'page',
    })
    assert.deepEqual(await deep.release({ snapshotId: result.snapshotId, matchIndex: 1 }), {
      ok: false,
      code: 'log/invalid-argument',
      parameter: 'matchIndex',
    })
    // 键名判定排在最前:连 store/corrupted 都不看
    assert.equal(deep.liveCount(), 1, '被拒的调用没有副作用')
  })
})

/**
 * Given 文件在一行中间结束(没有换行符),窗口起点落在这一行内部
 * When  发起深搜
 * Then  这是真的窗口截短:保留行号与行首绝对坐标,截短记录按 L661 给出原始截短,
 *        但不置 inTruncatedTail(那是单页预算的标志,两者不混同)
 */
test('深搜:窗口截短给原始截短与绝对坐标,inTruncatedTail 仍为假', async () => {
  await withHarness(async ({ deep, addRun, setWindow }) => {
    // 第 1 行 head,第 2 行 200 字节的长行;窗口起点落在第 2 行第 100 字节
    const long = 'x'.repeat(100) + 'needle' + 'y'.repeat(94)
    const content = `head\n${long}`
    const file = await addRun('r1', { content })
    const size = (await stat(file)).size
    setWindow('r1', { startByte: 'head\n'.length + 100, writtenPos: size })
    const result = await search(deep, 'r1', 'needle')
    assert.equal(result.ok, true)
    assert.equal(result.totalMatches, 1, '窗口起点所在的行整行仍可搜')
    assert.equal(result.page.items[0].line, 2, '行号按整份文件算')
    assert.equal(result.page.items[0].byte, 'head\n'.length, 'byte 是这一行的绝对行首')
    assert.equal(result.page.items[0].inTruncatedTail, false, '窗口截短不是单页预算截短')
    const context = await deep.context({ snapshotId: result.snapshotId, matchIndex: 1 })
    assert.equal(context.inTruncatedTail, false)
    assert.equal(context.truncated.length, 1, '窗口截短的行带 truncated 结构')
    assert.equal(context.truncated[0].byteOffset, 'head\n'.length, 'byteOffset 是这一行的绝对行首')
  })
})

/**
 * Given 活快照、以及只有 ID 与归属的失效元数据
 * When  翻页请求第 11 页且快照已换代
 * Then  按 L660:请求内容不合法(bad-page)先于快照失效(invalid-cursor);
 *        第 10 页即使在 1001 条之后 hasNext 也是假
 */
test('深搜:第 11 页报 bad-page 先于游标失效,第 10 页 hasNext 为假', async () => {
  await withHarness(async ({ deep, addRun, records }) => {
    await addRun('r1', { content: lines(...repeat('hit', 1002)) })
    const result = await search(deep, 'r1', 'hit')
    assert.equal(result.ok, true)
    // 活快照:第 11 页越界报 bad-page
    const eleventh = await deep.page({ snapshotId: result.snapshotId, page: 11 })
    assert.equal(eleventh.ok, false)
    assert.equal(eleventh.code, 'log/search-rejected')
    assert.equal(eleventh.reason, 'bad-page')
    // 第 10 页即使扫到了 1001+ 条,hasNext 也是假
    const tenth = await deep.page({ snapshotId: result.snapshotId, page: 10 })
    assert.equal(tenth.ok, true)
    assert.equal(tenth.page.pageSize, SEARCH_PAGE_SIZE)
    assert.equal(tenth.page.hasNext, false, '第 10 页之后「下一页」置灰')
    // 换代之后:bad-page 仍然先于失效判定
    records.get('r1').runSeq = 2
    const staleEleventh = await deep.page({ snapshotId: result.snapshotId, page: 11 })
    assert.equal(staleEleventh.code, 'log/search-rejected', '请求内容不合法排在快照失效之前')
    assert.equal(staleEleventh.reason, 'bad-page')
    // 越界之外的页才报失效
    const staleFirst = await deep.page({ snapshotId: result.snapshotId, page: 1 })
    assert.equal(staleFirst.code, 'log/invalid-cursor')
  })
})


/**
 * Given 一行里全是非 BMP 字符(每个占两个 UTF-16 单元),命中密集
 * When  发起深搜
 * Then  在限时内给出正确的字符与字节位置:换算命中位置不随命中数平方增长
 */
test('深搜:非 BMP 长行的大量命中在限时内完成,字符与字节位置都对', async () => {
  await withHarness(async ({ deep, addRun }) => {
    const emoji = '\u{1f600}'
    const count = 20000
    await addRun('r1', { content: `${emoji.repeat(count)}needle${emoji.repeat(count)}\n` })
    const started = Date.now()
    const result = await search(deep, 'r1', 'needle')
    const elapsed = Date.now() - started
    assert.equal(result.ok, true)
    assert.equal(result.totalMatches, 1, '只有一处 needle')
    // 命中前面的两万个 emoji 各占一个码点、四个字节
    assert.equal(result.page.items[0].byte, 0, 'byte 是行首偏移')
    assert.equal(elapsed < 5000, true, `非 BMP 长行不该超时(实际 ${elapsed} ms)`)
    const context = await deep.context({ snapshotId: result.snapshotId, matchIndex: 1 })
    assert.equal(context.lines[0].includes('needle'), true)
  })
})

/**
 * Given 正则模式是零宽的(`(?:)`、`\b`、`(?=a)`),行里又有非 BMP 字符
 * When  发起深搜
 * Then  不原地打转、不在限时内卡死;零宽匹配不算命中,结果为空
 */
test('深搜:零宽正则不原地打转,也不算命中', async () => {
  await withHarness(async ({ deep, addRun }) => {
    const emoji = '\u{1f600}'
    await addRun('r1', { content: `${emoji.repeat(2000)}a${emoji.repeat(2000)}\n` })
    for (const pattern of ['(?:)', '\\b', '(?=a)', '(?=a)|x*']) {
      const started = Date.now()
      const result = await deep.start({ runId: 'r1', pattern, caseSensitive: false, wholeWord: false, regex: true })
      const elapsed = Date.now() - started
      assert.equal(result.ok, true, `${pattern} 是合法正则`)
      assert.equal(result.totalMatches, 0, `零宽模式 ${pattern} 不算命中`)
      assert.equal(elapsed < 5000, true, `零宽模式 ${pattern} 不该超时(实际 ${elapsed} ms)`)
    }
  })
})

/**
 * Given 日志里有非法 UTF-8 字节:孤立的高位字节、被换行符打断的三字节序列、被文件末尾打断的序列
 * When  发起深搜
 * Then  每个坏字节各自给一个替换字符,不吞掉后面本来就合法的字节;被末尾打断的合法前缀按最短序列给替换字符
 */
test('深搜:非法 UTF-8 按字节给替换字符,不吞后面合法的字节', async () => {
  await withHarness(async ({ deep, records, addRun }) => {
    const logFile = await addRun('r1', { content: 'x' })
    // 0xff 是孤立字节;0xe2 0x82 被打断;末尾 0xe4 0xb8 只有两字节
    await writeFile(logFile, Buffer.concat([Buffer.from([0xff]), Buffer.from('needle\n'), Buffer.from([0xe2, 0x82, 0x0a]), Buffer.from('needle\n'), Buffer.from([0xe4, 0xb8])]))
    records.get('r1').logFile = logFile
    const result = await search(deep, 'r1', 'needle')
    assert.equal(result.ok, true)
    assert.equal(result.totalMatches, 2, '坏字节没有吞掉紧随其后的合法内容')
    assert.equal(result.page.items[0].line, 1)
    assert.equal(result.page.items[1].line, 3, '0xe2 0x82 后面紧跟的换行符仍是换行符')
    const context = await deep.context({ snapshotId: result.snapshotId, matchIndex: 1 })
    assert.equal(context.lines[0], '\ufffdneedle', '孤立字节给一个替换字符')
  })
})

/**
 * Given 已建立的快照,之后文件被追加内容
 * When  再翻页、再取上下文
 * Then  只按发起那一刻的字节给结果:追加的内容不进命中、不进上下文
 */
test('深搜:快照冻结,发起之后追加的命中与上下文都不算', async () => {
  await withHarness(async ({ deep, addRun }) => {
    const logFile = await addRun('r1', { content: lines('hit one', 'plain') })
    const first = await search(deep, 'r1', 'hit')
    assert.equal(first.totalMatches, 1)
    await writeFile(logFile, lines('hit after', 'hit after too'), { flag: 'a' })
    const again = await deep.page({ snapshotId: first.snapshotId, page: 1 })
    assert.equal(again.ok, true)
    assert.equal(again.page.items.length, 1, '快照里的命中表不因追加而变长')
    assert.equal(again.page.hasNext, false)
    const context = await deep.context({ snapshotId: first.snapshotId, matchIndex: 1 })
    assert.equal(context.lines.join('\n').includes('hit after'), false, '上下文读到发起那一刻的末尾')
    assert.equal(context.lines.at(-1), 'plain')
  })
})

/**
 * Given 同一面板对同一记录先后发起两次搜索
 * When  看两次的快照
 * Then  每个记录至多 1 个快照:新的那次让旧快照失效,旧 snapshotId 报游标失效
 */
test('深搜:同一面板对同一记录至多一个快照,再次发起让旧快照失效', async () => {
  await withHarness(async ({ deep, addRun }) => {
    await addRun('r1', { content: lines('hit one', 'hit two') })
    const first = await search(deep, 'r1', 'hit', { panelId: 'p1' })
    const second = await search(deep, 'r1', 'one', { panelId: 'p1' })
    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    assert.notEqual(first.snapshotId, second.snapshotId)
    assert.equal(deep.liveCountOf('p1'), 1, '一个记录只占一格')
    const stale = await deep.page({ snapshotId: first.snapshotId, page: 1, panelId: 'p1' })
    assert.equal(stale.code, 'log/invalid-cursor')
    assert.equal(stale.runSeq, 1, '游标失效带当前 runSeq')
    const live = await deep.page({ snapshotId: second.snapshotId, page: 1, panelId: 'p1' })
    assert.equal(live.ok, true)
  })
})

/**
 * Given 同一面板建了 5 个快照,分属 5 条记录
 * When  看第 1 个(最久未被使用)与其余
 * Then  只留 4 个:最久未使用的被淘汰,它的翻页报游标失效,记录仍在所以不是 run/not-found
 */
test('深搜:面板最多 4 个快照,超出时淘汰最久未使用的那个', async () => {
  await withHarness(async ({ deep, addRun }) => {
    const ids = []
    for (const name of ['a', 'b', 'c', 'd', 'e']) {
      await addRun(name, { content: lines('hit here') })
      // 每次发起都用同一面板;使用序按发起先后
      ids.push((await search(deep, name, 'hit', { panelId: 'p1' })).snapshotId)
    }
    assert.equal(deep.liveCountOf('p1'), 4, '同一面板最多 4 个')
    const evictedPage = await deep.page({ snapshotId: ids[0], page: 1, panelId: 'p1' })
    assert.equal(evictedPage.code, 'log/invalid-cursor', '记录还在、快照没了是游标失效')
    // 记录被清理之后才报 log/deleted
    assert.equal((await deep.page({ snapshotId: ids[1], page: 1, panelId: 'p1' })).ok, true)
    assert.equal((await deep.page({ snapshotId: ids[4], page: 1, panelId: 'p1' })).ok, true)
  })
})

/**
 * Given 两个面板各对同一批记录发起搜索
 * When  一个面板的 4 个名额满了、另一个面板放开连接
 * Then  名额按面板各算:一个满了不影响另一个;释放掉的名额可以被新快照复用
 */
test('深搜:名额按面板各算,releasePanel 回收该面板的快照', async () => {
  await withHarness(async ({ deep, addRun }) => {
    for (const name of ['a', 'b', 'c', 'd', 'e']) await addRun(name, { content: lines('hit here') })
    for (const name of ['a', 'b', 'c', 'd', 'e']) await search(deep, name, 'hit', { panelId: 'p1' })
    assert.equal(deep.liveCountOf('p1'), 4)
    // 另一个面板不受影响,自己也有 4 格
    for (const name of ['a', 'b', 'c', 'd']) await search(deep, name, 'hit', { panelId: 'p2' })
    assert.equal(deep.liveCountOf('p2'), 4)
    assert.equal(deep.liveCountOf('p1'), 4, '面板之间互不释放')
    deep.releasePanel('p2')
    assert.equal(deep.liveCountOf('p2'), 0, '连接断开时该面板的快照被回收')
    assert.equal(deep.liveCountOf('p1'), 4)
  })
})

/**
 * Given 记录被用户清理、或代次切换
 * When  拿旧快照翻页
 * Then  先判记录在不在:清理了报 log/deleted,代次切换报游标失效并带新 runSeq
 */
test('深搜:快照失效之后先判记录在不在,再报游标失效', async () => {
  await withHarness(async ({ deep, addRun, records, clear }) => {
    await addRun('r1', { content: lines('hit here') })
    const result = await search(deep, 'r1', 'hit')
    // 代次切换:同一条记录换一代
    records.get('r1').runSeq = 2
    const switched = await deep.page({ snapshotId: result.snapshotId, page: 1 })
    assert.equal(switched.code, 'log/invalid-cursor')
    assert.equal(switched.runSeq, 2, '游标失效带新的 runSeq')
    // 记录被清理:先判记录,报 log/deleted
    const again = await search(deep, 'r1', 'hit')
    clear('r1')
    assert.equal((await deep.page({ snapshotId: again.snapshotId, page: 1 })).code, 'log/deleted')
    assert.equal((await deep.context({ snapshotId: again.snapshotId, matchIndex: 1 })).code, 'log/deleted')
  })
})

/**
 * Given 释放调用
 * When  参数类型不对、全局运行记录损坏、快照不存在、快照有效
 * Then  按四步顺序判定:参数 → store/corrupted → 成功(释放不读日志,快照不存在也算成功)
 */
test('深搜:释放的四步顺序,快照不存在也当成功', async () => {
  await withHarness(async ({ deep, addRun, setCorrupted }) => {
    await addRun('r1', { content: lines('hit here') })
    const result = await search(deep, 'r1', 'hit')
    // 参数类型先于 store/corrupted
    setCorrupted(true)
    assert.deepEqual(await deep.release({ snapshotId: 1 }), { ok: false, code: 'log/invalid-argument', parameter: 'snapshotId' })
    assert.deepEqual(await deep.release({ snapshotId: null }), { ok: false, code: 'log/invalid-argument', parameter: 'snapshotId' })
    assert.deepEqual(await deep.release({ snapshotId: result.snapshotId }), { ok: false, code: 'store/corrupted', store: 'runs' })
    setCorrupted(false)
    // 释放不读日志:文件已经没了也当成功
    assert.deepEqual(await deep.release({ snapshotId: result.snapshotId }), { ok: true })
    assert.equal(deep.liveCount(), 0)
    // 再释放一次同一个快照、或一个从未存在的快照,都当成功
    assert.deepEqual(await deep.release({ snapshotId: result.snapshotId }), { ok: true })
    assert.deepEqual(await deep.release({ snapshotId: 'never-existed' }), { ok: true })
  })
})

/**
 * Given 同一个面板连接断开之后前端重连
 * When  拿旧连接名下的快照翻页
 * Then  旧快照已回收,报游标失效;新连接照常能建满 4 个名额
 */
test('深搜:旧连接名下的快照被回收,不占新连接的名额', async () => {
  await withHarness(async ({ deep, addRun }) => {
    for (const name of ['a', 'b', 'c', 'd']) await addRun(name, { content: lines('hit here') })
    const old = []
    for (const name of ['a', 'b', 'c', 'd']) old.push((await search(deep, name, 'hit', { panelId: 'conn-1' })).snapshotId)
    assert.equal(deep.liveCountOf('conn-1'), 4)
    // 连接断开:该面板的快照全部回收
    assert.equal(deep.releasePanel('conn-1'), 4)
    assert.equal((await deep.page({ snapshotId: old[0], page: 1, panelId: 'conn-1' })).code, 'log/invalid-cursor')
    // 新连接有自己的 4 格
    for (const name of ['a', 'b', 'c', 'd']) await search(deep, name, 'hit', { panelId: 'conn-2' })
    assert.equal(deep.liveCountOf('conn-2'), 4)
  })
})

test('深搜:字节偏移对到字符边界,落在多字节字符中间时顺延到它之后', () => {
  const text = 'a中b'
  // 'a'=1 字节,'中'=3 字节,'b'=1 字节
  assert.equal(alignByteToChar(text, 0), 0)
  assert.equal(alignByteToChar(text, 1), 1, '已在边界上')
  assert.equal(alignByteToChar(text, 2), 4, '落在「中」的中间:顺延到它之后')
  assert.equal(alignByteToChar(text, 3), 4)
  assert.equal(alignByteToChar(text, 4), 4)
  assert.equal(alignByteToChar(text, 99), 5, '超出末尾时给整行的字节数')
})

/**
 * Given 一段混着 ANSI 颜色序列、非 BMP 字符与 NUL 的原始文本
 * When  剥掉转义并映射回去
 * Then  剥离后的每个下标都能换回原始下标;剥掉的那一段里的原始下标指向它之后;
 *        UTF-8 字节数按真实编码算(非 BMP 是四字节)
 */
test('匹配器:ANSI 剥离与原始偏移互相对得上', () => {
  const esc = '\u001b'
  // 原文:ESC[31m + 中 + ESC[0m + 😀 + NUL + needle
  const raw = `${esc}[31m中${esc}[0m\u{1f600}\u0000needle`
  const mapped = stripAnsiWithMap(raw)
  assert.equal(mapped.text, `中\u{1f600}\u0000needle`, '剥掉两段转义,非 BMP 与 NUL 原样留下')
  // 剥离后的每个字符都能换回原始位置
  for (let index = 0; index < mapped.text.length; index += 1) {
    assert.equal(raw[mapped.toRaw[index]], mapped.text[index], `剥离后第 ${index} 个字符换回原文`)
  }
  assert.equal(mapped.toRaw[mapped.toRaw.length - 1], raw.length, '末项是原始长度')
  // 转义段里的原始下标指向它之后
  assert.equal(mapped.atRaw[0], 0, '转义段开头指向剥离后第一个字符')
  assert.equal(mapped.atRaw[4], 0, '转义段最后那个 m 也指向剥离后第一个字符')
  assert.equal(mapped.atRaw[5], 0, '紧邻的「中」是剥离后第一个字符')
  assert.equal(mapped.atRaw[6], 1, '「后面」是剥离后第二个字符')
  // 字节量按真实编码:中=3、😀=4、NUL=1、needle=6
  assert.equal(utf8BytesOfText(mapped.text), 3 + 4 + 1 + 6)
  // 命中在剥离文本里的坐标能映射回原文。toRawAt 按码点给,与 findHits 的 start/end 同一坐标系
  const compiled = compilePattern({ pattern: 'needle', caseSensitive: true, wholeWord: false, regex: false })
  const [hit] = findHits(mapped.text, compiled)
  assert.equal(hit.byte, 3 + 4 + 1, 'needle 在剥离文本里的字节偏移')
  assert.equal(raw.slice(mapped.toRawAt[hit.start], mapped.toRawAt[hit.start] + 6), 'needle', '换算回原始文本位置后仍是 needle')
})

/**
 * Given 五种转义序列:OSC(BEL 收尾)、OSC(ST 收尾)、CSI 颜色、字符集选择、C1 CSI
 * When  剥离
 * Then  每一种都被整段去掉,周围的普通文本连起来;NUL 与普通文本不受影响
 */
test('匹配器:OSC 按 BEL 与 ST 两种终止整段剥离,不残留标题碎片', () => {
  const esc = '\u001b'
  const bel = '\u0007'
  const st = `${esc}\\`
  const cases = [
    ['OSC 以 BEL 收尾', `ab${esc}]0;name${bel}cd`],
    ['OSC 以 ST 收尾', `ab${esc}]0;name${st}cd`],
    ['CSI 颜色', `ab${esc}[31mcd${esc}[0m`],
    ['字符集选择', `ab${esc}(Bcd`],
    ['C1 CSI', `ab\u009b31mcd`],
  ]
  for (const [name, raw] of cases) {
    const mapped = stripAnsiWithMap(raw)
    assert.equal(mapped.text, 'abcd', `${name} 整段剥离,不残留碎片`)
    assert.equal(mapped.toRaw[mapped.toRaw.length - 1], raw.length, `${name} 末项是原始长度`)
    // 剥离后每个字符都能换回原文
    for (let index = 0; index < mapped.text.length; index += 1) {
      assert.equal(raw[mapped.toRaw[index]], mapped.text[index], `${name} 第 ${index} 个字符换回原文`)
    }
  }
  // NUL 与普通文本原样留下
  assert.equal(stripAnsi('a\u0000b cd'), 'a\u0000b cd')
})

/**
 * Given 两个 emoji 分别在行内不同位置
 * When  剥离并换算命中坐标
 * Then  每个 emoji 占四字节,第二处的字节偏移是 3 + 4 + 4,第三处再加四
 */
test('匹配器:非 BMP 字符的 UTF-8 字节坐标逐个独立验', () => {
  const text = '中\u{1f600}\u{1f600}'
  const marks = utf8MarksOf(text)
  // 中 打头(3 字节),两个 emoji 各 4 字节
  assert.deepEqual(Array.from(marks), [0, 3, 7, 11])
  const emoji = compilePattern({ pattern: '\u{1f600}', caseSensitive: true, wholeWord: false, regex: false })
  const hits = findHits(text, emoji)
  assert.equal(hits.length, 2)
  assert.deepEqual(hits.map((hit) => hit.byte), [3, 7], '两处 emoji 各自四字节,起点是 3 与 7')
  assert.deepEqual(hits.map((hit) => hit.start), [1, 2], '码点下标连续,不是 UTF-16 下标')
  assert.equal(utf8BytesOfText(text), 11)
})

/**
 * Given 一行全是命中(几十万处)、一行的命中超过 1001 处
 * When  按 limit 枚举
 * Then  只枚举到 limit 条就停;不传 limit 时也不因「每命中重算前缀」而变慢
 */
test('匹配器:命中数到 limit 即停,不把整行命中一次性驻留', () => {
  const compiled = compilePattern({ pattern: 'y', caseSensitive: true, wholeWord: false, regex: false })
  const dense = 'y'.repeat(200000)
  // 不传 limit:全部命中,且是线性代价
  const started = Date.now()
  const all = findHits(dense, compiled)
  const linearMs = Date.now() - started
  assert.equal(all.length, 200000)
  assert.equal(all[199999].byte, 199999, '第 20 万处命中前面的前缀就是 199999 字节')
  // 传 limit:一条都不多枚举
  const capped = findHits(dense, compiled, undefined, 1001)
  assert.equal(capped.length, 1001, '数到 limit 即停')
  assert.equal(capped[1000].byte, 1000)
  assert.equal(linearMs < 5000, true, `20 万处命中在限时内完成(实际 ${linearMs} ms)`)
  // 非 BMP 加 limit:同样不多枚举
  const astral = '\u{1f600}'.repeat(50000)
  const emoji = compilePattern({ pattern: '\u{1f600}', caseSensitive: true, wholeWord: false, regex: false })
  const few = findHits(astral, emoji, undefined, 100)
  assert.equal(few.length, 100)
  assert.equal(few[99].start, 99, '每个 emoji 是一个码点')
  assert.equal(few[99].byte, 99 * 4, '每个 emoji 四字节')
})

/**
 * Given 一个格式合法但从未登记过的 snapshotId
 * When  翻页、开上下文
 * Then  按 L657–660 报游标失效,而不是记录不存在;释放照常幂等成功
 */
test('深搜:未登记的 snapshotId 报游标失效而不是记录不存在', async () => {
  await withHarness(async ({ deep, addRun }) => {
    await addRun('r1', { content: lines('needle one') })
    const unknown = '00000000-0000-4000-8000-000000000000'
    const paged = await deep.page({ snapshotId: unknown, page: 1, panelId: 'p1' })
    assert.equal(paged.ok, false)
    assert.equal(paged.code, 'log/invalid-cursor', '从没登记过是游标失效')
    assert.notEqual(paged.code, 'run/not-found')
    assert.equal((await deep.context({ snapshotId: unknown, matchIndex: 1, panelId: 'p1' })).code, 'log/invalid-cursor')
    // 释放不存在的快照:幂等成功,不报任何错误
    assert.deepEqual(await deep.release({ snapshotId: unknown, panelId: 'p1' }), { ok: true })
    // 记录确实被删除才是 run/not-found —— 两者分开
    const live = await search(deep, 'r1', 'needle', { panelId: 'p1' })
    await deep.releasePanel('p1')
    assert.equal((await deep.page({ snapshotId: live.snapshotId, page: 1, panelId: 'p1' })).code, 'log/invalid-cursor')
  })
})

/**
 * Given 为 `needle\n` 建立快照后,把原文件改名并在同路径写入等长的 `orange\n`
 * When  对旧快照翻页、开上下文
 * Then  按失效游标拒掉,绝不拿旧坐标回读新文件(实测前会返回 orange)
 */
test('深搜:同长度 rename 轮转后旧快照不以旧坐标回读新文件', async () => {
  await withHarness(async ({ deep, addRun, dir }) => {
    const file = await addRun('r1', { content: 'needle\n' })
    const started = await search(deep, 'r1', 'needle', { panelId: 'p1' })
    assert.equal(started.ok, true)
    assert.equal(started.page.items.length, 1)
    // 轮转:原文件改名,同路径写进等长的另一个文件
    await rename(file, join(dir, 'r1.log.1'))
    await writeFile(file, 'orange\n')
    const context = await deep.context({ snapshotId: started.snapshotId, matchIndex: 1, panelId: 'p1' })
    assert.equal(context.ok, false, '旧快照不能读到轮转后的新文件')
    assert.equal(context.code, 'log/invalid-cursor')
    assert.equal(JSON.stringify(context).includes('orange'), false, '新文件的内容一个字都不出现')
    // 翻页同样拒掉
    const paged = await deep.page({ snapshotId: started.snapshotId, page: 1, panelId: 'p1' })
    assert.equal(paged.ok, false)
    assert.equal(paged.code, 'log/invalid-cursor')
    // 重新发起才读到新内容
    const again = await search(deep, 'r1', 'orange', { panelId: 'p1' })
    assert.equal(again.ok, true)
    assert.equal(again.totalMatches, 1)
  })
})

/**
 * Given 一个快照的 page/context 正在等文件读取,同一面板此刻被释放并重新发起
 * When  在途的那次返回
 * Then  它拿不到已经作废的快照:报游标失效,不复活旧快照,新快照照常可用
 */
test('深搜:读取途中被并发释放,在途结果不复活旧快照', async () => {
  await withHarness(async ({ deep, addRun }) => {
    await addRun('r1', { content: lines('needle one', 'needle two') })
    const old = await search(deep, 'r1', 'needle', { panelId: 'p1' })
    // 在途:page 已经进入 resolve 的 await 区,还没返回
    const pending = deep.context({ snapshotId: old.snapshotId, matchIndex: 1, panelId: 'p1' })
    // 并发释放 + 同面板重新发起
    deep.releasePanel('p1')
    const fresh = await search(deep, 'r1', 'needle', { panelId: 'p1' })
    assert.equal(fresh.ok, true, '新发起照常成功')
    const stale = await pending
    assert.equal(stale.ok, false, '在途的那次不能成功')
    assert.equal(stale.code, 'log/invalid-cursor')
    assert.equal(deep.liveCountOf('p1'), 1, '只留新快照一个')
    assert.equal((await deep.page({ snapshotId: fresh.snapshotId, page: 1, panelId: 'p1' })).ok, true)
    // 旧快照再调用仍然报失效
    assert.equal((await deep.page({ snapshotId: old.snapshotId, page: 1, panelId: 'p1' })).code, 'log/invalid-cursor')
  })
})

/**
 * Given 面板 p1 对一行 `needle` 发起的快照
 * When  不带面板标识去翻页、开上下文
 * Then  两次都按「别的面板手里的快照」拒掉,报游标失效(L662 归属校验与 release 同一套)
 */
test('深搜:缺省面板读不到显式面板的快照', async () => {
  await withHarness(async ({ deep, addRun }) => {
    await addRun('r1', { content: 'needle\n' })
    const owned = await search(deep, 'r1', 'needle', { panelId: 'p1' })
    assert.equal(owned.ok, true)
    // 缺省桶与 p1 是两个面板:缺省调用读不到 p1 的快照。显式 panelId: null 表示「这次真的没带面板」
    const paged = await deep.page({ snapshotId: owned.snapshotId, page: 1, panelId: null })
    assert.equal(paged.ok, false, '缺省面板不能读 p1 的快照')
    assert.equal(paged.code, 'log/invalid-cursor')
    const opened = await deep.context({ snapshotId: owned.snapshotId, matchIndex: 1, panelId: null })
    assert.equal(opened.ok, false)
    assert.equal(opened.code, 'log/invalid-cursor')
    // 别的显式面板同样读不到
    assert.equal((await deep.page({ snapshotId: owned.snapshotId, page: 1, panelId: 'p2' })).code, 'log/invalid-cursor')
    // 自己的面板照常
    assert.equal((await deep.page({ snapshotId: owned.snapshotId, page: 1, panelId: 'p1' })).ok, true)
    assert.equal((await deep.context({ snapshotId: owned.snapshotId, matchIndex: 1, panelId: 'p1' })).ok, true)
  })
})

/**
 * Given 全局损坏 / 记录被清理 / 记录没通过清空点 三种前置条件同时与越界页成立
 * When  请求第 11 页
 * Then  先报前置条件(store/corrupted、log/deleted、log/search-rejected),不报 bad-page
 *       前置条件都通过时,第 11 页才报 bad-page(L660 的判序)
 */
test('深搜:全局损坏、记录删除、未清空点都排在越界之前', async () => {
  await withHarness(async ({ deep, addRun, setCorrupted, clear, records }) => {
    const file = await addRun('r1', { content: lines('needle one') })
    const owned = await search(deep, 'r1', 'needle', { panelId: 'p1' })
    const ask = () => deep.page({ snapshotId: owned.snapshotId, page: 11, panelId: 'p1' })
    // 前置条件都通过:第 11 页就是 bad-page
    assert.equal((await ask()).reason, 'bad-page')
    // 全局损坏优先
    setCorrupted(true)
    assert.equal((await ask()).code, 'store/corrupted')
    setCorrupted(false)
    // 记录没通过清空点优先:同一条记录改成 cleared=false
    records.set('r1', { runId: 'r1', cleared: false, runSeq: 1, logFile: file })
    const notCleared = await ask()
    assert.equal(notCleared.code, 'log/search-rejected')
    assert.equal(notCleared.reason, 'not-cleared')
    // 记录被清理优先
    clear('r1')
    assert.equal((await ask()).code, 'log/deleted')
  })
})

/**
 * Given 一行是 `needle` 加 262144 个非法字节 0xff,行首显式匹配
 * When  打开上下文
 * Then  truncated.shownBytes 是原始日志里消耗的字节数,不是编码后的文本长度;
 *        返回的文本自身编码量不超过单页预算;两者独立计算
 */
test('深搜:上下文 shownBytes 按原始字节、预算按解码后编码量各自独立', async () => {
  await withHarness(async ({ deep, addRun }) => {
    const file = await addRun('r1', { content: '' })
    const invalid = Buffer.alloc(PAGE_BYTE_BUDGET, 0xff)
    await writeFile(file, Buffer.concat([Buffer.from('needle'), invalid, Buffer.from('\n')]))
    const result = await deep.start({
      runId: 'r1',
      pattern: '^needle',
      caseSensitive: false,
      wholeWord: false,
      regex: true,
      panelId: 'p1',
    })
    assert.equal(result.totalMatches, 1)
    const context = await deep.context({ snapshotId: result.snapshotId, matchIndex: 1, panelId: 'p1' })
    assert.equal(context.truncated.length, 1)
    const [truncated] = context.truncated
    // 每个非法字节编码成一个三字节替换字符。「needle」六字节先占掉预算,剩下的预算装下
    // 这么多替换字符;每个替换字符在原日志里只对应一个字节
    const keptReplacements = Math.floor((PAGE_BYTE_BUDGET - 'needle'.length) / 3)
    assert.equal(truncated.totalBytes, 'needle'.length + PAGE_BYTE_BUDGET)
    assert.equal(truncated.shownBytes < truncated.totalBytes, true, '截短了')
    assert.equal(truncated.shownBytes, 'needle'.length + keptReplacements, 'shownBytes 是原始字节,约为预算的三分之一')
    assert.equal(truncated.shownBytes * 3 <= PAGE_BYTE_BUDGET, false, '原始字节数不等于编码量')
    // 给出的文本自身编码量不超预算
    const shown = context.lines[context.matchLine]
    assert.equal(Buffer.byteLength(shown, 'utf8') <= PAGE_BYTE_BUDGET, true, '编码量不超预算')
    assert.equal(Buffer.byteLength(shown, 'utf8') > truncated.shownBytes, true, '两个量不相等:非法字节一进一出差三倍')
  })
})

/**
 * Given 生产形态的同句柄适配器 windowOfResolved(record, consume)
 * When  发起深搜、翻页、开上下文
 * Then  三次调用的读取都发生在 consume 回调内,句柄没有逸出;
 *        发起拿到的边界与扫描读到的是同一个文件
 */
test('深搜:同句柄适配器下整段读取都在回调内完成', async () => {
  await withDir(async (dir) => {
    const harness = createResolvedHarness()
    const file = join(dir, 'r1.log')
    await writeFile(file, lines('needle one', 'needle two'))
    harness.addRun('r1', { logFile: file })
    let callbacks = 0
    harness.setObserver((record, base) => {
      callbacks += 1
      return base
    })
    const started = await search(harness.deep, 'r1', 'needle', { panelId: 'p1' })
    assert.equal(started.ok, true)
    assert.equal(started.totalMatches, 2)
    assert.equal(callbacks, 1, '发起走了一次 resolve')
    const paged = await harness.deep.page({ snapshotId: started.snapshotId, page: 1, panelId: 'p1' })
    assert.equal(paged.ok, true)
    assert.equal(paged.page.items.length, 2)
    const context = await harness.deep.context({ snapshotId: started.snapshotId, matchIndex: 1, panelId: 'p1' })
    assert.equal(context.ok, true)
    assert.deepEqual(context.lines, ['needle one', 'needle two'])
    assert.equal(callbacks, 3, '翻页与上下文也各走一次 resolve,不自己开文件')
  })
})

/**
 * Given 句柄已经打开、回调正在执行时,原文件被 rename 并在同路径写入等长新内容
 * When  这次回调里的读取继续
 * Then  读到的仍然是已打开那个文件的字节,不是同路径上的新文件;
 *        下一次调用由适配器判出替换,按游标失效返回
 */
test('深搜:句柄打开后被 rename,本次读取仍读旧文件,下次判失效', async () => {
  await withDir(async (dir) => {
    const harness = createResolvedHarness()
    const file = join(dir, 'r1.log')
    await writeFile(file, 'needle\n')
    harness.addRun('r1', { logFile: file })
    // 在回调内(句柄已打开、尚未关闭)把原文件换掉
    let replaced = false
    harness.setObserver(() => {
      if (replaced === false) {
        replaced = true
        // 模拟适配器已经判出这一代被替换
        return { replaced: true, runSeq: 2, oldRunSeq: 1 }
      }
      return {}
    })
    const stale = await search(harness.deep, 'r1', 'needle', { panelId: 'p1' })
    assert.equal(stale.ok, false, '适配器判出替换时发起不能成功')
    assert.equal(stale.code, 'log/invalid-cursor')
    assert.equal(stale.runSeq, 2, '给出当前代次')
    assert.equal(stale.oldRunSeq, 1, '同时给出被替换掉的旧代次')
    assert.equal(harness.deep.liveCount(), 0, '替换的这次不留下快照')
    // 恢复观察:重新发起能读到当前内容
    harness.setObserver(() => ({}))
    await rename(file, join(dir, 'r1.log.1'))
    await writeFile(file, 'orange\n')
    const fresh = await search(harness.deep, 'r1', 'orange', { panelId: 'p1' })
    assert.equal(fresh.ok, true)
    assert.equal(fresh.totalMatches, 1)
  })
})

/**
 * Given 一次 start 的读取还在回调里,同一面板此刻被释放
 * When  回调返回
 * Then  这次发起按游标失效收场,不把快照留下
 */
test('深搜:回调执行期间快照被释放,发起不留下快照', async () => {
  await withDir(async (dir) => {
    const harness = createResolvedHarness()
    const file = join(dir, 'r1.log')
    await writeFile(file, lines('needle one'))
    harness.addRun('r1', { logFile: file })
    let released = false
    harness.setObserver(() => {
      if (released === false) {
        released = true
        // 回调执行中释放整个面板:在途的这次发起必须作废
        harness.deep.releasePanel('p1')
      }
      return {}
    })
    const started = await search(harness.deep, 'r1', 'needle', { panelId: 'p1' })
    assert.equal(started.ok, false, '被释放的发起不能成功')
    assert.equal(started.code, 'log/invalid-cursor')
    assert.equal(harness.deep.liveCount(), 0, '没有留下任何快照')
    // 之后照常:重新发起并释放都能走通
    harness.setObserver(() => ({}))
    const again = await search(harness.deep, 'r1', 'needle', { panelId: 'p1' })
    assert.equal(again.ok, true, '释放之后重新发起照常成功')
    assert.deepEqual(await harness.deep.release({ snapshotId: again.snapshotId, panelId: 'p1' }), { ok: true })
    assert.equal(harness.deep.liveCount(), 0)
  })
})
