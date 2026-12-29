import { applyRunFrame } from './readout.js'
import { normalizeName } from '../editor-util.js'

// 一次性任务只有当前工作区的配置持有记录，不进入全局运行列表。
export const isOnceRunId = id => typeof id === 'string' && id.startsWith('ai-once:')

export function onceRecord(config, workspace) {
  const record = config?.onceRun
  return config?.ephemeral === true && isOnceRunId(config.configId) && record && record.workspace === workspace
    && record.runId === config.configId && record.configId === config.configId ? record : null
}

export function findOnce(state, id) {
  return onceRecord(state.configs.find(config => config.configId === id), state.loaded?.path)
}

export function applyOnceFrame(state, frame) {
  const record = findOnce(state, frame.runId)
  if (!record || record.runSeq !== frame.runSeq || (frame.workspace && frame.workspace !== record.workspace)) return state
  if (frame.kind === 'state' && frame.state === 'running' && record.state !== 'running') return state
  const [next] = applyRunFrame([record], frame)
  if (next === record) return state
  if (next) return {
    ...state,
    configs: state.configs.map(item => item.onceRun === record ? { ...item, onceRun: next } : item),
  }
  const configs = state.configs.filter(item => item.onceRun !== record)
  const groups = configs.some(item => item.ephemeral) ? state.groups : state.groups.filter(group => !group.ephemeral)
  return { ...state, configs, groups }
}

// /runs 的临时快照只替换临时项。同名的用户分组仍由原账本管理。
function replaceOnce(state, snapshot) {
  const configs = state.configs.filter(item => !item.ephemeral)
  const groups = state.groups.filter(group => !group.ephemeral)
  const tasks = snapshot.configs.filter(item => onceRecord(item, state.loaded.path))
  const names = new Set(groups.map(group => normalizeName(group.name)))
  const taskGroups = new Set(tasks.map(item => normalizeName(item.group)))
  const extra = snapshot.groups.filter(group => group.ephemeral && !names.has(normalizeName(group.name))
    && taskGroups.has(normalizeName(group.name)))
  return { ...state, configs: configs.concat(tasks), groups: groups.concat(extra) }
}

// 仅在请求期间记录状态变化；每个任务只保留最后一帧，不缓存日志正文。
export function createOnceReads() {
  const pending = new Set()
  let sequence = 0
  let applied = 0
  return {
    begin(workspaceId) {
      const read = { workspaceId, seq: ++sequence, frames: new Map() }
      pending.add(read)
      return read
    },
    cancel(read) { pending.delete(read) },
    note(frame) {
      for (const read of pending) read.frames.set(frame.runId, frame)
    },
    merge(read, current, next, snapshot) {
      pending.delete(read)
      if (!next.loaded || next.loaded.id !== read.workspaceId) return next
      if (read.seq < applied && current.loaded?.id === next.loaded.id && current.loaded.path === next.loaded.path) {
        return current === next ? current : replaceOnce(next, current)
      }
      if (snapshot?.workspace !== next.loaded.path || !Array.isArray(snapshot.configs) || !Array.isArray(snapshot.groups)) return next
      applied = read.seq
      let result = replaceOnce(next, snapshot)
      for (const frame of read.frames.values()) result = applyOnceFrame(result, frame)
      return result
    },
  }
}
