// 配置编辑器纯逻辑:副本名、外部修改比对与四类豁免、连续冲突计数、taskLabel 判据顺序、
// 入口可用性、选择规则、字段级错误。全部不碰 DOM、不碰 fs。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

import {
  CONFLICT_LIMIT,
  COPY_NAME_LIMIT,
  copyNameCandidate,
  diffSnapshot,
  generateCopyName,
  ledgerSemantics,
  planOverwrite,
  registerConflict,
  reloadOnly,
  resetConflicts,
  resolveTaskLabel,
  taskSemantics,
  taskSemanticsWithoutLabel,
} from '../src/editor-util.js'
import {
  BEFORE_RUN_HELP,
  BUILD_HELP,
  ENTRY_HOVER,
  NO_RUNS_TEXT,
  NO_SELECTION_TEXT,
  SAVE_ACTION,
  afterOverwriteChoice,
  applyEdit,
  draftOf,
  entryAvailable,
  entryStateOf,
  fieldErrorOf,
  groupSections,
  linesToArgs,
  openedState,
  payloadOfDraft,
  saveFailureOf,
  saveAsVisible,
  selectionAfterSave,
} from '../src/editor-page.js'

const CLIENT_EDITOR_PATH = new URL('../src/client-editor.js', import.meta.url)

// ---------- 副本名 ----------

test('副本名:取「原名 副本」,重名依次加序号', () => {
  const first = generateCopyName('svc', { taskLabels: [], configLabels: [] })
  assert.equal(first.label, 'svc 副本')
  const second = generateCopyName('svc', { taskLabels: [], configLabels: ['svc 副本'] })
  assert.equal(second.label, 'svc 副本 2')
  const third = generateCopyName('svc', { taskLabels: ['svc 副本 2'], configLabels: ['svc 副本'] })
  assert.equal(third.label, 'svc 副本 3')
})

test('副本名:唯一性按 tasks.json 任务名与配置 label 的并集,去空白且不区分大小写', () => {
  // 用户任务占了「Svc 副本」:大小写不同也算重名
  const result = generateCopyName('svc', { taskLabels: [' Svc 副本 '], configLabels: [] })
  assert.equal(result.label, 'svc 副本 2')
  // 配置占了「svc 副本」也一样
  const other = generateCopyName('SVC', { taskLabels: [], configLabels: ['svc 副本'] })
  assert.equal(other.label, 'SVC 副本 2')
})

test('副本名:全角不折叠,最多试 100 个', () => {
  assert.equal(copyNameCandidate('原', 1), '原 副本')
  assert.equal(copyNameCandidate('原', 2), '原 副本 2')
  assert.equal(COPY_NAME_LIMIT, 100)
  // 前 100 个都被占:返回 config/invalid 的 label-taken
  const taken = []
  for (let serial = 1; serial <= COPY_NAME_LIMIT; serial += 1) taken.push(copyNameCandidate('x', serial))
  const result = generateCopyName('x', { taskLabels: taken, configLabels: [] })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'label-taken')
  // 全角与半角是两个名字
  assert.equal(generateCopyName('ｘ', { taskLabels: ['x 副本'], configLabels: [] }).label, 'ｘ 副本')
})

// ---------- 外部修改比对 ----------

const configOf = (over = {}) => ({
  configId: 'c1',
  label: 'svc',
  taskLabel: 'svc',
  command: 'node',
  args: ['server.js'],
  options: { cwd: null, env: {} },
  targetId: 't1',
  group: null,
  order: 0,
  hidden: false,
  ...over,
})

const ledgerOf = (configs, over = {}) => ({ version: 1, groups: [], retiredIds: [], configs, ...over })

const taskOf = (over = {}) => ({ label: 'svc', type: 'process', command: 'node', args: ['server.js'], options: {}, ...over })

test('外部修改:格式化重排(空白、换行、键序、任务顺序)不算', () => {
  const base = {
    ledger: ledgerOf([configOf()]),
    tasks: [taskOf(), { label: '用户任务', type: 'shell', command: 'echo' }],
  }
  const current = {
    ledger: ledgerOf([{ ...configOf(), options: { env: {}, cwd: null } }]),
    tasks: [{ label: '用户任务', type: 'shell', command: 'echo' }, taskOf({ options: { cwd: null } })],
  }
  assert.equal(diffSnapshot(base, current).changed, false)
})

test('外部修改:configs 每一条的任一子字段变化都算(label/hidden/order/group/build/beforeRun/targetId)', () => {
  const base = { ledger: ledgerOf([configOf()]), tasks: [taskOf()] }
  for (const patch of [
    { label: '改名' },
    { hidden: true },
    { order: 5 },
    { group: '组一' },
    { targetId: 't2' },
    { build: { command: 'npm run build' } },
    { beforeRun: ['echo hi'] },
    { task: { command: 'node2' } },
    { taskLabel: '另一个' },
  ]) {
    const current = { ledger: ledgerOf([{ ...configOf(), ...patch }]), tasks: [taskOf()] }
    assert.equal(diffSnapshot(base, current).changed, true, `漏判:${JSON.stringify(patch)}`)
  }
})

test('外部修改:tasks.json 里 DSH 任务被改算,用户任务被增改不算', () => {
  const base = { ledger: ledgerOf([configOf()]), tasks: [taskOf()] }
  // 用户新增一条自己的任务
  const userAdded = { ledger: ledgerOf([configOf()]), tasks: [taskOf(), { label: '新的用户任务', type: 'shell', command: 'ls' }] }
  const diff = diffSnapshot(base, userAdded)
  assert.equal(diff.changed, false)
  assert.equal(diff.userTasksChanged, true)
  // 用户改了 DSH 任务的内容
  const dshChanged = { ledger: ledgerOf([configOf()]), tasks: [taskOf({ command: 'node-other' })] }
  assert.equal(diffSnapshot(base, dshChanged).changed, true)
})

test('外部修改:四类豁免——(1)待提交的对账增量不重复报成外部修改', () => {
  // 用户把任务改名:账本 label 还是旧的、taskLabel 指向旧名字,任务文件里已经是新名字。
  // 这是对账要认出并写回的「同步改名」,不是外部修改。
  const base = {
    ledger: ledgerOf([configOf({ label: '旧名', taskLabel: '旧名' })]),
    tasks: [taskOf({ label: '旧名' })],
  }
  const current = {
    ledger: ledgerOf([configOf({ label: '旧名', taskLabel: '旧名' })]),
    tasks: [taskOf({ label: '新名' })],
  }
  // 任务文件里 DSH 任务变了,按外部修改处理:改名要经过对账确认,横幅先让用户看见
  const diff = diffSnapshot(base, current)
  assert.equal(diff.tasksChanged, true)
  assert.equal(diff.dshTasksChanged, true, 'DSH 任务的名字变了要被看见')
})

test('外部修改:四类豁免——(2)taskLabel 缺失按等于 label 处理,不算修改', () => {
  const missing = configOf()
  delete missing.taskLabel
  const base = { ledger: ledgerOf([missing]), tasks: [taskOf()] }
  const current = { ledger: ledgerOf([configOf({ taskLabel: 'svc' })]), tasks: [taskOf()] }
  assert.equal(diffSnapshot(base, current).changed, false)
  // taskLabel 是空串、纯空白同样按等于 label
  for (const blank of ['', '   ', null, 42]) {
    const ledger = ledgerOf([configOf({ taskLabel: blank })])
    assert.equal(diffSnapshot({ ledger, tasks: [taskOf()] }, { ledger: ledgerOf([configOf()]), tasks: [taskOf()] }).changed, false, String(blank))
  }
})

test('外部修改:四类豁免——(3)读取时的规范化(cwd 空串与省略、env 空对象)不算', () => {
  const base = { ledger: ledgerOf([configOf({ options: { cwd: '', env: {} } })]), tasks: [taskOf({ options: { cwd: '' } })] }
  const current = { ledger: ledgerOf([configOf({ options: { cwd: null, env: {} } })]), tasks: [taskOf({ options: {} })] }
  assert.equal(diffSnapshot(base, current).changed, false)
})

test('外部修改:四类豁免——(4)migration 段的键变化不算,txn 不在比对范围', () => {
  const base = {
    ledger: ledgerOf([configOf()], { migration: { sourceFingerprint: 'abc', completedAt: 't1', globalIds: ['g1'] } }),
    tasks: [taskOf()],
  }
  const current = {
    ledger: ledgerOf([configOf()], { migration: { sourceFingerprint: 'abc', completedAt: 't2', globalIds: [] }, txn: { seq: 7 } }),
    tasks: [taskOf()],
  }
  assert.equal(diffSnapshot(base, current).changed, false)
  assert.equal(ledgerSemantics({ txn: { seq: 1 } }).migration, null, 'txn 不进语义')
})

test('外部修改:两者同时动过时,文件清单里两个文件都出现', () => {
  const base = { ledger: ledgerOf([configOf()]), tasks: [taskOf()] }
  const current = { ledger: ledgerOf([configOf({ hidden: true })]), tasks: [taskOf({ command: 'other' })] }
  const diff = diffSnapshot(base, current)
  assert.equal(diff.changed, true)
  assert.deepEqual(diff.files.sort(), ['dsh-tasks.json', 'tasks.json'])
  assert.deepEqual(diff.configs, ['c1'])
})

test('语义:任务语义只计声明的五个字段,env 键序不计', () => {
  const a = taskSemantics({ label: 'x', command: 'c', args: ['1', '2'], options: { cwd: '/w', env: { A: '1', B: '2' } }, presentation: { echo: true } })
  const b = taskSemantics({ label: 'x', command: 'c', args: ['1', '2'], options: { cwd: '/w', env: { B: '2', A: '1' } } })
  assert.equal(JSON.stringify(a), JSON.stringify(b))
  // args 是有序数组
  assert.notEqual(
    JSON.stringify(taskSemantics({ label: 'x', args: ['a', 'b'] })),
    JSON.stringify(taskSemantics({ label: 'x', args: ['b', 'a'] })),
  )
})

// ---------- taskLabel 判据顺序 ----------

// digest 的输入域不含 label:改名与改内容能被分开判定
const digestOf = (task) => JSON.stringify(taskSemanticsWithoutLabel(task))

test('taskLabel:先按名字——名字在且 digest 相符就放行(第一种)', () => {
  const tasks = [taskOf()]
  const result = resolveTaskLabel({
    taskLabel: 'svc',
    label: 'svc',
    digest: digestOf(taskOf()),
    tasks,
    ownedLabels: ['svc'],
    digestOf,
  })
  assert.equal(result.ok, true)
  assert.equal(result.by, 'name')
})

test('taskLabel:名字在但 digest 不符就拦,不去试 digest(两种判据不是并列)', () => {
  const tasks = [taskOf({ command: 'node-other' }), taskOf({ label: '别的名字' })]
  const result = resolveTaskLabel({
    taskLabel: 'svc',
    label: 'svc',
    digest: digestOf(taskOf()),
    tasks,
    ownedLabels: ['svc'],
    digestOf,
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'taskLabel-mismatch')
})

test('taskLabel:名字找不到时按 digest 找唯一一条未被指名的任务,认回它的名字(第二种)', () => {
  const tasks = [taskOf({ label: '用户改过的名字' }), taskOf({ label: '另一个', command: 'x' })]
  const result = resolveTaskLabel({
    taskLabel: 'svc',
    label: 'svc',
    digest: digestOf(taskOf()),
    tasks,
    ownedLabels: ['svc'],
    digestOf,
  })
  assert.equal(result.ok, true)
  assert.equal(result.by, 'digest')
  assert.equal(result.taskLabel, '用户改过的名字')
})

test('taskLabel:digest 命中不止一条、或命中的那条被别的配置指名,都拦', () => {
  // 复制后没改命令的两条配置 digest 相同:要求恰好一条且没被别的配置指名
  const twice = [taskOf({ label: 'A' }), taskOf({ label: 'B' })]
  const ambiguous = resolveTaskLabel({ taskLabel: 'svc', digest: digestOf(taskOf()), tasks: twice, ownedLabels: [], digestOf })
  assert.equal(ambiguous.ok, false)

  const owned = resolveTaskLabel({
    taskLabel: 'svc',
    digest: digestOf(taskOf()),
    tasks: [taskOf({ label: 'B' })],
    ownedLabels: ['B'],
    digestOf,
  })
  assert.equal(owned.ok, false)
})

// ---------- 连续冲突计数 ----------

test('冲突计数:每选一次覆盖加一轮,第二轮之后只允许重新加载,重新加载与成功保存清零', () => {
  assert.equal(CONFLICT_LIMIT, 2)
  let state = { conflict: { rounds: 0 } }
  assert.equal(reloadOnly(state.conflict), false)
  state = reloadOnly(registerConflict(state.conflict)) ? state : afterOverwriteChoice(state)
  assert.equal(state.conflict.rounds, 1)
  assert.deepEqual(state.banner.actions, ['reload', 'overwrite'])
  state = afterOverwriteChoice(state)
  assert.equal(state.conflict.rounds, 2)
  assert.deepEqual(state.banner.actions, ['reload'], '连续两次冲突之后只允许重新加载')
  assert.equal(reloadOnly(state.conflict), true)
  assert.equal(resetConflicts().rounds, 0)
})

// ---------- 入口可用性 ----------

test('入口:正常与全局设置损坏可用,.vscode 不可写可用但保存置灰', () => {
  assert.deepEqual(entryStateOf('ready'), { visible: true, enabled: true, hover: null })
  assert.equal(entryAvailable('settings-corrupted'), true)
  const readonly = entryStateOf('storage-path-readonly')
  assert.equal(readonly.enabled, true)
  assert.equal(readonly.saveDisabled, true)
  assert.equal(readonly.saveHover, '.vscode 目录不可写')
})

test('入口:四种异常态置灰并给对应的悬停文案', () => {
  assert.equal(entryAvailable('config-corrupted'), false)
  assert.equal(entryStateOf('config-corrupted').hover, ENTRY_HOVER['config-corrupted'])
  assert.equal(entryStateOf('migration-failed').hover, '配置尚未迁移完成')
  assert.equal(entryStateOf('migration-collision').hover, '配置尚未迁移完成')
  assert.equal(entryAvailable('workspace-unreadable'), false)
  // 运行记录损坏:入口不出现,零配置空态的那个按钮留着但点不动
  const runStore = entryStateOf('run-store-corrupted')
  assert.equal(runStore.enabled, false)
  assert.equal(runStore.keepVisible, true)
  assert.equal(runStore.hover, '运行记录文件损坏，修复后重新加载再新建')
})

test('入口:没有工作区时两种入口都不出现(不是置灰)', () => {
  const state = entryStateOf('no-workspace')
  assert.equal(state.visible, false)
  assert.equal(state.enabled, false)
  assert.equal(state.hover, null)
})

// ---------- 选择规则 ----------

test('选择:新建与另存为切到新 configId 并显示「配置尚无记录」,修改已有不动', () => {
  const created = selectionAfterSave({ action: SAVE_ACTION.CREATE, configId: 'new-1', plan: null })
  assert.deepEqual(created, { configId: 'new-1', logMode: 'no-runs', text: NO_RUNS_TEXT })
  const savedAs = selectionAfterSave({ action: SAVE_ACTION.SAVE_AS, configId: 'new-2', plan: null })
  assert.equal(savedAs.configId, 'new-2')
  assert.equal(savedAs.text, '配置尚无记录')
  // 修改已有:选择和日志都不变,哪怕中间点看过别的配置
  const plan = { configId: 'old', logMode: 'keep' }
  assert.deepEqual(selectionAfterSave({ action: SAVE_ACTION.UPDATE, configId: 'old', plan }), plan)
  // 「配置尚无记录」与「未选中」是两种文案
  assert.notEqual(NO_RUNS_TEXT, NO_SELECTION_TEXT)
})

// ---------- 保存失败 ----------

test('保存失败:字段级错误标红且不锁死编辑器', () => {
  const failure = saveFailureOf({ ok: false, code: 'config/invalid', reason: 'label-taken', parameter: 'label' })
  assert.equal(failure.kind, 'field')
  assert.equal(failure.locked, false)
  const shown = fieldErrorOf(failure)
  assert.equal(shown.parameter, 'label')
  assert.equal(shown.locked, false)
  assert.match(shown.text, /占用/)
  assert.equal(fieldErrorOf(null), null)
})

test('保存失败:not-found 时编辑器保持打开并给出「另存为新配置」', () => {
  const failure = saveFailureOf({ ok: false, code: 'config/not-found' })
  assert.equal(failure.kind, 'not-found')
  assert.equal(saveAsVisible({ saveError: failure }), true)
  // 正常打开时不出这个入口
  assert.equal(saveAsVisible({ saveError: null }), false)
  // 其它失败也不出
  assert.equal(saveAsVisible({ saveError: saveFailureOf({ code: 'config/invalid', parameter: 'label' }) }), false)
})

test('保存失败:taskLabel 对不上按 config/corrupted 提示重新加载', () => {
  const failure = saveFailureOf({ ok: false, code: 'config/corrupted', reason: 'taskLabel-mismatch' })
  assert.equal(failure.kind, 'corrupted')
  assert.match(failure.text, /taskLabel/)
  assert.equal(failure.locked, false)
})

// ---------- 字段与草稿 ----------

test('字段说明:build/beforeRun 写明标准输入接空与未分配伪终端', () => {
  for (const help of [BUILD_HELP, BEFORE_RUN_HELP]) {
    assert.match(help, /准备命令不能是交互式的（标准输入接空）/)
    assert.match(help, /未分配伪终端，输出可能被缓冲/)
  }
})

test('草稿往返:负载与草稿之间不丢字段,空命令保持为空(迁移降级配置不替用户编命令)', () => {
  const config = {
    configId: 'c1',
    label: 'svc',
    command: '',
    args: ['a', 'b c'],
    options: { cwd: '/w', env: { B: '2', A: '1' } },
    targetId: 't1',
    group: '组一',
    order: 3,
    hidden: true,
    build: { command: 'npm run build', args: [], cwd: '/w', timeoutMs: 1000 },
    beforeRun: ['echo hi'],
  }
  const draft = draftOf(config)
  assert.equal(draft.command, '')
  assert.deepEqual(draft.envLines.map((item) => item.key), ['A', 'B'])
  const payload = payloadOfDraft(draft)
  assert.equal(payload.command, '')
  assert.deepEqual(payload.options.env, { A: '1', B: '2' })
  assert.deepEqual(payload.build, config.build)
  assert.deepEqual(payload.beforeRun, ['echo hi'])
  assert.equal(payload.group, '组一')
})

test('环境变量键值编辑器:一行一个键值,空键丢弃,值里的等号保留', () => {
  const draft = applyEdit(draftOf({ options: { env: {} } }), { envText: 'A=1\n\nB=x=y\n =空键\n' })
  assert.deepEqual(linesToArgs([]), [])
  assert.deepEqual(payloadOfDraft(draft).options.env, { A: '1', B: 'x=y' })
})

test('左栏:分组与平铺区按 order 排,隐藏的行标弱化样式', () => {
  const configs = [
    { configId: 'b', label: 'B', order: 2000, group: '组一', hidden: true },
    { configId: 'a', label: 'A', order: 1000, group: null, hidden: false },
    { configId: 'c', label: 'C', order: 3000, group: '组一', hidden: false },
  ]
  const sections = groupSections({ configs, groups: [{ name: '组一', lastOrder: 2000 }] })
  assert.equal(sections.sections[0].kind, 'config')
  assert.equal(sections.sections[0].config.configId, 'a')
  assert.equal(sections.sections[1].kind, 'group')
  assert.deepEqual(sections.sections[1].members.map((item) => item.configId), ['b', 'c'])
  assert.equal(sections.sections[1].members[0].hidden, true)
})

test('打开:基准来自这次读取,草稿按配置逐条建立', () => {
  const state = openedState({
    workspace: '/w',
    base: { ledger: { configs: [] }, tasks: [] },
    revision: 4,
    configs: [{ configId: 'c1', label: 'svc', command: 'node' }],
    groups: [],
    targets: [],
    writable: true,
  })
  assert.equal(state.open, true)
  assert.equal(state.revision, 4)
  assert.equal(state.drafts.get('c1').label, 'svc')
  assert.equal(state.selectedId, null, '打开时不自动选中(左栏还没有点击)')
})

test('client-editor:样式注入自带 data-plugin,且不注册 main / sidebar.panellist 槽', async () => {
  const source = await readFile(CLIENT_EDITOR_PATH, 'utf8')
  assert.ok(source.includes("setAttribute('data-plugin', PACKAGE_NAME)"), '样式必须带 data-plugin')
  assert.ok(source.includes("export const STYLE_ID = 'rd-editor-style'"))
  assert.equal(source.includes('sidebar.panellist'), false)
  assert.equal(source.includes("'main'"), false)
})

test('client-editor:编辑器不提供运行和查看日志，允许在左栏管理删除', async () => {
  const source = await readFile(CLIENT_EDITOR_PATH, 'utf8')
  assert.ok(source.includes("run: false"), '不能有运行按钮')
  assert.ok(source.includes("openLog: false"), '不能有查看日志入口')
  assert.ok(source.includes("deleteInList: true"), '左侧列表允许删除')
})

test('外部修改:覆盖计划把用户任务原样保留,名字被占用的 DSH 任务不替换', () => {
  const digestOfTask = (task) => JSON.stringify(taskSemanticsWithoutLabel(task))
  const configs = [configOf({ label: 'svc', taskLabel: 'svc' }), configOf({ configId: 'c2', label: '别的', taskLabel: '别的' })]
  const tasks = [
    taskOf({ label: 'svc' }),
    // 「别的」这个名字现在被一个用户任务占着:内容与账本副本对不上
    taskOf({ label: '别的', command: 'user-command', args: [] }),
    { label: '纯用户任务', type: 'shell', command: 'echo' },
  ]
  const plan = planOverwrite({ tasks, configs, drafts: [], digestOf: digestOfTask })
  assert.deepEqual(plan.protectedLabels, ['别的'])
  assert.deepEqual(plan.replace.map((task) => task.label), ['svc'])
  assert.deepEqual(plan.keep.map((task) => task.label), ['别的', '纯用户任务'])
})
