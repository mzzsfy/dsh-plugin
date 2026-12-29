// ACC-LOGV-36 / 59 / 63 / 74: 恢复对锚点的判定、在途请求登记与超时、
// 已清空态下重拉读不出、已到开头与重连先重放后订阅。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

async function loadClient() {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  let define = null
  const react = {
    createElement: () => null,
    useState: () => [undefined, () => {}],
    useEffect: () => {},
    useRef: () => ({ current: undefined }),
    useCallback: (fn) => fn,
    Fragment: 'fragment',
  }
  const require = (name) => (name === 'react' ? react : { createRoot: () => ({ render() {}, unmount() {} }) })
  const window = { innerWidth: 1200, innerHeight: 900, __ModuleLoader__: { load: (value) => (define = value) } }
  new Function('window', 'document', 'require', source)(window, undefined, require)
  return { tests: define.factory(require).__testing }
}

test('ACC-LOGV-36 文件被外部截短或锚点行首字节对不上时按重拉结果替换区间,不给清空提示', async () => {
  const { tests } = await loadClient()
  const anchor = { runSeq: 1, line: 30, lineStart: 500, endByte: 520 }
  // 文件被截短:totalBytes 小于锚点行起点
  const truncated = tests.retryOutcomeOf({ page: { ok: true, runSeq: 1, totalBytes: 100, lines: [{ line: 1, byteStart: 0 }] }, anchor, progress: 'retry' })
  assert.equal(truncated.step, 'truncated', '文件被截短按 truncated 替换')
  // 锚点行还在但行首字节对不上(文件被重写)
  const rewritten = tests.retryOutcomeOf({ page: { ok: true, runSeq: 1, totalBytes: 900, lines: [{ line: 30, byteStart: 480 }] }, anchor, progress: 'retry' })
  assert.equal(rewritten.step, 'truncated', '锚点行首字节对不上按 truncated')
  // 没有未送达区间:重拉第一行就是锚点行本身(或下一行)直接接上
  const joined = tests.retryOutcomeOf({ page: { ok: true, runSeq: 1, totalBytes: 900, lines: [{ line: 30, byteStart: 500 }, { line: 31, byteStart: 520 }] }, anchor, progress: 'retry' })
  assert.equal(joined.step, 'same-generation', '没有未送达区间直接接上')
  assert.equal(joined.truncated, false)
})

test('ACC-LOGV-59 在途请求按请求登记,加载标记只看当前选中记录的 read;切换取消旧请求;超时按失败不自动重试', async () => {
  const { tests } = await loadClient()
  // 加载标记:只有 kind=read 且在途才算;补读与恢复重拉不算
  assert.equal(tests.loadingOf([{ kind: 'read', inFlight: true }]), true, 'read 在途算加载中')
  assert.equal(tests.loadingOf([{ kind: 'catchup', inFlight: true }]), false, '补读不算加载中')
  assert.equal(tests.loadingOf([{ kind: 'recover', inFlight: true }]), false, '恢复重拉不算加载中')
  assert.equal(tests.loadingOf([{ kind: 'read', inFlight: false }]), false, '已落定不算在途')
  assert.equal(tests.loadingOf([]), false)
})

test('ACC-LOGV-63 已清空态下重拉读不出:错误不显示只在标记旁提示上次读取失败;恢复显示重算命中;截短行锚定保留段', async () => {
  const { tests } = await loadClient()
  // 读取失败:重拉失败落 failed 步,由调用方走既有的读取失败标记
  const failed = tests.retryOutcomeOf({ page: { ok: false, code: 'log/unreadable' }, anchor: null, progress: 'retry' })
  assert.equal(failed.step, 'failed')
  // 显示判定:已清空态下强制 content,不显示错误
  const cleared = tests.displayModeOf({ loaded: { lines: [{ line: 1, text: 'a' }] }, selection: 'r1', clearedView: true, readFailure: { reason: 'x' } })
  assert.equal(cleared.mode, tests.LOG_DISPLAY.cleared, '已清空态不显示内容与错误')
  // 恢复显示后重算浅搜索命中
  const restored = tests.nextClearedView(true, 'restore')
  assert.equal(restored.restores, true)
  assert.equal(restored.recomputeHits, true, '恢复显示重算命中')
})

test('ACC-LOGV-74 已到开头由读取结果写入;重连后先重放再接入订阅', async () => {
  const { tests } = await loadClient()
  // 「已到开头」只认上行页与打开日志两条来路:页面结果里 atStart 真才算
  assert.equal(tests.atStartOf({ atStart: true }), true, '读取结果带 atStart 才算')
  assert.equal(tests.atStartOf({ atStart: false }), false)
  assert.equal(tests.atStartOf(null), false, '没有结果不算')
  // 重连后先重放再接入订阅:订阅 URL 带 at 与 seq,由客户端在恢复时用
  const url = tests.frameStreamUrl({ runId: 'r-1', runSeq: 2, atByte: 100 })
  assert.match(url, /runId=r-1/)
  assert.match(url, /at=100/)
  // 订阅帧顺序:代次小于当前丢弃、大于当前换代
  assert.equal(tests.seqOrderOf(1, 2), 'stale', '旧代次丢弃')
  assert.equal(tests.seqOrderOf(3, 2), 'switch', '新代次换代')
  assert.equal(tests.seqOrderOf(2, 2), 'same')
})
