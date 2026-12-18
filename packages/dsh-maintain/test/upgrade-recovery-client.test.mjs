// 升级中断恢复:恢复卡、预检阻断说明、重新检测、确认修复与诊断详情。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as flush } from 'node:timers/promises'

import { clientSource, extractLogic } from './logic-extract.mjs'

const source = clientSource()
const h = (type, props, ...children) => ({ type, props, children })
const installDisabled = extractLogic('installDisabled')
const canStartInstall = extractLogic('canStartInstall', { installDisabled })
const preflightRecoveryBlock = extractLogic('preflightRecoveryBlock')
const recoveryBody = extractLogic('recoveryBody')
const dialogSource = source.slice(source.indexOf('function UpgradeDialog('), source.indexOf('// release 正文'))
const recoveryCard = extractLogic('recoveryCard', { h, recoveryBody: (r, hh, copy) => recoveryBody(r, hh, copy), RecoveryCopyButton: () => null })
const redactRecoveryDetails = extractLogic('redactRecoveryDetails')
const recoveryCopySource = source.slice(source.indexOf('function RecoveryCopyButton('), source.indexOf('// 恢复结论与详情'))
const preflightSummaryLine = extractLogic('preflightSummaryLine')
const orderPreflightChecks = extractLogic('orderPreflightChecks')
const recoveryBlocksInstall = extractLogic('recoveryBlocksInstall')
const RECOVER_URL = '/api/maintain/upgrade/recover'

const RECOVERABLE = {
  kind: 'recoverable', operationId: 'op-1', summary: '上次升级中断，可修复后继续',
  details: ['已切换到新版本但宿主未重启', '已写入恢复点'], canRecover: true,
}
const BLOCKED = { ...RECOVERABLE, kind: 'blocked', summary: '恢复前需先处理人工干预', canRecover: false }
const RUNNING = { ...RECOVERABLE, kind: 'running', summary: '正在恢复升级现场', canRecover: false }
const RECOVERED = { ...RECOVERABLE, kind: 'recovered', summary: '升级已恢复', canRecover: false }

function deferred() {
  let resolve, reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function nodes(node) {
  if (Array.isArray(node)) return node.flatMap(nodes)
  return node && typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : []
}

function textOf(list) {
  return list.flatMap(({ children }) => children.filter((v) => typeof v === 'string')).join(' ')
}

function renderRecoveryCard(status, busy = {}, restarting = false, onRecover = () => {}) {
  return nodes(recoveryCard({ status, busy, restarting, onRecover }))
}

function recoveryButton(list) {
  return list.find((n) => n.type === 'button' && n.children.some((c) => c === '确认修复' || c === '恢复中…'))
}

test('恢复卡在无恢复记录时隐藏；有记录时展示标题、摘要与诊断详情', () => {
  assert.deepEqual(renderRecoveryCard({ recovery: null }), [])
  const shown = renderRecoveryCard({ recovery: RECOVERABLE })
  const text = textOf(shown)
  assert.match(text, /升级恢复/)
  assert.match(text, /上次升级中断/)
  assert.match(text, /诊断详情/)
  assert.match(text, /已写入恢复点/)
})

test('仅 kind=recoverable 且 canRecover 时展示可用的确认修复按钮', () => {
  const ok = recoveryButton(renderRecoveryCard({ recovery: RECOVERABLE }))
  assert.ok(ok)
  assert.equal(Boolean(ok.props.disabled), false)

  for (const recovery of [BLOCKED, RUNNING, RECOVERED]) {
    assert.equal(recoveryButton(renderRecoveryCard({ recovery })), undefined, recovery.kind + ' 不应出现确认修复')
  }
  assert.equal(recoveryButton(renderRecoveryCard({ recovery: { ...RECOVERABLE, canRecover: false } })), undefined)
})

test('恢复中或重启时确认修复被禁用且显示进度文案', () => {
  const busy = renderRecoveryCard({ recovery: RECOVERABLE }, { recovery: true })
  assert.equal(textOf(busy).includes('恢复中…'), true)
  const button = recoveryButton(busy)
  assert.ok(button)
  assert.equal(button.props.disabled, true)
})

test('点击确认修复只携带 operationId 的恢复请求', async () => {
  const calls = []
  const post = (url, payload) => { calls.push({ url, payload }); return deferred().promise }
  const onRecover = loadFunction('function onRecover(', 'if (status === null) {', {
    RECOVER_URL, markBusy() {}, post, notify() {}, setStatus() {}, load() {},
  })
  onRecover('op-1')
  assert.deepEqual(calls, [{ url: RECOVER_URL, payload: { operationId: 'op-1' } }])
})

test('缺少 operationId 时不发恢复请求', () => {
  const calls = []
  const notes = []
  const onRecover = loadFunction('function onRecover(', 'if (status === null) {', {
    RECOVER_URL,
    markBusy() {},
    post(url) { calls.push(url); return new Promise(() => {}) },
    notify(msg) { notes.push(msg) },
    setStatus() {}, load() {},
  })
  onRecover(undefined)
  assert.deepEqual(calls, [])
  assert.match(notes.join(' '), /缺少/)
})

function loadFunction(start, end, scope) {
  const index = source.indexOf(start)
  const body = source.slice(index, source.indexOf(end, index))
  return new Function(...Object.keys(scope), 'return (' + body.trim() + ')')(...Object.values(scope))
}

// 预检弹窗部分
function mountDialog(status = {}, busy = {}) {
  const state = []
  const effects = []
  const queuedEffects = []
  const requests = []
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
    buildInstallChangeLine: () => '', canStartInstall, preflightSummaryLine, preflightRecoveryBlock, orderPreflightChecks,
    RecoveryCopyButton: () => null,
    PREFLIGHT_URL: '/api/maintain/preflight',
    post(url, payload) {
      const request = deferred()
      requests.push({ url, payload, resolve: request.resolve, reject: request.reject })
      return request.promise
    },
  }
  const dialog = new Function(...Object.keys(scope), 'return (' + dialogSource.trim() + ')')(...Object.values(scope))
  let currentStatus = status
  function render() {
    stateIndex = 0
    effectIndex = 0
    return nodes(dialog({ status: { channelLatest: '2.0.0', ...currentStatus }, busy, restarting: false,
      onConfirm() {}, onRecoverRecovery: (...args) => recoveries.push(args) }))
  }
  function commit() {
    const r = render()
    for (const effect of queuedEffects.splice(0)) effect()
    return r
  }
  commit()
  return { render, commit, requests, recoveries, setStatus: (next) => { currentStatus = next } }
}

test('预检弹窗展示阻断说明、诊断详情与确认修复入口', async () => {
  const dialog = mountDialog()
  dialog.requests[0].resolve({ ok: false, environmentOk: true, pluginSummary: { block: 0, warn: 0 }, safeMode: { available: false, candidates: [] }, recovery: RECOVERABLE })
  await flush()
  const list = dialog.commit()
  const text = textOf(list)
  assert.match(text, /升级已中断，修复后才能重新安装/)
  assert.match(text, /上次升级中断/)
  const button = recoveryButton(list)
  assert.ok(button, '预检阻断时应出现确认修复')
  button.props.onClick()
  assert.deepEqual(dialog.recoveries, [['op-1']])
})

test('预检弹窗重新检测会重新提交预检请求，且不自动发起安装', async () => {
  const dialog = mountDialog()
  dialog.requests[0].resolve({ ok: false, environmentOk: true, pluginSummary: { block: 0, warn: 0 }, safeMode: { available: false, candidates: [] }, recovery: RECOVERABLE })
  await flush()
  const list = dialog.commit()
  const relist = list.find((n) => n.type === 'button' && n.children.includes('重新检测'))
  assert.ok(relist, '应展示重新检测按钮')
  const before = dialog.requests.length
  relist.props.onClick()
  dialog.commit()
  assert.equal(dialog.requests.length, before + 1, '点击重新检测只新增一次预检请求')
})

test('status.recovery 仅出现在预检报表缺失时继承到弹窗提示', async () => {
  const dialog = mountDialog({ recovery: BLOCKED })
  dialog.requests[0].resolve({ ok: true, environmentOk: true, pluginSummary: { block: 0, warn: 0 }, safeMode: { available: false, candidates: [] } })
  await flush()
  const text = textOf(dialog.commit())
  assert.match(text, /恢复受阻/)
  assert.equal(recoveryButton(dialog.commit()), undefined)
})

test('诊断详情脱敏：本机路径、令牌与网络地址在复制前打码', () => {
  const lines = redactRecoveryDetails([
    '运行包: C:\\Users\\alice\\dsh-maintain\\node_modules',
    'dsh_link: /home/bob/.dsh/plugin',
    '错误: token=abc123 无法读取',
  ])
  assert.equal(lines.length, 3)
  assert.ok(lines.every((line) => !line.includes('alice') && !line.includes('bob')))
  assert.ok(lines.every((line) => !line.includes('abc123')))
  assert.match(lines[0], /<本机路径>/)
  assert.match(lines[1], /<本机路径>/)
  assert.match(lines[2], /<已脱敏>/)
})

test('复制脱敏信息按钮存在且复制内容经脱敏', async () => {
  const copied = []
  const copyText = async (text) => { copied.push(text); return true }
  const scope = { useState: (initial) => [initial, () => {}], h, redactRecoveryDetails, copyText }
  const copyButton = new Function(...Object.keys(scope), 'return (' + recoveryCopySource.trim() + ')')(...Object.values(scope))
  const node = copyButton({ recovery: { ...RECOVERABLE, details: ['运行包: /home/alice/.dsh'] } })
  assert.ok(node, '应渲染复制按钮')
  await node.props.onClick()
  assert.equal(copied.length, 1)
  assert.ok(!copied[0].includes('alice'))
  assert.match(copied[0], /<本机路径>/)
})

test('无诊断内容时不展示复制按钮', () => {
  const scope = { useState: (initial) => [initial, () => {}], h, redactRecoveryDetails, copyText: async () => true }
  const copyButton = new Function(...Object.keys(scope), 'return (' + recoveryCopySource.trim() + ')')(...Object.values(scope))
  assert.equal(copyButton({ recovery: { ...RECOVERABLE, details: [], summary: '' } }), null)
})

test('恢复状态变化后弹窗重新预检，不沿用旧阻断结果', async () => {
  const dialog = mountDialog()
  dialog.requests[0].resolve({ ok: false, environmentOk: true, pluginSummary: { block: 0, warn: 0 }, safeMode: { available: false, candidates: [] }, recovery: RECOVERABLE })
  await flush()
  dialog.commit()
  const before = dialog.requests.length
  dialog.setStatus({ recovery: RECOVERED })
  dialog.commit()
  assert.equal(dialog.requests.length, before + 1, '状态变化应再次预检')
})

test('预检通过但恢复未完成/受阻时仍禁开始安装，覆盖普通与安全模式', async () => {
  const PASS_REPORT = { ok: true, environmentOk: true, pluginSummary: { block: 0, warn: 0 }, safeMode: { available: false, candidates: [] } }
  for (const recovery of [RUNNING, BLOCKED, RECOVERABLE]) {
    assert.equal(recoveryBlocksInstall(recovery), true, recovery.kind + ' 必须阻断安装')
    assert.equal(recoveryBlocksInstall({ ...recovery, kind: 'recovered' }), false)
  }
  assert.equal(recoveryBlocksInstall(null), false)
  // 普通模式：预检 ok=true 仍不能开始
  const plain = mountDialog({ recovery: RECOVERABLE })
  plain.requests[0].resolve({ ...PASS_REPORT, recovery: { ...RECOVERABLE } })
  await flush()
  const plainStart = plain.commit().find((n) => n.type === 'button' && n.children.includes('开始安装'))
  assert.ok(plainStart)
  assert.equal(plainStart.props.disabled, true, 'recoverable 时即使 ok=true 也禁安装')
  // 安全模式：预检通过后切换到安全模式，仍不能开始
  const safe = mountDialog({ recovery: RECOVERABLE, safeModeUpgradeAvailable: true })
  safe.requests[0].resolve({ ...PASS_REPORT, recovery: { ...RECOVERABLE } })
  await flush()
  const switchInput = safe.commit().find((n) => n.type === 'input' && n.props.type === 'checkbox')
  assert.ok(switchInput, '应显示安全模式开关')
  switchInput.props.onChange({ target: { checked: true } })
  safe.commit()
  safe.requests[1].resolve({ ...PASS_REPORT, ok: true, safeMode: { available: true, fingerprint: 'fp' }, recovery: { ...RECOVERABLE } })
  await flush()
  const safeStart = safe.commit().find((n) => n.type === 'button' && n.children.includes('开始安装'))
  assert.equal(safeStart.props.disabled, true, '安全模式同样禁安装')
  // 已恢复后不再阻断
  assert.equal(recoveryBlocksInstall(RECOVERED), false)
})

test('可恢复预检报表携带的级别允许确认修复，诊断详情逐行展示', async () => {
  const dialog = mountDialog()
  dialog.requests[0].resolve({ ok: false, environmentOk: true, pluginSummary: { block: 0, warn: 0 }, safeMode: { available: false, candidates: [] }, recovery: RECOVERABLE })
  await flush()
  const text = textOf(dialog.commit())
  assert.match(text, /已切换到新版本但宿主未重启/)
})
