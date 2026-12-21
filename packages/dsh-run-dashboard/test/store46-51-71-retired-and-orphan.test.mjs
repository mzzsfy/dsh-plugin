// ACC-STORE-46: 配置 ID 三个集合（现存账本、现存记录、retiredIds）；退役集写入与去重顺序；
// 同一事务内先追加退役 ID 再生成新 configId；用退役 ID 或现存孤儿记录 ID 新建返回 config/invalid。
// ACC-STORE-71: run.clear 清理孤儿记录不进别的工作区的锁、下次读那个工作区时 retiredIds 里有它。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createConfigEditor } from '../src/lib/config-editor.mjs'

async function withWorkspace(t, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store46-'))
  const workspace = join(dir, 'ws')
  const vscode = join(workspace, '.vscode')
  await mkdir(vscode, { recursive: true })
  const editor = createConfigEditor({
    workspace,
    settings: () => ({ ok: true, settings: { targets: [], sdks: [] } }),
    orphanIds: () => [],
  })
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 3 }) })
  return fn({ workspace, vscode, editor })
}

const ledgerRead = (vscode) => readFile(join(vscode, 'dsh-tasks.json'), 'utf8').then((text) => JSON.parse(text))

test('ACC-STORE-46 退役集写入与去重顺序:删除追加且不重复', async (t) => {
  await withWorkspace(t, async ({ editor, vscode }) => {
    const first = await editor.saveConfiguration({ configuration: { label: 'A', command: 'echo', args: ['a'] }, mode: 'create' })
    assert.equal(first.ok, true, JSON.stringify(first))
    const idA = first.configId
    const del = await editor.deleteConfiguration({ configId: idA })
    assert.equal(del.ok, true, JSON.stringify(del))
    let ledger = await ledgerRead(vscode)
    assert.deepEqual(ledger.retiredIds, [idA], '删除后退役集含该 ID')
    // 再次删同 ID:config-not-found(已删), 退役集不变
    const again = await editor.deleteConfiguration({ configId: idA })
    assert.equal(again.ok, false)
    ledger = await ledgerRead(vscode)
    assert.deepEqual(ledger.retiredIds, [idA], '不重复追加')
  })
})

test('ACC-STORE-46 用退役 ID 或现存孤儿记录 ID 新建返回 config/invalid', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-store46b-'))
  const workspace = join(dir, 'ws')
  const vscode = join(workspace, '.vscode')
  await mkdir(vscode, { recursive: true })
  await writeFile(join(vscode, 'dsh-tasks.json'), JSON.stringify({
    version: 1,
    txn: { seq: 1, state: 'committed', tasksDigest: null, configsDigest: null },
    migration: { sourceFingerprint: null, completedAt: '2026-01-01T00:00:00.000Z', globalIds: [] },
    groups: [], retiredIds: ['ret-1'],
    configs: [],
  }, null, 2) + '\n', 'utf8')
  await writeFile(join(vscode, 'tasks.json'), JSON.stringify({ version: '2.0.0', tasks: [] }, null, 2) + '\n', 'utf8')
  const editor = createConfigEditor({
    workspace,
    settings: () => ({ ok: true, settings: { targets: [], sdks: [] } }),
    orphanIds: () => ['orphan-9'],
  })
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 3 }) })
  const retired = await editor.saveConfiguration({ configuration: { configId: 'ret-1', label: 'x', command: 'echo' }, mode: 'create' })
  assert.equal(retired.ok, false)
  assert.equal(retired.code, 'config/invalid', JSON.stringify(retired))
  assert.equal(retired.reason, 'retired-id')
  const orphan = await editor.saveConfiguration({ configuration: { configId: 'orphan-9', label: 'y', command: 'echo' }, mode: 'create' })
  assert.equal(orphan.ok, false)
  assert.equal(orphan.code, 'config/invalid', JSON.stringify(orphan))
  assert.equal(orphan.reason, 'orphan-record-exists')
})
