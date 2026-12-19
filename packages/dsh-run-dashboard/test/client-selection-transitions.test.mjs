import { test } from 'node:test'
import assert from './helpers/dom-assert.mjs'
import { nextSelection } from '../src/client-list/state.js'

const run = (runId, configId, overrides = {}) => ({
  runId, configId, workspace: '/work/a', state: 'failed-exit', runSeq: 1, ...overrides,
})

test('选择消失表：选中记录仍在时保留原记录', () => {
  const runs = [run('r1', 'c1'), run('r2', 'c2')]
  assert.deepEqual(nextSelection({ workspacePath: '/work/a', runId: 'r1', configId: 'c1', runs, configIds: new Set(['c1', 'c2']) }),
    { workspacePath: '/work/a', runId: 'r1', configId: 'c1' })
})

test('选择消失表：删除选中配置后保留其未清理的终态记录，不选无关记录', () => {
  const deleted = { workspacePath: '/work/a', runId: null, configId: 'c1', configIds: new Set(['c2']) }
  const other = run('r1', 'c2')
  assert.equal(nextSelection({ ...deleted, runs: [other] }), null)
  assert.deepEqual(nextSelection({ ...deleted, runs: [other, run('r2', 'c1')] }),
    { workspacePath: '/work/a', runId: 'r2', configId: 'c1' })
})

test('选择消失表：清理选中记录后回到仍在的配置，孤儿清理后取消选择', () => {
  const cleaned = { workspacePath: '/work/a', runId: 'r2', configId: 'c1', runs: [] }
  assert.deepEqual(nextSelection({ ...cleaned, configIds: new Set(['c1']) }),
    { workspacePath: '/work/a', runId: null, configId: 'c1' })
  assert.equal(nextSelection({ ...cleaned, configIds: new Set() }), null)
})
