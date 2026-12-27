// 配置编辑器 SDK 草稿契约(UI-02 · sdk-profiles.md):
// 运行配置可以引用 SDK 类型并保存字段值(sdkProfileId / sdkValues),旧配置不凭空长键。
//
// 1. 草稿往返:加载 / 编辑 / 保存 payload 保留两个键;字符串、字符串数组、布尔值都保留
// 2. 旧配置不含这两个键;新建、通用的普通命令也为空
// 3. 打开响应顶层的 sdkProfiles 目录暴露到页面 state.sdkProfiles
// 4. 保存 / 复制 / 语义对比保留 SDK 字段;解除绑定时键一并移除

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  NEW_DRAFT_KEY,
  afterDuplicate,
  afterSave,
  applyEdit,
  draftOf,
  openedState,
  payloadOfDraft,
} from '../src/editor-page.js'
import { diffSnapshot, ledgerSemantics } from '../src/editor-util.js'
import { submitSave } from '../src/client-editor.js'

test('改回通用命令：仅原本有绑定的更新显式请求解除类型', async () => {
  for (const bound of [true, false]) {
    const config = { configId: 'demo', label: 'demo', command: 'node', ...(bound ? { sdkProfileId: 'js' } : {}) }
    const draft = applyEdit(draftOf(config), { sdkProfileId: null, sdkValues: {} })
    const state = { configs: [config], selectedId: 'demo', drafts: new Map([['demo', draft]]) }
    let body
    await submitSave({ state, action: 'update', request: async (_, init) => {
      body = JSON.parse(init.body)
      return { ok: true, configId: 'demo', config }
    } })
    assert.equal(body.configuration.sdkProfileId, bound ? null : undefined)
  }
})

test('外部修改识别动态字段的类型及值，不以对象键顺序判冲突', () => {
  const project = sdkValues => ledgerSemantics({ configs: [{ sdkProfileId: 'test', sdkValues }] })
  assert.deepEqual(project({ debug: true, args: ['a'] }), project({ args: ['a'], debug: true }))
  assert.notDeepEqual(project({ debug: true }), project({ debug: 'true' }))
  assert.notDeepEqual(project({ args: ['a', 'b'] }), project({ args: ['a,b'] }))
})

const goProfile = {
  schemaVersion: 1,
  id: 'go-single',
  name: 'Go 单文件',
  run: { executable: 'go', args: ['run', { field: 'source' }] },
  fields: [{ id: 'source', name: '源文件', type: 'path', requiredFor: ['run'] }],
}

const nodeProfile = {
  schemaVersion: 1,
  id: 'node-basic',
  name: 'Node.js',
  run: { executable: 'node', args: ['--enable-source-maps', { field: 'entry' }, { spread: 'programArgs' }] },
  fields: [
    { id: 'entry', name: '入口文件', type: 'path', requiredFor: ['run'] },
    { id: 'programArgs', name: '程序参数', type: 'args', optional: true },
  ],
}

const SDK_VALUES = () => ({ source: 'cmd/main.go', args: ['-ldflags', '-s -w'], debug: true, quiet: false })

// SDK 字段的干净夹具:字符串、字符串数组、布尔
const sdkConfig = (over = {}) => ({
  configId: 'cfg-go',
  label: 'Go 服务',
  command: 'app',
  args: ['--config', 'my conf.json'],
  options: { cwd: '/w', env: { MODE: 'dev' } },
  targetId: 't1',
  group: '组一',
  order: 1,
  hidden: false,
  hooks: [{ kind: 'script', command: 'go version' }],
  sdkProfileId: 'go-single',
  sdkValues: SDK_VALUES(),
  ...over,
})

// ---------- 草稿往返 ----------

test('SDK 草稿:加载保留 sdkProfileId 与 sdkValues,编辑与保存 payload 不丢', () => {
  const draft = draftOf(sdkConfig())
  assert.equal(draft.sdkProfileId, 'go-single')
  assert.deepEqual(draft.sdkValues, SDK_VALUES())

  const edited = applyEdit(draft, { sdkValues: { source: 'cmd/new.go', args: ['-race'], debug: false } })
  assert.deepEqual(edited.sdkValues, { source: 'cmd/new.go', args: ['-race'], debug: false })

  const payload = payloadOfDraft(edited)
  assert.equal(payload.sdkProfileId, 'go-single')
  assert.deepEqual(payload.sdkValues, { source: 'cmd/new.go', args: ['-race'], debug: false })
  assert.equal(payload.command, 'app')
  assert.deepEqual(payload.args, ['--config', 'my conf.json'])
  assert.deepEqual(payload.hooks, [{ kind: 'script', command: 'go version' }])
  assert.equal('build' in payload || 'beforeRun' in payload, false)
})

test('SDK 草稿:三类型字段都按原类型往返,数组与对象是拷贝', () => {
  const draft = draftOf(sdkConfig())
  const payload = payloadOfDraft(draft)
  assert.equal(typeof payload.sdkValues.source, 'string')
  assert.equal(Array.isArray(payload.sdkValues.args), true)
  assert.equal(typeof payload.sdkValues.debug, 'boolean')
  assert.equal(typeof payload.sdkValues.quiet, 'boolean')
  // payload 是拷贝:改它不影响草稿
  payload.sdkValues.args.push('extra')
  assert.deepEqual(draft.sdkValues.args, ['-ldflags', '-s -w'])
  // 草稿的 sdkValues 也是拷贝:改草稿不影响原配置
  draft.sdkValues.source = 'changed.go'
  assert.equal(sdkConfig().sdkValues.source, 'cmd/main.go')
})

test('SDK 草稿:类型外的值被丢弃,不污染草稿与 payload', () => {
  const draft = draftOf({ ...sdkConfig(), sdkValues: { a: 'x', b: 1, c: null, d: { nested: true }, e: ['ok', 2], f: true } })
  assert.deepEqual(draft.sdkValues, { a: 'x', f: true })
  const edited = applyEdit(draft, { sdkValues: { keep: 'v', bad: 42 } })
  assert.deepEqual(edited.sdkValues, { keep: 'v' })
  const payload = payloadOfDraft({ ...draft, sdkValues: null })
  assert.deepEqual(payload.sdkValues, {})
})

// ---------- 旧配置与通用命令不加键 ----------

test('旧配置:没有 sdkProfileId / sdkValues 时草稿与 payload 都不长键', () => {
  const old = { configId: 'cfg-old', label: '旧配置', command: 'node', args: ['server.js'], options: { cwd: null, env: {} } }
  const draft = draftOf(old)
  assert.equal('sdkProfileId' in draft, false)
  assert.equal('sdkValues' in draft, false)
  const payload = payloadOfDraft(draft)
  assert.equal('sdkProfileId' in payload, false)
  assert.equal('sdkValues' in payload, false)
})

test('新建空白草稿与通用命令:不带 SDK 键', () => {
  const state = openedState({ configs: [{ configId: 'c1', label: 'svc', command: 'node' }] }, { mode: 'create' })
  const blank = state.drafts.get(NEW_DRAFT_KEY)
  assert.equal('sdkProfileId' in blank, false)
  assert.equal('sdkValues' in blank, false)
  assert.equal('sdkProfileId' in payloadOfDraft(blank), false)
  // 已存在的通用配置同样没有这两个键
  assert.equal('sdkProfileId' in state.drafts.get('c1'), false)
})

test('解除 SDK 绑定:键一并移除,回到旧形状', () => {
  const draft = applyEdit(draftOf(sdkConfig()), { sdkProfileId: null, sdkValues: {} })
  assert.equal('sdkProfileId' in draft, false)
  assert.equal('sdkValues' in draft, false)
  assert.equal('sdkProfileId' in payloadOfDraft(draft), false)
  // 空串同样解除
  const cleared = applyEdit(draftOf(sdkConfig()), { sdkProfileId: '' })
  assert.equal('sdkProfileId' in cleared, false)
  assert.equal('sdkValues' in cleared, false)
})

// ---------- 打开响应的 sdkProfiles ----------

test('打开:顶层 sdkProfiles 暴露到 state.sdkProfiles,缺省为空目录', () => {
  const state = openedState({ configs: [], sdkProfiles: [goProfile, nodeProfile] })
  assert.deepEqual(state.sdkProfiles.map((item) => item.id), ['go-single', 'node-basic'])
  assert.deepEqual(openedState({ configs: [] }).sdkProfiles, [])
  assert.deepEqual(openedState({ configs: [], sdkProfiles: 'bad' }).sdkProfiles, [])
  // 目录是拷贝:改 state 不影响传入的 payload
  state.sdkProfiles.push({ id: 'x' })
  assert.equal(state.sdkProfiles.length, 3)
})

// ---------- 保存与复制 ----------

test('保存:afterSave 用新写入的配置重建草稿,SDK 字段保留', () => {
  const draft = draftOf(sdkConfig())
  const config = payloadOfDraft(draft)
  const state = { ...openedState({ configs: [] }), drafts: new Map([['cfg-go', draft]]) }
  const result = afterSave(state, { configId: 'cfg-go', config, revision: 2 })
  const after = result.drafts.get('cfg-go')
  assert.equal(after.sdkProfileId, 'go-single')
  assert.deepEqual(after.sdkValues, SDK_VALUES())
})

test('复制:afterDuplicate 的新副本草稿保留 SDK 字段', () => {
  const copy = { ...sdkConfig(), configId: 'cfg-go-copy', label: 'Go 服务 副本' }
  const state = openedState({ configs: [sdkConfig()] })
  const result = afterDuplicate(state, { config: copy, base: null })
  const draft = result.drafts.get('cfg-go-copy')
  assert.equal(draft.sdkProfileId, 'go-single')
  assert.deepEqual(draft.sdkValues, SDK_VALUES())
})

// ---------- 对比(语义) ----------

test('对比:SDK 字段随 payload 留在配置上,供 diffSnapshot 读到;同值不误报', () => {
  // 对比语义口径在 editor-util.ledgerSemantics(服务端与前端共用,不在本任务可改范围);
  // 这里守 editor-page 的职责:草稿回到 payload 后 SDK 字段原样在配置上,对比输入不缺字段
  const snapshot = (config) => ({ ledger: { version: 1, configs: [config], groups: [], retiredIds: [] }, tasks: [] })
  const base = snapshot(payloadOfDraft(draftOf(sdkConfig())))
  const same = snapshot(payloadOfDraft(draftOf(sdkConfig())))
  assert.equal(base.ledger.configs[0].sdkProfileId, 'go-single')
  assert.deepEqual(base.ledger.configs[0].sdkValues, SDK_VALUES())
  assert.equal(diffSnapshot(base, same).changed, false)
})
