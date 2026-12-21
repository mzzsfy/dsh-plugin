// 任务文件缺失的列表恢复入口：能从真实面板进入二次确认，取消不写盘，确认才重建。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'

import {
  WS_A,
  SESSION_A,
  config,
  loadPlugin,
  sessionsState,
  workspacesState,
} from './helpers/panel-harness.mjs'

const missingScan = {
  ok: false,
  code: 'config/corrupted',
  reason: 'tasks-file-missing',
  detail: `${WS_A.path}/.vscode/tasks.json`,
  workspace: WS_A.path,
  tasksPath: `${WS_A.path}/.vscode/tasks.json`,
  supplementPath: `${WS_A.path}/.vscode/dsh-tasks.json`,
}

const healthyScan = {
  ok: true,
  workspace: WS_A.path,
  revision: 1,
  configs: [config('c1', 1000)],
  groups: [],
  runs: [],
  notes: [],
  unownedTasks: [],
}

const openMissing = async (t) => {
  const posts = []
  let mode = 'healthy'
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A),
    routes: ({ path, method, body }) => {
      if (path === '/scan') return mode === 'missing' ? missingScan : healthyScan
      if (path === '/runs') return { ok: true, runs: [] }
      if (path === '/tasks/rebuild' && method === 'POST') {
        posts.push(body)
        return { ok: true }
      }
      return { ok: true }
    },
  })
  t.after(() => plugin.dispose())
  // 首次目标读取必须真实完成：球展开后首次目标扫描落成已加载工作区
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.Refresh(8)
  const panel = plugin.document.querySelector('.rd-float-panel')
  assert.ok(panel !== null, '面板已展开')
  assert.ok(plugin.pageSession.state.loaded !== null, '首次目标读取必须已完成')
  assert.equal(plugin.document.querySelector('[data-role="read-failure"]'), null, '健康读取不显示读取失败')
  // 已加载工作区后切到真实缺任务响应（detail 带路径），由面板重新加载真实挂接错误态
  mode = 'missing'
  const reload = panel.querySelector('[data-role="reload"]')
  assert.ok(reload !== null, '面板有重新加载入口')
  await plugin.click(reload)
  await plugin.Refresh(8)
  const failure = plugin.document.querySelector('[data-role="read-failure"]')
  assert.ok(failure !== null, '缺任务读取失败提示可见')
  assert.equal(failure.getAttribute('data-kind'), 'config-corrupted')
  const actions = [...failure.querySelectorAll('[data-role="read-failure-action"]')].map((node) => node.getAttribute('data-action'))
  assert.deepEqual(actions, ['retry', 'rebuild-tasks', 'open-dir'], '缺任务保留镜像配置并给出三动作')
  const button = failure.querySelector('[data-action="rebuild-tasks"]')
  assert.ok(button !== null, '任务缺失的恢复入口必须可见')
  assert.equal(button.disabled, false)
  return { plugin, button, posts }
}

test('ACC-STORE-35 列表按钮先二次确认，取消不调用任务重建接口', async (t) => {
  const { plugin, button, posts } = await openMissing(t)
  const previous = plugin.document.querySelector('[role="alertdialog"]')
  assert.equal(previous, null)
  await plugin.click(button)
  await plugin.Refresh(8)
  const dialog = plugin.document.querySelector('[role="alertdialog"]')
  assert.ok(dialog !== null, '重建入口必须先征求意见，不得点击即写盘')
  assert.match(dialog.textContent ?? '', /用户任务无法恢复/)
  await plugin.click(dialog.querySelector('[data-role="confirm-cancel"]'))
  assert.equal(posts.length, 0, '取消不触发重建')
})

test('ACC-STORE-35 列表按钮确认后携 confirm=true 重建并重新读取', async (t) => {
  const { plugin, button, posts } = await openMissing(t)
  const scansBefore = plugin.calls.filter((call) => call.path === '/scan').length
  await plugin.click(button)
  await plugin.Refresh(8)
  const ok = plugin.document.querySelector('[role="alertdialog"] [data-role="confirm-ok"]')
  assert.ok(ok !== null, '用户可确认任务重建')
  await plugin.click(ok)
  await plugin.Refresh(4)
  assert.equal(posts.length, 1, '确认一次发一个重建请求')
  const payload = typeof posts[0] === 'string' ? JSON.parse(posts[0]) : posts[0]
  assert.deepEqual(payload, { confirm: true }, '重建必须由确认载荷许可')
  assert.ok(plugin.calls.filter((call) => call.path === '/scan').length > scansBefore, '成功后重新读取配置')
  assert.equal(plugin.document.querySelector('[role="alertdialog"]'), null, '确认提交后确认框关闭')
})

test('ACC-STORE-35 重建进行中再次确认，不重复发出写盘请求', async (t) => {
  const posts = []
  let mode = 'healthy'
  const hold = Promise.withResolvers()
  const plugin = await loadPlugin({
    sessions: sessionsState(SESSION_A),
    workspaces: workspacesState(WS_A),
    routes: async ({ path, method, body }) => {
      if (path === '/scan') return mode === 'missing' ? missingScan : healthyScan
      if (path === '/runs') return { ok: true, runs: [] }
      if (path === '/tasks/rebuild' && method === 'POST') {
        posts.push(body)
        await hold.promise
        return { ok: true }
      }
      return { ok: true }
    },
  })
  t.after(async () => { hold.resolve(); await plugin.dispose() })
  await plugin.click(plugin.document.querySelector('.rd-ball'))
  await plugin.Refresh(8)
  const panel = plugin.document.querySelector('.rd-float-panel')
  assert.ok(panel !== null)
  assert.ok(plugin.pageSession.state.loaded !== null)
  mode = 'missing'
  await plugin.click(panel.querySelector('[data-role="reload"]'))
  await plugin.Refresh(8)
  await plugin.click(plugin.document.querySelector('[data-action="rebuild-tasks"]'))
  await plugin.Refresh(8)
  const ok = plugin.document.querySelector('[role="alertdialog"] [data-role="confirm-ok"]')
  assert.ok(ok !== null)
  const original = plugin.document.querySelector('[role="alertdialog"]')
  const originalOk = original.querySelector('[data-role="confirm-ok"]')
  await plugin.click(ok)
  assert.equal(posts.length, 1, '首次确认已经发出重建请求')
  // 重建未返回时，React 用新界面替换原节点，仍持有节点的指针手势可再次调用旧确认操作。
  const result = await React.act(async () => {
    await plugin.Refresh(8)
    originalOk.click()
  })
  assert.equal(result, undefined)
  assert.equal(posts.length, 1, '首次重建尚未完成，原确认按钮不能再次写盘')
})
