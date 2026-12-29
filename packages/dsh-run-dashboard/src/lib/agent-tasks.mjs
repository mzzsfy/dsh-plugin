// AI 工具任务:配置默认分组与 exec 一次性任务的进程内快照。
// 临时命令不写任务文件、账本或运行记录，独立的原始日志只保留到清理或宿主重启。

import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import { withGroupMetadata } from './ledger.mjs'
import { createRecord, isClearable, recordSummary } from './record.mjs'

export const AI_GROUP = 'by-ai'
export const AI_ONCE_GROUP = 'by-ai-once'
export const ONCE_TASK_LABEL_LIMIT = 80

const workspaceKeyOf = (workspace) => resolve(String(workspace ?? ''))

export function onceTaskLabelOf({ command, args }) {
  const text = [command, ...(args ?? [])].join(' ').trim()
  return text.length <= ONCE_TASK_LABEL_LIMIT
    ? text
    : `${text.slice(0, ONCE_TASK_LABEL_LIMIT - 1)}…`
}

export function createOnceTaskStore({ files, frames, events, onRemove, onTruncate, logger }) {
  const tasks = new Map()
  let sequence = 0

  async function remove(runId, reason) {
    const task = tasks.get(runId)
    if (!task) return
    await task.removeFile()
    if (tasks.delete(runId)) onRemove(runId, reason)
  }

  async function prepare(workspace, { command, args, options }) {
    const id = randomUUID()
    // 冒号不属于持久配置的合法字符；旧页面的操作不能命中重启后同序号的任务。
    const runId = `ai-once:${id}`
    const { file, writer, remove: removeFile, openReader, identity } = await files.open(id, (size, handle) => onTruncate?.(runId, size, handle))
    const label = onceTaskLabelOf({ command, args })
    const record = {
      ...createRecord({ workspace, runId, configId: runId }),
      state: 'running', cleared: true, queued: false, logPath: file, ephemeral: true, openReader,
    }
    const config = {
      configId: runId, label, taskLabel: label, command, args, options: { cwd: options.cwd ?? null },
      targetId: null, group: AI_ONCE_GROUP, order: ++sequence, hidden: false, hooks: [],
      runnable: false, reason: 'once-only', ephemeral: true,
    }
    const changed = () => {
      frames.state(record)
      events?.emit('record-changed', runId)
    }
    return {
      runId,
      start() {
        record.startedAt = new Date().toISOString()
        tasks.set(runId, { config, record, removeFile, writer })
        frames.clearPoint(runId, record.runSeq, file)
        frames.cursorOf(runId).setIdentity(identity)
        changed()
      },
      transition(state) {
        if (!tasks.has(runId)) return
        record.state = state
        changed()
      },
      async write(buffer) {
        if (!tasks.has(runId)) return
        const written = await writer.write(buffer)
        if (!tasks.has(runId) || writer.stale()) return
        if (written.recovery) {
          const { hole, status } = written.recovery
          frames.advance(runId, hole.holeEndByte)
          Object.assign(record, status)
          frames.recovery(record, hole)
        }
        if (written.byteEnd > written.byteStart) {
          if (!written.ok) buffer = buffer.subarray(0, written.byteEnd - written.byteStart)
          frames.output(runId, record.runSeq, { startByte: written.byteStart, endByte: written.byteEnd, buffer, identity })
          events?.emit('output', runId, { byteStart: written.byteStart, buffer, runSeq: record.runSeq, main: true })
        }
        if (!written.ok) {
          const status = writer.state()
          const changed = !record.logWriteFailed || record.logWriteFailedReason !== status.logWriteFailedReason
          Object.assign(record, status)
          if (changed) frames.state(record)
        }
      },
      async finish(result) {
        await writer.close()
        if (!tasks.has(runId)) {
          await removeFile().catch(error => logger?.warn?.(`清理未启动的临时日志失败: ${error.message}`))
          return
        }
        record.exitCode = result?.exitCode ?? null
        record.state = result?.cancelled ? 'stopped'
          : result?.ok && !result.timedOut && result.exitCode === 0 ? 'exited' : 'failed-exit'
        if (!result?.ok && !result?.cancelled) {
          try {
            await remove(runId, 'cancelled')
            return
          } catch (error) {
            logger?.warn?.(`临时日志清理失败，保留任务供重试: ${error.message}`)
          }
        }
        changed()
      },
    }
  }

  return {
    prepare,
    byRunId: runId => tasks.get(runId)?.record ?? null,
    writerOf: runId => tasks.get(runId)?.writer,
    unconfirmed(workspace) {
      const rows = []
      for (const { record } of tasks.values()) {
        if (record.state === 'stop-unconfirmed-live' && record.workspace === workspace) {
          rows.push(recordSummary(record, { logPath: record.logPath }))
        }
      }
      return rows
    },
    async clear(runId) {
      const { record } = tasks.get(runId)
      if (!isClearable(record.state)) return { ok: false, code: 'run/clear-rejected', reason: 'not-clearable', state: record.state }
      try {
        await remove(runId, 'cleared')
        return { ok: true, runId }
      } catch (error) {
        return { ok: false, code: 'internal', reason: 'log-remove-failed', detail: error.message }
      }
    },
    overlay(workspace, configs = [], groups = []) {
      const key = workspaceKeyOf(workspace)
      const rows = []
      for (const { config, record } of tasks.values()) {
        if (workspaceKeyOf(record.workspace) !== key) continue
        rows.push({ ...config, onceRun: recordSummary(record, { logPath: record.logPath }) })
      }
      if (!rows.length) return { configs, groups }
      return {
        configs: [...configs, ...rows],
        groups: withGroupMetadata(groups, AI_ONCE_GROUP, { ephemeral: true }),
      }
    },
    close() {
      for (const runId of tasks.keys()) frames.forget(runId)
      tasks.clear()
      return files.close()
    },
  }
}
