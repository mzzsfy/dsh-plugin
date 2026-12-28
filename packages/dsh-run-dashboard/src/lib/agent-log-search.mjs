import { createDeepSearch, SUMMARY_CHARS, TRUNCATED_AT } from './deep-search.mjs'

export const DEFAULT_CONTEXT = 3
export const MAX_SEARCH_UNITS = 1024
const CONTEXT_LINE_BYTES = 2 * 1024

// 命中按列递增；只向前换算片段起点，不展开整条长行或让短切片持有原文。
function summarizeHits(text, hits, summaries, base) {
  let point = 0
  let unit = 0
  for (const hit of hits) {
    const from = Math.max(0, hit.start - Math.floor(SUMMARY_CHARS / 3))
    while (point < from) {
      unit += text.codePointAt(unit) > 0xffff ? 2 : 1
      point++
    }
    const chars = []
    for (const char of text.slice(unit)) {
      if (chars.length === SUMMARY_CHARS) {
        chars.push('…')
        break
      }
      chars.push(char)
    }
    summaries.set(base++, (from ? '…' : '') + chars.join(''))
  }
}

// Agent 没有面板断连事件。独立实例隔离面板命名空间，全体会话共享有界的最近使用名额。
export function createAgentLogSearch({ lookup, limitBytes, windowOfResolved, deletedOf }) {
  const engine = createDeepSearch({ lookup, limitBytes, windowOfResolved, deletedOf,
    corrupted: () => false, agent: { lineBytes: CONTEXT_LINE_BYTES, summarizeHits } })

  async function search(args, { workspace, sessionId }) {
    const { runId, q, caseSensitive = false, wholeWord = false, offset = 0, limit, matchIndex, context = DEFAULT_CONTEXT } = args
    const panelId = JSON.stringify([workspace, sessionId])
    const cursor = { snapshotId: args.snapshotId, panelId }
    if (q === undefined && !engine.owns(cursor.snapshotId, runId, panelId)) return { ok: false, code: 'log/invalid-cursor' }
    if (args.release) return engine.release(cursor)
    if (matchIndex !== undefined) {
      const result = await engine.context({ ...cursor, matchIndex }, { radius: context })
      if (!result.ok) return result
      const { match, matchLine, lines, truncated, runSeq } = result
      return { ok: true, runId, runSeq, snapshotId: cursor.snapshotId, matchIndex, match,
        firstLine: match.line - matchLine, matchLine: match.line, lines, truncated }
    }
    const result = q === undefined
      ? await engine.range({ ...cursor, offset, limit })
      : await engine.start({ panelId, runId, pattern: q, caseSensitive, wholeWord, regex: false })
    if (!result.ok) return result
    const { runSeq, windowStart, fileBytes, totalMatches } = result
    const snapshotId = result.snapshotId ?? cursor.snapshotId ?? null
    const items = result.items ?? result.page.items.slice(0, limit)
    const next = offset + items.length
    const nextQuery = next < (totalMatches ?? TRUNCATED_AT)
      ? new URLSearchParams({ snapshotId, offset: next, limit }).toString() : null
    const hint = totalMatches === null ? `命中超过 ${TRUNCATED_AT} 处，只能查前 ${TRUNCATED_AT} 处；请用更精确的搜索词。`
      : totalMatches === 0 ? '保留窗口内无匹配。' : undefined
    return { ok: true, runId, runSeq, snapshotId, windowStart, fileBytes, totalMatches, truncatedAt: TRUNCATED_AT,
      offset, limit, nextQuery, ...(hint && { hint }), items }
  }
  return { search, invalidateRun: engine.invalidateRun, noteRunSeq: engine.noteRunSeq }
}
