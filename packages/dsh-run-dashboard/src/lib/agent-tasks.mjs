// AI 工具任务:配置默认分组与 exec 一次性任务的进程内快照。
// byAi 是 AI 新建配置未指定分组时写入的分组;byAiOnce 只存在当前宿主进程,
// 不写任务文件、账本或运行记录,重启宿主后不恢复。

import { resolve } from 'node:path'

import { withGroupMetadata } from './ledger.mjs'

export const AI_GROUP = 'byAi'
export const AI_ONCE_GROUP = 'byAiOnce'
export const ONCE_TASK_LABEL_LIMIT = 80

const workspaceKeyOf = (workspace) => resolve(String(workspace ?? ''))

export function onceTaskLabelOf({ command, args }) {
  const text = [command, ...(args ?? [])].join(' ').trim()
  return text.length <= ONCE_TASK_LABEL_LIMIT
    ? text
    : `${text.slice(0, ONCE_TASK_LABEL_LIMIT - 1)}…`
}

export function createOnceTaskStore() {
  const byWorkspace = new Map()
  return {
    listOf(workspace) {
      return [...(byWorkspace.get(workspaceKeyOf(workspace)) ?? [])]
    },
    add(workspace, task) {
      const key = workspaceKeyOf(workspace)
      byWorkspace.set(key, [...(byWorkspace.get(key) ?? []), task])
      return task
    },
    remove(workspace, configId) {
      const key = workspaceKeyOf(workspace)
      const next = (byWorkspace.get(key) ?? []).filter((task) => task.configId !== configId)
      if (next.length === 0) byWorkspace.delete(key)
      else byWorkspace.set(key, next)
    },
    overlay(workspace, configs, groups) {
      const tasks = byWorkspace.get(workspaceKeyOf(workspace)) ?? []
      if (tasks.length === 0) return { configs: configs ?? [], groups: groups ?? [] }
      return {
        configs: [...(configs ?? []), ...tasks],
        groups: withGroupMetadata(groups ?? [], AI_ONCE_GROUP, { ephemeral: true }),
      }
    },
    clear() {
      byWorkspace.clear()
    },
  }
}
