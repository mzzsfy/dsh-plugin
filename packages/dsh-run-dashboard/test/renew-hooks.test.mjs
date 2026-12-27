import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Readable } from 'node:stream'
import { prepareImage, runPrepare } from '../src/lib/prepare.mjs'
import { draftOf, entryStateOf, payloadOfDraft } from '../src/editor-page.js'
import { ledgerSemantics } from '../src/editor-util.js'

test('R-EDIT: 草稿和回写只有有序步骤，参数数组独立，旧元数据不影响冲突指纹', () => {
  const source = { hooks: [{ kind: 'build', command: 'make', args: ['app'] }] }
  const stale = { ...source, build: { command: 'x' }, beforeRun: ['unused'] }
  const draft = draftOf(stale)
  const payload = payloadOfDraft(draft)
  for (const data of [draft, payload]) {
    assert.equal('build' in data || 'beforeRun' in data, false)
    assert.deepEqual(data.hooks, source.hooks)
  }
  draft.hooks[0].args.push('changed')
  assert.deepEqual(source.hooks[0].args, ['app'])
  assert.deepEqual(payload.hooks[0].args, ['app'])
  assert.deepEqual(ledgerSemantics({ configs: [source] }), ledgerSemantics({ configs: [stale] }))
  assert.equal(entryStateOf('migration-failed').hover, null)
})

for (const stage of ['inspect', 'pull']) test(`R-STOP: 镜像 ${stage} 退出未确认时，准备回执保留追踪标记`, async () => {
  const target = { type: 'docker-local', image: 'test' }
  const result = await runPrepare({
    steps: [{ kind: 'script', command: 'x', target }],
    makeInvocation: () => prepareImage({
      target, container: { env: {} }, heading() {},
      spawnProcess: ({ argv }) => argv.includes(stage) ? { terminate() {} } : {
        done: Promise.resolve({ exitCode: 1 }), stderr: Readable.from(['No such image: test']),
      },
    }),
  })
  assert.equal(result.ok, false)
  assert.match(result.detail, stage === 'inspect' ? /检查镜像失败/ : /拉取镜像失败/)
  assert.equal(result.treeAlive, true, result.detail)
})

test('R-RUN: 缺失步骤列表不能从配置隐式构造', async () => {
  await assert.rejects(runPrepare({ config: { beforeRun: ['x'] } }), /steps/)
})

test('R-STOP: 只有 Node exit 事件没有 done 的句柄不能宣告准备成功', async () => {
  const events = []
  let terminated = false
  const result = await runPrepare({
    steps: [{ kind: 'script', command: 'x', timeoutMs: 100 }],
    makeInvocation: () => ({ argv: ['x'] }),
    spawnProcess: () => ({ on(name, fn) { events.push(name); if (name === 'exit') fn(0) } }),
    killTree: () => { terminated = true },
  })
  assert.equal(result.ok, false)
  assert.equal(result.treeAlive, true)
  assert.equal(terminated, true)
  assert.deepEqual(events, [])
})
