// 安装前按所选模式预检；冷安全模式切槽时重启，落地后按插件逐项恢复。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as flush } from 'node:timers/promises'

import { clientSource, extractLogic } from './logic-extract.mjs'

const source = clientSource()
const installDisabled = extractLogic('installDisabled')
const canStartInstall = extractLogic('canStartInstall', { installDisabled })
const preflightSummaryLine = extractLogic('preflightSummaryLine')
const preflightRecoveryBlock = extractLogic('preflightRecoveryBlock')
const orderPreflightChecks = extractLogic('orderPreflightChecks')
const dialogSource = source.slice(source.indexOf('function UpgradeDialog('), source.indexOf('// release 正文'))
const preflightUrl = '/api/maintain/preflight'
const targetVersion = '2.0.0'
const PASS = { environmentOk: true, ok: true, pluginSummary: { block: 0, warn: 0 }, safeMode: { available: false, candidates: [] } }
const CANDIDATES = [{ name: '@scope/a', version: '1.0.0' }, { name: '@scope/b' }]
const BLOCKED = { ...PASS, ok: false, pluginCompatibilityBlocked: true, pluginSummary: { block: 1, warn: 0 }, safeMode: { available: true, candidates: CANDIDATES } }
const COLD_PASS = { ...BLOCKED, ok: true, safeMode: { ...BLOCKED.safeMode, fingerprint: 'preview' } }
const h = (type, props, ...children) => ({ type, props, children })

function deferred() {
  let resolve, reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function loadFunction(start, end, scope) {
  const index = source.indexOf(start)
  const body = source.slice(index, source.indexOf(end, index))
  return new Function(...Object.keys(scope), 'return (' + body.trim() + ')')(...Object.values(scope))
}

function mountDialog(status = {}) {
  const state = []
  const effects = []
  const queuedEffects = []
  const requests = []
  const confirmations = []
  const recoveries = []
  let stateIndex
  let effectIndex
  const scope = {
    h,
    Tooltip: () => null,
    useState(initial) {
      const index = stateIndex++
      if (!(index in state)) state[index] = initial
      return [state[index], (next) => { state[index] = typeof next === 'function' ? next(state[index]) : next }]
    },
    useEffect(fn, deps) {
      const index = effectIndex++
      if (deps.some((dep, key) => !Object.is(dep, effects[index]?.deps[key]))) {
        queuedEffects.push(() => {
          effects[index]?.cleanup?.()
          effects[index] = { deps, cleanup: fn() }
        })
      }
    },
    switchToggle: loadFunction('function switchToggle(', '// 安装确认弹窗', { h }),
    buildInstallChangeLine: () => '', canStartInstall, preflightSummaryLine, preflightRecoveryBlock, orderPreflightChecks, PREFLIGHT_URL: preflightUrl,
    RecoveryCopyButton: () => null,
    post(url, payload) {
      const request = deferred()
      requests.push({ url, payload, resolve: request.resolve, reject: request.reject })
      return request.promise
    },
  }
  const dialog = new Function(...Object.keys(scope), 'return (' + dialogSource.trim() + ')')(...Object.values(scope))
  function render() {
    stateIndex = 0
    effectIndex = 0
    return dialogNodes(dialog({ status: { channelLatest: targetVersion, ...status }, busy: {}, restarting: false,
      onConfirm: (...args) => confirmations.push(args),
      onRecoverRecovery: (...args) => recoveries.push(args) }))
  }
  function commit() {
    const nodes = render()
    for (const effect of queuedEffects.splice(0)) effect()
    return nodes
  }
  commit()
  return { render, commit, requests, confirmations, recoveries }
}

function dialogNodes(node) {
  if (Array.isArray(node)) return node.flatMap(dialogNodes)
  return node && typeof node === 'object' ? [node, ...node.children.flatMap(dialogNodes)] : []
}

function dialogText(nodes) {
  return nodes.flatMap(({ children }) => children.filter((value) => typeof value === 'string')).join(' ')
}

function installButton(nodes) {
  return nodes.find((node) => node.type === 'button' && node.props.className.includes('dm-btn--primary'))
}

function getSwitch(nodes, name) {
  const label = nodes.find((node) => node.type === 'label' && node.props.className === 'dm-switch'
    && dialogText(dialogNodes(node)).includes(name))
  return label?.children.find((node) => node?.type === 'input')
}

function toggleSafeMode(nodes, checked) {
  const input = getSwitch(nodes, '安全模式')
  assert.ok(input, 'status 支持时应显示安全模式开关')
  assert.equal(Boolean(input.props.disabled), false)
  input.props.onChange({ target: { checked } })
}

const readyDialog = () => mountDialog({ safeModeUpgradeAvailable: true })

for (const autoRestart of [true, false]) {
  test(`UP-01 自动重启=${autoRestart}：已有工作时说明中断，原按钮仍直接提交`, async () => {
    const dialog = mountDialog({ activeWork: { total: 3, agents: 1, jobs: 1, terminals: 1 } })
    dialog.requests[0].resolve(PASS)
    await flush()
    getSwitch(dialog.commit(), '安装后自动重启宿主').props.onChange({ target: { checked: autoRestart } })
    const nodes = dialog.commit()
    assert.match(dialogText(nodes), /中断.*回合.*后台任务.*终端/)
    assert.match(dialogText(nodes), /不保证.*(继续|恢复)/)
    const install = installButton(nodes)
    assert.equal(install.props.disabled, false)
    install.props.onClick()
    assert.deepEqual(dialog.confirmations.map(args => args.slice(0, 2)), [[targetVersion, autoRestart]])
  })
}

const postUpgrade = (post) => loadFunction('function onUpgrade(', 'function onRestoreSafeMode(', {
  UPGRADE_URL: '/api/maintain/upgrade', setUpgradeDialogOpen() {}, markBusy() {}, post,
})

const postRestore = (scope) => loadFunction('function onRestoreSafeMode(', 'function onRestart(', {
  SAFE_MODE_RESTORE_URL: '/api/maintain/safe-mode/restore', ...scope,
})

const renderRecord = loadFunction('function SafeModeCard(', '// 重启确认按钮文案', { h })

// Given 未声明冷安全模式的宿主，When 普通报表通过，Then 只提交普通安装的单次重启意图。
test('普通升级保持请求形态，不因旧预检声明能力而展示安全模式', async () => {
  const dialog = mountDialog()
  assert.deepEqual(dialog.requests[0].payload, { targetVersion })
  dialog.requests[0].resolve({ ...PASS, safeMode: BLOCKED.safeMode })
  await flush()
  const nodes = dialog.commit()
  assert.equal(getSwitch(nodes, '安全模式'), undefined)
  assert.match(dialogText(nodes), /插件同步升级不可用.*未接入.*控制器/)
  const button = installButton(nodes)
  assert.equal(button.props.disabled, false)
  button.props.onClick()
  const calls = []
  postUpgrade((url, payload) => { calls.push({ url, payload }); return new Promise(() => {}) })(...dialog.confirmations[0])
  assert.deepEqual(calls, [{ url: '/api/maintain/upgrade', payload: { targetVersion, autoRestart: true } }])
})

// Given 普通报表不兼容，When 改为冷安全模式并取得肯定预检，Then 只按该报表放行并提交强制重启。
test('安装弹窗可修改本次白名单，并只提交重新预检后的选择和指纹', async () => {
  const dialog = readyDialog()
  dialog.requests[0].resolve({ ...PASS, safeMode: BLOCKED.safeMode })
  await flush()
  toggleSafeMode(dialog.commit(), true)
  dialog.commit()
  dialog.requests[1].resolve({ ...COLD_PASS, safeMode: { ...COLD_PASS.safeMode, candidates: [CANDIDATES[1]], options: [
    { ...CANDIDATES[0], selected: true }, { ...CANDIDATES[1], selected: false },
  ] } })
  await flush()
  const checked = getSwitch(dialog.commit(), '@scope/a')
  assert.equal(checked?.props.checked, true)
  checked.props.onChange({ target: { checked: false } })
  const pending = dialog.commit()
  assert.equal(getSwitch(pending, '@scope/a').props.checked, false)
  assert.equal(installButton(pending).props.disabled, true)
  assert.deepEqual(dialog.requests[2].payload, { targetVersion, safeMode: true, safeModeWhitelist: [] })
  dialog.requests[2].resolve({ ...COLD_PASS, safeMode: { ...COLD_PASS.safeMode, fingerprint: 'updated', options: CANDIDATES.map(row => ({ ...row, selected: false })) } })
  await flush()
  installButton(dialog.commit()).props.onClick()
  const calls = []
  postUpgrade((url, payload) => { calls.push({ url, payload }); return new Promise(() => {}) })(...dialog.confirmations[0])
  assert.deepEqual(calls, [{ url: '/api/maintain/upgrade', payload: { targetVersion, safeMode: true, autoRestart: true, safeModeFingerprint: 'updated', safeModeWhitelist: [] } }])
})

test('本次选择因插件变化不可用时，可恢复已保存的白名单并重新预检', async () => {
  const dialog = readyDialog()
  toggleSafeMode(dialog.commit(), true)
  dialog.commit()
  dialog.requests[1].resolve({ ...COLD_PASS, safeMode: { ...COLD_PASS.safeMode, options: [{ ...CANDIDATES[0], selected: false }] } })
  await flush()
  getSwitch(dialog.commit(), '@scope/a').props.onChange({ target: { checked: true } })
  dialog.commit()
  dialog.requests[2].reject(new Error('本次安全模式白名单包含不可选插件: @scope/a'))
  await flush()
  const rejected = dialog.commit()
  assert.equal(installButton(rejected).props.disabled, true)
  const reset = rejected.find(node => node.type === 'button' && node.children.includes('恢复默认白名单'))
  assert.ok(reset, '失效选择必须可清除')
  reset.props.onClick()
  const pendingDefault = dialog.commit()
  assert.equal(getSwitch(pendingDefault, '@scope/a'), undefined)
  assert.equal(installButton(pendingDefault).props.disabled, true)
  assert.deepEqual(dialog.requests[3].payload, { targetVersion, safeMode: true })
})

test('连续勾选时忽略旧白名单的迟到结果并保持最新停用名单', async () => {
  const dialog = readyDialog()
  toggleSafeMode(dialog.commit(), true)
  dialog.commit()
  const reply = (selected, fingerprint) => ({ ...COLD_PASS, safeMode: {
    ...COLD_PASS.safeMode, fingerprint,
    candidates: CANDIDATES.filter(row => !selected.includes(row.name)),
    options: CANDIDATES.map(row => ({ ...row, selected: selected.includes(row.name) })),
  } })
  dialog.requests[1].resolve(reply([], 'original'))
  await flush()
  getSwitch(dialog.commit(), '@scope/a').props.onChange({ target: { checked: true } })
  getSwitch(dialog.commit(), '@scope/b').props.onChange({ target: { checked: true } })
  assert.equal(installButton(dialog.commit()).props.disabled, true)
  assert.deepEqual(dialog.requests[3].payload.safeModeWhitelist, ['@scope/a', '@scope/b'])
  dialog.requests[3].resolve(reply(['@scope/a', '@scope/b'], 'latest'))
  await flush()
  dialog.requests[2].resolve(reply(['@scope/a'], 'stale'))
  await flush()
  const nodes = dialog.commit()
  assert.equal(getSwitch(nodes, '@scope/b').props.checked, true)
  assert.doesNotMatch(dialogText(nodes), /以下插件将在切换版本前临时禁用/)
  installButton(nodes).props.onClick()
  assert.equal(dialog.confirmations[0][3], 'latest')
})

test('冷安全模式展示禁用候选，强制立即重启并提交冷升级意图', async () => {
  const dialog = readyDialog()
  dialog.requests[0].resolve(BLOCKED)
  await flush()
  const normal = dialog.commit()
  assert.equal(installButton(normal).props.disabled, true)
  getSwitch(normal, '自动重启').props.onChange({ target: { checked: false } })
  toggleSafeMode(normal, true)
  assert.equal(installButton(dialog.commit()).props.disabled, true)
  assert.deepEqual(dialog.requests.map(({ url, payload }) => ({ url, payload })), [
    { url: preflightUrl, payload: { targetVersion } },
    { url: preflightUrl, payload: { targetVersion, safeMode: true } },
  ])
  dialog.requests[1].resolve(COLD_PASS)
  await flush()
  const cold = dialog.commit()
  assert.match(dialogText(cold), /临时禁用.*@scope\/a 1\.0\.0.*@scope\/b/)
  assert.doesNotMatch(dialogText(cold), /不会更新或禁用插件/)
  const restart = getSwitch(cold, '自动重启')
  assert.equal(restart.props.checked, true)
  assert.equal(restart.props.disabled, true)
  const button = installButton(cold)
  assert.equal(button.props.disabled, false)
  button.props.onClick()
  const calls = []
  postUpgrade((url, payload) => { calls.push({ url, payload }); return new Promise(() => {}) })(...dialog.confirmations[0])
  assert.deepEqual(calls, [{ url: '/api/maintain/upgrade', payload: { targetVersion, safeMode: true, autoRestart: true, safeModeFingerprint: 'preview' } }])
  toggleSafeMode(cold, false)
  assert.equal(getSwitch(dialog.commit(), '自动重启').props.checked, false)
})

for (const [name, report] of [
  ['仅 ok=true', PASS],
  ['仅 available=true', BLOCKED],
]) {
  test('冷预检 ' + name + ' 不能提交', async () => {
    const dialog = readyDialog()
    toggleSafeMode(dialog.commit(), true)
    dialog.commit()
    dialog.requests[1].resolve(report)
    await flush()
    assert.equal(installButton(dialog.commit()).props.disabled, true)
  })
}

// Given 冷/普通各有在途报表，When 来回切换并收到过时响应，Then 只接受最新选择的预检。
test('两次切换各发新预检；迟到的另一模式和上一轮同模式报表均不能放行', async () => {
  const dialog = readyDialog()
  toggleSafeMode(dialog.commit(), true)
  toggleSafeMode(dialog.commit(), false)
  assert.equal(installButton(dialog.commit()).props.disabled, true)
  assert.deepEqual(dialog.requests.map(({ payload }) => payload), [
    { targetVersion }, { targetVersion, safeMode: true }, { targetVersion },
  ])
  dialog.requests[1].resolve(COLD_PASS)
  dialog.requests[0].resolve(PASS)
  await flush()
  assert.equal(installButton(dialog.commit()).props.disabled, true)
  dialog.requests[2].resolve(BLOCKED)
  await flush()
  assert.equal(installButton(dialog.commit()).props.disabled, true)
})

test('从冷预检返回普通时，首帧不能借冷报表放行', async () => {
  const dialog = readyDialog()
  toggleSafeMode(dialog.commit(), true)
  dialog.commit()
  dialog.requests[1].resolve(COLD_PASS)
  await flush()
  const cold = dialog.commit()
  assert.equal(installButton(cold).props.disabled, false)
  toggleSafeMode(cold, false)
  assert.equal(installButton(dialog.render()).props.disabled, true)
})

test('普通预检明确不支持冷模式：开关仍可见但不能进入，且显示原因', async () => {
  const dialog = readyDialog()
  dialog.requests[0].resolve({ ...PASS, ok: false, safeMode: { ...PASS.safeMode, reason: '当前有待恢复的插件' } })
  await flush()
  const nodes = dialog.commit()
  assert.equal(getSwitch(nodes, '安全模式')?.props.disabled, true)
  assert.match(dialogText(nodes), /当前有待恢复的插件/)
  assert.equal(installButton(nodes).props.disabled, true)
})

test('预检环境失败：安装不可开始并说明是环境问题', () => {
  const report = { ...PASS, ok: false, environmentOk: false, checks: [{ id: 'disk', status: 'block' }] }
  assert.equal(canStartInstall({ channelLatest: targetVersion }, {}, false, report), false)
  assert.match(preflightSummaryLine(report), /环境/)
})

test('普通预检未知时不可提交；只有兼容性警告时可安装', () => {
  const status = { channelLatest: targetVersion }
  assert.equal(installButton(mountDialog().commit()).props.disabled, true)
  assert.match(preflightSummaryLine(null), /尚未检查/)
  assert.equal(canStartInstall(status, {}, false, { ...PASS, pluginSummary: { block: 0, warn: 2 } }), true)
  assert.equal(canStartInstall(status, {}, false, { ...BLOCKED, okWithSafeMode: true }), false)
})

test('普通预检的插件兼容阻断可显式忽略并提交强制安装', async () => {
  const dialog = readyDialog()
  dialog.requests[0].resolve(BLOCKED)
  await flush()
  let nodes = dialog.commit()
  assert.equal(installButton(nodes).props.disabled, true)
  const force = getSwitch(nodes, '忽略插件兼容阻断')
  assert.ok(force, '插件兼容阻断存在时必须显示强制开关')
  force.props.onChange({ target: { checked: true } })
  nodes = dialog.commit()
  assert.equal(installButton(nodes).props.disabled, true)
  assert.deepEqual(dialog.requests[1].payload, { targetVersion, ignorePluginBlocks: true })
  dialog.requests[1].resolve({ ...BLOCKED, ok: true, pluginBlocksIgnored: true })
  await flush()
  nodes = dialog.commit()
  assert.equal(installButton(nodes).props.disabled, false)
  assert.match(dialogText(nodes), /已忽略插件兼容阻断/)
  installButton(nodes).props.onClick()
  const calls = []
  postUpgrade((url, payload) => { calls.push({ url, payload }); return new Promise(() => {}) })(...dialog.confirmations[0])
  assert.deepEqual(calls, [{ url: '/api/maintain/upgrade', payload: { targetVersion, autoRestart: true, ignorePluginBlocks: true } }])
})

test('冷安全模式保留项阻断可显式忽略，指纹与开关随请求提交', async () => {
  const dialog = readyDialog()
  toggleSafeMode(dialog.commit(), true)
  dialog.commit()
  dialog.requests[1].resolve({
    ...BLOCKED,
    safeMode: { available: true, candidates: [], options: [], reason: '保留项与目标版本不兼容: @scope/protected' },
  })
  await flush()
  let nodes = dialog.commit()
  assert.equal(installButton(nodes).props.disabled, true)
  const force = getSwitch(nodes, '忽略插件兼容阻断')
  assert.ok(force, '安全模式保留项阻断时必须显示强制开关')
  force.props.onChange({ target: { checked: true } })
  nodes = dialog.commit()
  assert.equal(installButton(nodes).props.disabled, true)
  assert.deepEqual(dialog.requests[2].payload, { targetVersion, safeMode: true, ignorePluginBlocks: true })
  dialog.requests[2].resolve({
    ...BLOCKED,
    ok: true,
    pluginBlocksIgnored: true,
    safeMode: {
      available: true, candidates: [], options: [], fingerprint: 'forced',
      ignoredIncompatible: ['@scope/protected'],
    },
  })
  await flush()
  nodes = dialog.commit()
  assert.equal(installButton(nodes).props.disabled, false)
  assert.match(dialogText(nodes), /已忽略插件兼容阻断/)
  installButton(nodes).props.onClick()
  const calls = []
  postUpgrade((url, payload) => { calls.push({ url, payload }); return new Promise(() => {}) })(...dialog.confirmations[0])
  assert.deepEqual(calls, [{
    url: '/api/maintain/upgrade',
    payload: { targetVersion, safeMode: true, autoRestart: true, safeModeFingerprint: 'forced', ignorePluginBlocks: true },
  }])
})

test('插件兼容阻断仅由强制开关显式放行，环境门仍生效', () => {
  const status = { channelLatest: targetVersion }
  const forced = { ...BLOCKED, ok: true, pluginBlocksIgnored: true }
  assert.equal(canStartInstall(status, {}, false, forced), true)
  assert.match(preflightSummaryLine(forced), /已忽略插件兼容阻断/)
  assert.equal(canStartInstall(status, {}, false, { ...forced, environmentOk: false }), false)
})

test('安全模式只有将被停用的候选插件时不显示强制开关', async () => {
  const dialog = readyDialog()
  toggleSafeMode(dialog.commit(), true)
  dialog.commit()
  dialog.requests[1].resolve({
    ...BLOCKED,
    ok: true,
    pluginCompatibilityBlocked: false,
    pluginSummary: { block: 1, warn: 0 },
    safeMode: { available: true, candidates: CANDIDATES, options: [], fingerprint: 'cold' },
  })
  await flush()
  const nodes = dialog.commit()
  assert.equal(getSwitch(nodes, '忽略插件兼容阻断'), undefined)
  assert.equal(installButton(nodes).props.disabled, false)
})

test('预检项排序：阻断置顶，其次注意，通过置底且同级保持原顺序', () => {
  const checks = [
    { id: 'a', status: 'pass' },
    { id: 'b', status: 'warn' },
    { id: 'c', status: 'pass' },
    { id: 'd', status: 'block' },
    { id: 'e', status: 'warn' },
    { id: 'f', status: 'block' },
  ]
  assert.deepEqual(orderPreflightChecks(checks).map((check) => check.id), ['d', 'f', 'b', 'e', 'a', 'c'])
})

// Given 冷安全模式遗留两个禁用插件，When 点第二项，Then 请求只带该项名称。
test('冷记录逐项启用，只提交被点击的插件并沿用恢复忙状态', async () => {
  const calls = []
  const busyChanges = []
  const restore = deferred()
  const onRestore = postRestore({
    post(url, payload) { calls.push({ url, payload }); return restore.promise },
    markBusy: (...args) => busyChanges.push(args), notify() {}, load() {},
  })
  const status = { safeMode: { active: true, kind: 'cold', recoverable: true, disabled: CANDIDATES } }
  const buttons = (busy) => dialogNodes(renderRecord({ status, busy, onRestore })).filter(({ type }) => type === 'button')
  const idle = buttons({})
  assert.equal(idle.length, 2)
  assert.deepEqual(idle.map(({ children }) => children.join('')), ['启用', '启用'])
  assert.equal(Boolean(idle[1].props.disabled), false)
  idle[1].props.onClick()
  assert.deepEqual(calls, [{ url: '/api/maintain/safe-mode/restore', payload: { name: '@scope/b' } }])
  assert.deepEqual(busyChanges, [['safeMode', true]])
  assert.ok(buttons({ safeMode: true }).every(({ props }) => props.disabled))
  restore.resolve({ restored: true, count: 1 })
  await flush()
  assert.deepEqual(busyChanges, [['safeMode', true], ['safeMode', false]])
})

test('冷记录 recoverable=false 禁用全部逐项启用按钮；旧版仍保留批量恢复', () => {
  const render = (record) => dialogNodes(renderRecord({ status: { safeMode: { active: true, disabled: CANDIDATES, ...record } }, busy: {} }))
    .filter(({ type }) => type === 'button')
  assert.deepEqual(render({ kind: 'cold', recoverable: false }).map(({ props }) => props.disabled), [true, true])
  assert.deepEqual(render({}).map(({ children }) => children.join('')), ['恢复全部插件'])
})
