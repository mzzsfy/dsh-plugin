// 写盘前的 taskLabel 归属校验(r24 L193)。
//
// 要防的具体事故:用户把两条配置的 taskLabel 手改成互指之后,保存 A 会把 A 的命令写进 B 的任务。
// 判据有序:按名字找到且 digest 相符才放行;名字找不到才按 digest 找唯一未被指名的任务(用户改名)。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createWorkspaceStore } from '../src/lib/workspace.mjs'
import { createSettingsStore } from '../src/lib/settings.mjs'

const safeRm = async (dir) => {
  await rm(dir, { recursive: true, force: true }).catch(() => {})
}

const withWorkspace = async (fn, { tasks, supplement }) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-label-check-'))
  const workspace = join(dir, 'ws')
  const dataDir = join(dir, 'data')
  const vscodeDir = join(workspace, '.vscode')
  await mkdir(vscodeDir, { recursive: true })
  if (tasks !== undefined) await writeFile(join(vscodeDir, 'tasks.json'), tasks, 'utf8')
  if (supplement !== undefined) await writeFile(join(vscodeDir, 'dsh-tasks.json'), supplement, 'utf8')
  const store = createWorkspaceStore({ dataDir, settingsStore: createSettingsStore({ dataDir }) })
  try {
    return await fn({ store, workspace, vscodeDir })
  } finally {
    await safeRm(dir)
  }
}

const tasksText = (list) => `${JSON.stringify({ version: '2.0.0', tasks: list }, null, 2)}\n`

const ledgerText = (configs, over = {}) =>
  `${JSON.stringify(
    {
      version: 1,
      retiredIds: [],
      configs,
      groups: [],
      migration: { completedAt: '2026-01-01T00:00:00.000Z', globalIds: [], sourceFingerprint: null },
      txn: { seq: 3, state: 'committed', tasksDigest: null, configsDigest: null },
      ...over,
    },
    null,
    2,
  )}\n`

const configOf = (configId, label, taskLabel, command) => ({
  configId,
  label,
  task: { taskLabel, command, args: [] },
  order: 0,
})

const taskOf = (label, command) => ({ label, type: 'process', command, args: [] })

test('归属校验:保存改了 taskLabel 时只认名字与内容,任务名与内容相符就放行', async () => {
  // r24 L163 第 4 行:保存前校验按改后的归属判定;旧归属的错指认由删除路径自己查
  const configs = [configOf('a', 'A', 'B', 'node'), configOf('b', 'B', 'B', 'node')]
  await withWorkspace(
    async ({ store, workspace }) => {
      const committed = await store.write(workspace, async (loaded) => ({
        tasksText: tasksText([taskOf('A', 'python'), taskOf('B', 'node')]),
        ledger: {
          ...loaded.ledger,
          configs: loaded.ledger.configs.map((config) =>
            config.configId === 'a' ? { ...config, task: { ...config.task, taskLabel: 'A', command: 'python' } } : config,
          ),
        },
      }))
      assert.equal(committed.ok, false, '任务内容与改后归属对不上仍要拒')
      assert.equal(committed.reason, 'taskLabel-mismatch')
    },
    { tasks: tasksText([taskOf('A', 'node'), taskOf('B', 'node')]), supplement: ledgerText(configs) },
  )
})

test('归属校验:改 taskLabel 后申报改名豁免且名字与内容都对上时放行', async () => {
  const configs = [configOf('a', 'A', '旧名', 'node'), configOf('b', 'B', 'B', 'node')]
  await withWorkspace(
    async ({ store, workspace }) => {
      const committed = await store.write(workspace, async (loaded) => ({
        ledger: {
          ...loaded.ledger,
          configs: loaded.ledger.configs.map((config) =>
            config.configId === 'a' ? { ...config, task: { ...config.task, taskLabel: 'A' } } : config,
          ),
        },
        exempt: { a: { kind: 'renamed', label: 'A' } },
      }))
      assert.equal(committed.ok, true, JSON.stringify(committed))
    },
    { tasks: tasksText([taskOf('A', 'node'), taskOf('B', 'node')]), supplement: ledgerText(configs) },
  )
})

test('归属校验:改 taskLabel 不申报改名豁免会被旧归属拦', async () => {
  const configs = [configOf('a', 'A', '旧名', 'node'), configOf('b', 'B', 'B', 'node')]
  await withWorkspace(
    async ({ store, workspace }) => {
      const committed = await store.write(workspace, async (loaded) => ({
        ledger: {
          ...loaded.ledger,
          configs: loaded.ledger.configs.map((config) =>
            config.configId === 'a' ? { ...config, task: { ...config.task, taskLabel: 'A' } } : config,
          ),
        },
      }))
      assert.equal(committed.ok, false, JSON.stringify(committed))
      assert.equal(committed.reason, 'taskLabel-mismatch')
    },
    { tasks: tasksText([taskOf('A', 'node'), taskOf('B', 'node')]), supplement: ledgerText(configs) },
  )
})

test('归属校验:删掉那条错指认的配置仍要查旧归属', async () => {
  const configs = [configOf('a', 'A', 'B', 'node'), configOf('b', 'B', 'B', 'node')]
  await withWorkspace(
    async ({ store, workspace }) => {
      const committed = await store.write(workspace, async (loaded) => ({
        ledger: { ...loaded.ledger, configs: loaded.ledger.configs.filter((config) => config.configId !== 'a') },
      }))
      assert.equal(committed.ok, false, '删除路径仍要查旧归属')
      assert.equal(committed.reason, 'taskLabel-mismatch')
    },
    { tasks: tasksText([taskOf('B', 'node')]), supplement: ledgerText(configs) },
  )
})

test('归属校验:taskLabel 指到别人的任务上时拒绝写盘', async () => {
  // 两条配置互指:B 的 taskLabel 指向 A 的任务
  const configs = [configOf('a', 'A', 'A 任务', 'node'), configOf('b', 'B', 'A 任务', 'node')]
  await withWorkspace(
    async ({ store, workspace }) => {
      const attempted = await store.write(workspace, async (loaded) => {
        const next = loaded.ledger.configs.map((config) =>
          config.configId === 'b' ? { ...config, task: { ...config.task, command: '别的命令' } } : config,
        )
        return { ledger: { ...loaded.ledger, configs: next } }
      })
      assert.equal(attempted.ok, false, '互指时不能放行')
      assert.equal(attempted.reason, 'taskLabel-mismatch')
    },
    {
      tasks: tasksText([taskOf('A 任务', 'node')]),
      supplement: ledgerText(configs),
    },
  )
})

test('归属校验:按名字找到且 digest 相符时放行', async () => {
  const configs = [configOf('a', 'A', 'A 任务', 'node')]
  await withWorkspace(
    async ({ store, workspace, vscodeDir }) => {
      const committed = await store.write(workspace, async (loaded) => ({
        ledger: { ...loaded.ledger, configs: loaded.ledger.configs.map((config) => ({ ...config, hidden: true })) },
      }))
      assert.equal(committed.ok, true, JSON.stringify(committed))
      const disk = JSON.parse(await readFile(join(vscodeDir, 'dsh-tasks.json'), 'utf8'))
      assert.equal(disk.configs[0].hidden, true)
    },
    { tasks: tasksText([taskOf('A 任务', 'node')]), supplement: ledgerText(configs) },
  )
})

test('归属校验:任务被改名时按 digest 认下,并把 taskLabel 改成新名字', async () => {
  // 账本记的 taskLabel 是「旧名字」,任务文件里那条任务已被用户改名成「新名字」,内容一样
  const configs = [configOf('a', 'A', '旧名字', 'node')]
  await withWorkspace(
    async ({ store, workspace, vscodeDir }) => {
      const committed = await store.write(workspace, async (loaded) => ({
        ledger: { ...loaded.ledger, configs: loaded.ledger.configs.map((config) => ({ ...config, hidden: true })) },
      }))
      assert.equal(committed.ok, true, JSON.stringify(committed))
      const disk = JSON.parse(await readFile(join(vscodeDir, 'dsh-tasks.json'), 'utf8'))
      assert.equal(disk.configs[0].task.taskLabel, '新名字', '候选文件里 taskLabel 跟着改名')
    },
    { tasks: tasksText([taskOf('新名字', 'node')]), supplement: ledgerText(configs) },
  )
})

test('归属校验:名字对不上且没有同内容未归属任务时按第 4 行重建,不判损坏', async () => {
  // r24 L165:任务缺失直接按副本重建;r24 L163 第 2 行在本例不成立(没有 digest 相等的未归属任务)
  const configs = [configOf('a', 'A', '旧名字', 'node')]
  await withWorkspace(
    async ({ store, workspace }) => {
      const committed = await store.write(workspace, async (loaded) => ({ ledger: { ...loaded.ledger } }))
      assert.equal(committed.ok, true, JSON.stringify(committed))
    },
    { tasks: tasksText([taskOf('另一个任务', 'python')]), supplement: ledgerText(configs) },
  )
})

test('归属校验:两条配置互指且命令相同时,改其中一条不得写进另一条的任务(实测事故格)', async () => {
  // 真实事故:A、B 命令都是 node(复制后没改命令,digest 相同),账本里 A.taskLabel=B、B.taskLabel=A。
  // 只按「名字 + digest」判会放行,结果把 B 的命令写进 A 的任务
  const configs = [configOf('a', 'A', 'B', 'node'), configOf('b', 'B', 'A', 'node')]
  await withWorkspace(
    async ({ store, workspace, vscodeDir }) => {
      const tasksBefore = await readFile(join(vscodeDir, 'tasks.json'), 'utf8')
      const supplementBefore = await readFile(join(vscodeDir, 'dsh-tasks.json'), 'utf8')
      // 保存 B:把 B 的命令改成 python,任务文件里对应那条也改
      const attempted = await store.write(workspace, async (loaded) => ({
        tasksText: tasksText([taskOf('A', 'node'), taskOf('B', 'python')]),
        ledger: {
          ...loaded.ledger,
          configs: loaded.ledger.configs.map((config) =>
            config.configId === 'b' ? { ...config, task: { ...config.task, command: 'python' } } : config,
          ),
        },
      }))
      assert.equal(attempted.ok, false, '互指时不能放行')
      assert.equal(attempted.reason, 'taskLabel-mismatch')
      assert.equal(await readFile(join(vscodeDir, 'tasks.json'), 'utf8'), tasksBefore, '任务文件一个字节不动')
      assert.equal(await readFile(join(vscodeDir, 'dsh-tasks.json'), 'utf8'), supplementBefore, '账本一个字节不动')
    },
    { tasks: tasksText([taskOf('A', 'node'), taskOf('B', 'node')]), supplement: ledgerText(configs) },
  )
})

test('归属校验:复制后两条配置内容相同但各自归属正确时,改其中一条照常写', async () => {
  // 与上一格只差在 taskLabel 没有互指:这是合法复制,必须能改
  const configs = [configOf('a', 'A', 'A', 'node'), configOf('b', 'B', 'B', 'node')]
  await withWorkspace(
    async ({ store, workspace, vscodeDir }) => {
      const committed = await store.write(workspace, async (loaded) => ({
        tasksText: tasksText([taskOf('A', 'node'), taskOf('B', 'python')]),
        ledger: {
          ...loaded.ledger,
          configs: loaded.ledger.configs.map((config) =>
            config.configId === 'b' ? { ...config, task: { ...config.task, command: 'python' } } : config,
          ),
        },
      }))
      assert.equal(committed.ok, true, JSON.stringify(committed))
      const disk = JSON.parse(await readFile(join(vscodeDir, 'tasks.json'), 'utf8'))
      assert.equal(disk.tasks.find((task) => task.label === 'B').command, 'python')
      assert.equal(disk.tasks.find((task) => task.label === 'A').command, 'node', 'A 的任务没被动过')
    },
    { tasks: tasksText([taskOf('A', 'node'), taskOf('B', 'node')]), supplement: ledgerText(configs) },
  )
})

test('归属校验:新增配置在候选里与已有任务同名时拒绝(两条配置抢一条任务)', async () => {
  const configs = [configOf('a', 'A', 'A 任务', 'node')]
  await withWorkspace(
    async ({ store, workspace }) => {
      const attempted = await store.write(workspace, async (loaded) => ({
        tasksText: tasksText([taskOf('A 任务', 'node')]),
        ledger: { ...loaded.ledger, configs: [...loaded.ledger.configs, configOf('b', 'B', 'A 任务', 'node')] },
      }))
      assert.equal(attempted.ok, false, '新增配置不能抢已有的同名任务')
      assert.equal(attempted.reason, 'taskLabel-mismatch')
    },
    { tasks: tasksText([taskOf('A 任务', 'node')]), supplement: ledgerText(configs) },
  )
})

test('归属校验:新增配置连同它的任务一起写进去是合法的', async () => {
  const configs = [configOf('a', 'A', 'A 任务', 'node')]
  await withWorkspace(
    async ({ store, workspace, vscodeDir }) => {
      const committed = await store.write(workspace, async (loaded) => ({
        tasksText: tasksText([taskOf('A 任务', 'node'), taskOf('B 任务', 'node')]),
        ledger: { ...loaded.ledger, configs: [...loaded.ledger.configs, configOf('b', 'B', 'B 任务', 'node')] },
      }))
      assert.equal(committed.ok, true, JSON.stringify(committed))
      const tasks = JSON.parse(await readFile(join(vscodeDir, 'tasks.json'), 'utf8'))
      assert.equal(tasks.tasks.length, 2)
    },
    { tasks: tasksText([taskOf('A 任务', 'node')]), supplement: ledgerText(configs) },
  )
})

test('归属校验:被删掉的配置也要查旧归属,不能靠「它不在候选里」抹掉错指认', async () => {
  // A 的 taskLabel 指向 B 的名字:删 A 时它不在候选里,但它的错指认仍是 B 的干扰源
  const configs = [configOf('a', 'A', 'B', 'node'), configOf('b', 'B', 'B', 'node')]
  await withWorkspace(
    async ({ store, workspace, vscodeDir }) => {
      const supplementBefore = await readFile(join(vscodeDir, 'dsh-tasks.json'), 'utf8')
      const attempted = await store.write(workspace, async (loaded) => ({
        ledger: { ...loaded.ledger, configs: loaded.ledger.configs.filter((config) => config.configId !== 'a') },
      }))
      assert.equal(attempted.ok, false, '删除时同样要查旧归属')
      assert.equal(attempted.reason, 'taskLabel-mismatch')
      assert.equal(await readFile(join(vscodeDir, 'dsh-tasks.json'), 'utf8'), supplementBefore, '账本一个字节不动')
    },
    { tasks: tasksText([taskOf('B', 'node')]), supplement: ledgerText(configs) },
  )
})

test('归属校验:删掉唯一一条配置、账本变空是合法的', async () => {
  const configs = [configOf('a', 'A', 'A', 'node')]
  await withWorkspace(
    async ({ store, workspace, vscodeDir }) => {
      const committed = await store.write(workspace, async (loaded) => ({
        tasksText: tasksText([taskOf('用户自己的', 'echo')]),
        ledger: { ...loaded.ledger, configs: [], retiredIds: ['a'] },
      }))
      assert.equal(committed.ok, true, JSON.stringify(committed))
      const disk = JSON.parse(await readFile(join(vscodeDir, 'dsh-tasks.json'), 'utf8'))
      assert.deepEqual(disk.configs, [])
      assert.deepEqual(disk.retiredIds, ['a'])
    },
    { tasks: tasksText([taskOf('A', 'node'), taskOf('用户自己的', 'echo')]), supplement: ledgerText(configs) },
  )
})
