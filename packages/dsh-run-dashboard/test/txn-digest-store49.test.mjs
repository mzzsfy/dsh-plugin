import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createConfigEditor } from '../src/lib/config-editor.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'
import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { configsFingerprintOf, taskFileFingerprintOf } from '../src/lib/config-task.mjs'
import { parseTasksText } from '../src/lib/jsonc.mjs'

// ACC-STORE-49(r24 L140/L194/L199,矩阵行 .work/run-dashboard-acceptance/.matrix-rows.md L282):
// 临时目录两文件夹具,只读写用例自建的工作区,不触碰任何真实宿主数据。
//
// 覆盖与边界(不夸大):
//   · txn 精确四键 { seq, state, tasksDigest, configsDigest },state 只取 committed —— 断言磁盘字节
//   · 两个指纹取本次提交写入之后的内容 —— 投影重写 / 账本事务 / 投影跳写 / 编辑器复制四条路径
//   · 「刷新基准取写进 txn 的值而不从磁盘重算」在存储层的可观察证据:
//     投影事务两步写入的缝隙里磁盘被外部改动时,写进 txn 的指纹仍是本次提交的候选内容
//     (afterTasksReplace 注入,workspace.mjs 自带的测试缝隙)。面板 client 侧对响应的
//     revision/base 消费属 UI 范围,不在本文件断言。
//   · 本文件锁定既有行为:每次断言对应的变异是「digest 改从磁盘重读」「digest 取提交前快照」
//     「seq 不递增」「txn 键增减」「state 写成其他值」,任一变异都会让对应用例变红。
//   · 期望指纹的输入一律取测试自建的候选对象或提交后的盘面解析结果,不由被测代码回填。

const TXN_KEYS = ['seq', 'state', 'tasksDigest', 'configsDigest']
const SEQ_SEED = 4

const configA = {
  configId: 'svc-a',
  label: '服务甲',
  task: { taskLabel: '服务甲', command: 'node', args: ['a.js'], options: { env: { PORT: '1' } } },
  order: 1000,
}
const taskA = { label: '服务甲', type: 'process', command: 'node', args: ['a.js'], options: { env: { PORT: '1' } } }
const tasksTextOf = (list, indent = 2) => `${JSON.stringify({ version: '2.0.0', tasks: list }, null, indent)}\n`
const seedTasksText = tasksTextOf([taskA])

const arm = async (fn, { afterTasksReplace = null } = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-txn-digest-49-'))
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const vs = join(workspace, '.vscode')
  const tpath = join(vs, 'tasks.json')
  const lpath = join(vs, 'dsh-tasks.json')
  await mkdir(vs, { recursive: true })
  await writeFile(tpath, seedTasksText, 'utf8')
  await writeFile(
    lpath,
    `${JSON.stringify(
      {
        version: 1,
        txn: {
          seq: SEQ_SEED,
          state: 'committed',
          tasksDigest: taskFileFingerprintOf([taskA]),
          configsDigest: configsFingerprintOf({ configs: [configA], groups: [] }),
        },
        migration: { sourceFingerprint: null, completedAt: '2026-01-01T00:00:00.000Z', globalIds: [] },
        groups: [],
        retiredIds: [],
        configs: [configA],
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  const store = createWorkspaceStore({
    dataDir,
    settingsStore: createSettingsStore({ dataDir }),
    ...(afterTasksReplace === null ? {} : { afterTasksReplace: () => afterTasksReplace({ tpath }) }),
  })
  const editor = createConfigEditor({
    workspace,
    settings: () => ({ ok: true, settings: { targets: [], sdks: [] } }),
    orphanIds: () => [],
    store,
  })
  try {
    return await fn({ workspace, tpath, lpath, store, editor })
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

const diskTxnOf = async (lpath) => JSON.parse(await readFile(lpath, 'utf8')).txn

test('ACC-STORE-49: 投影事务重写任务文件,txn 精确四键且两个指纹取提交后的内容', async () => {
  await arm(async ({ workspace, tpath, lpath, store }) => {
    // Given:种子盘面 seq=4,任务服务甲 args a.js
    // When:一次 store.write 同时改账本(args b.js)并重写任务文件
    const configB = { ...configA, task: { ...configA.task, args: ['b.js'] } }
    const taskB = { ...taskA, args: ['b.js'] }
    const candidate = tasksTextOf([taskB])
    const written = await store.write(workspace, (loaded) => ({
      ok: true,
      ledger: { ...loaded.ledger, configs: [configB] },
      tasksText: candidate,
    }))
    // Then:提交成功,响应 revision 与盘上 txn.seq 一致且递增
    assert.equal(written.ok, true, JSON.stringify(written))
    const txn = await diskTxnOf(lpath)
    assert.equal(written.revision, txn.seq)
    assert.equal(txn.seq, SEQ_SEED + 1)
    // Then:四个键精确,state 只取 committed
    assert.deepEqual(Object.keys(txn), TXN_KEYS)
    assert.equal(txn.state, 'committed')
    // Then:任务文件就是本次写入的候选字节;tasksDigest 取提交后内容而非提交前
    assert.equal(await readFile(tpath, 'utf8'), candidate)
    assert.equal(txn.tasksDigest, taskFileFingerprintOf([taskB]))
    assert.equal(txn.tasksDigest, taskFileFingerprintOf(parseTasksText(candidate).value.tasks))
    assert.notEqual(txn.tasksDigest, taskFileFingerprintOf([taskA]))
    // Then:configsDigest 取提交后的账本而非种子账本
    assert.equal(txn.configsDigest, configsFingerprintOf({ configs: [configB], groups: [] }))
    assert.notEqual(txn.configsDigest, configsFingerprintOf({ configs: [configA], groups: [] }))
  })
})

test('ACC-STORE-49: 两步写入的缝隙被外部改动,digest 仍取本次提交内容而不从磁盘重算', async () => {
  // Given:afterTasksReplace 注入在「任务文件已替换、补充文件未写」的缝隙里改写盘面
  const taskHacked = { ...taskA, args: ['hacked.js'] }
  const hacked = tasksTextOf([taskHacked])
  await arm(
    async ({ workspace, tpath, lpath, store }) => {
      const configB = { ...configA, task: { ...configA.task, args: ['b.js'] } }
      const taskB = { ...taskA, args: ['b.js'] }
      const candidate = tasksTextOf([taskB])
      // When:投影事务提交
      const written = await store.write(workspace, (loaded) => ({
        ok: true,
        ledger: { ...loaded.ledger, configs: [configB] },
        tasksText: candidate,
      }))
      assert.equal(written.ok, true, JSON.stringify(written))
      // Then:缝隙里的外部改动确实落在盘上(前置核实)
      assert.equal(await readFile(tpath, 'utf8'), hacked)
      const txn = await diskTxnOf(lpath)
      // Then:写进 txn 的指纹是本次提交的候选;从磁盘重算会得到被改内容的指纹,两者不同
      assert.deepEqual(Object.keys(txn), TXN_KEYS)
      assert.equal(txn.state, 'committed')
      assert.equal(txn.tasksDigest, taskFileFingerprintOf([taskB]))
      assert.notEqual(txn.tasksDigest, taskFileFingerprintOf(parseTasksText(hacked).value.tasks))
    },
    {
      afterTasksReplace: async ({ tpath }) => {
        await writeFile(tpath, hacked, 'utf8')
      },
    },
  )
})

test('ACC-STORE-49: 账本事务不动任务文件,tasksDigest 取未动的盘面,configsDigest 取提交后账本', async () => {
  await arm(async ({ workspace, tpath, lpath, store }) => {
    // Given:种子盘面 seq=4
    // When:只改 hidden,不传 tasksText
    const hiddenConfig = { ...configA, hidden: true }
    const written = await store.write(workspace, (loaded) => ({
      ok: true,
      ledger: { ...loaded.ledger, configs: [hiddenConfig] },
    }))
    assert.equal(written.ok, true, JSON.stringify(written))
    const txn = await diskTxnOf(lpath)
    // Then:任务文件字节原样(未写);tasksDigest 等于提交后仍在盘上的那份任务内容
    assert.equal(await readFile(tpath, 'utf8'), seedTasksText)
    assert.deepEqual(Object.keys(txn), TXN_KEYS)
    assert.equal(txn.state, 'committed')
    assert.equal(txn.seq, SEQ_SEED + 1)
    assert.equal(txn.tasksDigest, taskFileFingerprintOf([taskA]))
    // Then:configsDigest 反映这次提交后的账本,不再等于种子账本的指纹
    assert.equal(txn.configsDigest, configsFingerprintOf({ configs: [hiddenConfig], groups: [] }))
    assert.notEqual(txn.configsDigest, configsFingerprintOf({ configs: [configA], groups: [] }))
  })
})

test('ACC-STORE-49: 候选与磁盘语义相等且已规范化时跳写任务文件,任务字节不动而 digest 仍为提交后内容', async () => {
  await arm(async ({ workspace, tpath, lpath, store }) => {
    // Given:候选只差缩进(语义相等、version 与 type 均已规范化),账本改 order
    const movedConfig = { ...configA, order: 2000 }
    const reformatted = tasksTextOf([taskA], 4)
    assert.notEqual(reformatted, seedTasksText, '前置:候选字节与磁盘不同,跳写判据才真的被走到')
    // When:投影事务提交
    const written = await store.write(workspace, (loaded) => ({
      ok: true,
      ledger: { ...loaded.ledger, configs: [movedConfig] },
      tasksText: reformatted,
    }))
    assert.equal(written.ok, true, JSON.stringify(written))
    const txn = await diskTxnOf(lpath)
    // Then:任务文件保持种子字节(跳写);tasksDigest 取提交后实际内容(盘上语义,与候选相同)
    assert.equal(await readFile(tpath, 'utf8'), seedTasksText)
    assert.deepEqual(Object.keys(txn), TXN_KEYS)
    assert.equal(txn.seq, SEQ_SEED + 1)
    assert.equal(txn.tasksDigest, taskFileFingerprintOf([taskA]))
    assert.equal(txn.tasksDigest, taskFileFingerprintOf(parseTasksText(reformatted).value.tasks))
    assert.equal(txn.configsDigest, configsFingerprintOf({ configs: [movedConfig], groups: [] }))
  })
})

test('ACC-STORE-49: 编辑器复制走同一事务契约,盘上 txn 同样四键且取提交后内容', async () => {
  await arm(async ({ workspace, tpath, lpath, editor }) => {
    // Given:种子盘面 seq=4
    // When:复制配置(投影事务:任务文件追加副本任务,账本落盘)
    const copied = await editor.duplicateConfiguration({ workspace, configId: configA.configId })
    assert.equal(copied.ok, true, JSON.stringify(copied))
    const raw = JSON.parse(await readFile(lpath, 'utf8'))
    const txn = raw.txn
    // Then:四键、state、seq,响应 revision 与盘上一致
    assert.deepEqual(Object.keys(txn), TXN_KEYS)
    assert.equal(txn.state, 'committed')
    assert.equal(txn.seq, SEQ_SEED + 1)
    assert.equal(copied.revision, txn.seq)
    // Then:任务指纹等于提交后盘面任务(种子任务 + 副本任务),不再是种子单任务的指纹
    const diskTasks = parseTasksText(await readFile(tpath, 'utf8')).value.tasks
    assert.equal(diskTasks.length, 2)
    assert.equal(txn.tasksDigest, taskFileFingerprintOf(diskTasks))
    assert.notEqual(txn.tasksDigest, taskFileFingerprintOf([taskA]))
    // Then:configsDigest 与提交后盘上账本 configs/groups 的指纹一致
    assert.equal(txn.configsDigest, configsFingerprintOf({ configs: raw.configs, groups: raw.groups }))
  })
})
