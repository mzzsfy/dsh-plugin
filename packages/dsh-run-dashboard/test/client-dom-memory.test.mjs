import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { setImmediate as tick } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import domAssert from './helpers/dom-assert.mjs'
import { installDom } from './helpers/real-dom.mjs'
import { loadPlugin, sessionsState, workspacesState, WS_A, SESSION_A } from './helpers/panel-harness.mjs'

test('节点身份不符只报告简短诊断，不遍历也不携带组件树', (t) => {
  const dom = installDom()
  t.after(() => dom.restore())
  const input = dom.document.createElement('input')
  const other = input.cloneNode()
  let visits = 0
  Object.defineProperty(input, '__reactFiber$test', {
    enumerable: true,
    get() { visits += 1; return { node: input } },
  })
  domAssert.equal(input, input)
  domAssert.notEqual(input, other)
  for (const check of [
    () => domAssert.equal(input, other, '焦点不符'),
    () => domAssert.equal(input, null),
    () => domAssert.strictEqual(null, input),
    () => domAssert.notEqual(input, input),
  ]) {
    assert.throws(check, (error) => {
      assert.equal(error.code, 'ERR_ASSERTION')
      assert.match(error.message, /input/i)
      assert.ok(error.message.length < 1024)
      assert.ok(!error.actual?.nodeType && !error.expected?.nodeType)
      return true
    })
  }
  assert.equal(visits, 0)
})

test('非节点保留严格断言、原始差异和 NaN 语义', () => {
  domAssert.equal(NaN, NaN)
  assert.throws(() => domAssert.equal(0, -0), { code: 'ERR_ASSERTION' })
  assert.throws(() => domAssert.equal(1, '1'), { actual: 1, expected: '1' })
})

test('面板夹具的用例边界', async (t) => {
  const previous = globalThis.document
  const act = globalThis.IS_REACT_ACT_ENVIRONMENT
  await t.test('断言提前中断时没有执行显式卸载', async () => {
    const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A), routes: () => ({ ok: true, runs: [] }) })
    assert.ok(plugin.document === globalThis.document)
    assert.throws(() => domAssert.equal(plugin.document.body, null), { code: 'ERR_ASSERTION' })
  })
  assert.ok(globalThis.document === previous, '用例结束时已归还 document')
  assert.equal(globalThis.IS_REACT_ACT_ENVIRONMENT, act)
})

test('面板夹具：父用例尚在时，已卸载的子用例不逐次保留文档', async t => {
  if (!globalThis.gc) {
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    try {
      execFileSync(process.execPath, [
        '--expose-gc', '--max-old-space-size=96', `--test-name-pattern=${t.name}`, fileURLToPath(import.meta.url),
      ], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], timeout: 45 * 1000 })
    } catch (error) {
      // 子进程的计数不能被聚合器误当成整包结果。
      if (error.stdout) t.diagnostic(String(error.stdout).replace(/^/gm, '  '))
      throw error
    }
    return
  }
  const documents = []
  for (const explicit of [false, true, false, true, false, true]) {
    await t.test(explicit ? '额外登记手动卸载' : '夹具自动卸载', async sub => {
      const plugin = await loadPlugin({ sessions: sessionsState(SESSION_A), workspaces: workspacesState(WS_A), routes: () => ({ ok: true, runs: [] }) })
      if (explicit) sub.after(() => plugin.dispose())
      documents.push(new WeakRef(plugin.document))
      assert.ok(plugin.document.querySelector('.rd-ball'))
    })
  }
  // WeakRef 在本轮任务内保活；跨轮再收集，容许 React 持有首个和最近一个文档。
  await tick()
  globalThis.gc()
  await tick()
  globalThis.gc()
  const alive = documents.filter(ref => ref.deref()).length
  assert.ok(alive <= 2, `卸载后仍保留 ${alive}/${documents.length} 个文档`)
})
