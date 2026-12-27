// session-driver:HostApiDriver 会话编排(设计 §4.3,生产实现唯一)。
// 发起 = 分组解析 + 新建/复用会话 + queue 投递;投递成功即终态(crontab 语义:看板只管触发,
// 执行状态归会话本身);pinned 串行准入、未绑定/丢失自愈、发起成功即写 RunRecord.sessionId。
// 变量折叠与掩码由 env 文本构造承担。

import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'

import { buildPromptText } from './env-text.mjs'
import { isSubagentHeader } from './job-fields.mjs'

const REBOUND_MESSAGE = '首次运行已创建并绑定会话'
const RECREATED_MESSAGE = '原会话丢失已重建'
const REJECTED_MESSAGE = '会话输入投递被拒绝'
const UNCONFIRMED_MESSAGE = '宿主未确认会话入队，请先核对目标会话，不自动重投'
const DELIVERED_MESSAGE = '已投递会话'
const CANCELLED_MESSAGE = '任务已删除或执行链已停止,取消投递'
const MODEL_UNAVAILABLE_PREFIX = '模型不可用'
const MODEL_UNSUPPORTED_MESSAGE = '宿主不支持指定模型，未投递；请改用“跟随会话”'
const MODEL_CONFLICT_MESSAGE = '模型冲突：会话正在运行或有待处理消息，未切换模型、未投递。请改用“跟随会话”或待会话空闲后手动运行。'

// 宿主入口(prompt 准入 / listSessions 读取)逐版本形态有差异:prompt 各版本均非可选链校验
// signal,listSessions 各版本为可选链;进程内调用无取消来源,统一传永不中止的信号,
// 宿主仅在入口读一次不保留,共享单例安全,宿主将来收紧为非可选链亦无需再改
const ADMISSION_SIGNAL = new AbortController().signal

// 短准入闸门(投递期互斥,不延伸到会话运行生命周期):键是任务/固定会话标识字符串,
// 存进程级集合,故跨热重载实例共享;不按控制器对象身份记——ctx.get 每次返回新的
// traceable 代理,按对象做键会让两个实例各自成键、互斥形同虚设。
const admissions = globalThis[Symbol.for('@mzzsfy/dsh-cron-board/session-admission-tails')] ??= new Map()

async function admit(key, action) {
  const previous = admissions.get(key)
  const { promise, resolve } = Promise.withResolvers()
  admissions.set(key, promise)
  try {
    if (previous) await previous
    return await action()
  } finally {
    if (admissions.get(key) === promise) admissions.delete(key)
    resolve()
  }
}

// pinned 自愈三态:未绑定过(首跑)/已绑定但会话丢失;两者都回写新绑定,仅文案不同
function recreatedMessage(recreated) {
  return recreated === 'unbound' ? REBOUND_MESSAGE : RECREATED_MESSAGE
}

// 分组解析(dsh-im workspaceId 同构):按任务 workdir 找已有分组,未命中建同名分组;
// registry 缺失或 workdir 不存在时降级为无分组,由调用方回落 cwd 路径
async function resolveWorkspaceId(registry, workdir, cancelled) {
  if (!registry || typeof registry.resolveByPath !== 'function' || typeof registry.createCanonical !== 'function') {
    return undefined
  }
  const existing = await registry.resolveByPath(workdir)
  if (existing) return existing.id
  const canonical = await realpath(workdir)
  if (cancelled()) return undefined
  const created = await registry.createCanonical(canonical)
  return created.id
}

// 模型标签(记录面):'provider/model' 或指定 effort 时 'provider/model(effort)'
function modelLabel(model) {
  return model.reasoningEffort ? model.provider + '/' + model.model + '(' + model.reasoningEffort + ')' : model.provider + '/' + model.model
}

// 官方同构:仅校验目标路由,不把宿主解析出的默认推理强度写成显式选择。
async function validateModelSelection(controller, llm, selection) {
  if (typeof controller.resolveAgent !== 'function' || typeof llm?.isModelInCatalog !== 'function'
    || typeof llm.resolveCallConfig !== 'function') return MODEL_UNSUPPORTED_MESSAGE
  const label = modelLabel(selection)
  try {
    if (!await llm.isModelInCatalog(selection.provider, selection.model)) return MODEL_UNAVAILABLE_PREFIX + ': 目录中没有 ' + label
    await llm.resolveCallConfig(selection)
  } catch (error) {
    return MODEL_UNAVAILABLE_PREFIX + ': ' + label + ' (' + String(error?.message || error) + ')'
  }
}

// 会话选择不是单条消息属性。检查与选择之间不能有 await，也不能调用会改写全局默认的 selectModel。
function installModel(agent, selection) {
  if (typeof agent?.model?.current !== 'function') return MODEL_UNSUPPORTED_MESSAGE
  const current = agent.model.current()
  if (current?.provider === selection.provider && current.model === selection.model
    && current.reasoningEffort === selection.reasoningEffort) return
  const inbox = agent.inbox
  if (agent.status !== 'idle' || inbox?.nextTurn?.length !== 0 || inbox?.nextStep?.length !== 0) return MODEL_CONFLICT_MESSAGE
  if (typeof agent.model.select !== 'function') return MODEL_UNSUPPORTED_MESSAGE
  agent.model.select(selection)
}

export function createSessionDriver({ getSessionController, getLlm, getWorkspaceRegistry, getAgents, getSessionQuery, getSessionPersistence, reportSessionMissing, logSystem }) {
  // 归档相关降级必须可见:旧宿主 logger 常无输出通道,直写 stderr 后才留痕
  const log = (line) => {
    process.stderr.write('[cron-board] ' + line + '\n')
    if (typeof logSystem === 'function') logSystem(line)
  }
  // 已回收的对象可能仍在内存。公共快照也涵盖尚未写入首条消息的新会话。
  async function pinnedHeader(sessionId) {
    const persistence = getSessionPersistence?.()
    if (persistence) {
      const snapshot = await persistence.stat(sessionId)
      if (snapshot === undefined) return undefined
      const header = snapshot?.header
      const live = getAgents?.()?.get?.(sessionId)?.session?.header
      if (header?.id !== sessionId || (live && (live.id !== sessionId || live.createdAt !== header.createdAt
        || isSubagentHeader(live) !== isSubagentHeader(header) || live.parentSession !== header.parentSession))) {
        throw new Error('持久化快照与目标会话身份不符')
      }
      return header
    }
    const live = getAgents?.()?.get?.(sessionId)?.session?.header
    if (live?.id === sessionId) return live
    const records = await getSessionQuery?.()?.listSessions?.(ADMISSION_SIGNAL)
    if (!Array.isArray(records)) throw new Error('会话查询不可用')
    return records.find(record => record?.header?.id === sessionId)?.header
  }

  // pinned 可用性:已删除(不在持久层)、已归档(从所有分组视图隐藏)或子 agent 会话
  // 均视为丢失,触发重建。任务自身开了 autoUnarchive 时,已归档会话先尝试取消归档再判定:
  // 归档只是可见性,取消归档后原会话可继续投递,不必重建导致上下文断裂
  async function pinnedUsable(sessionId, autoUnarchive, cancelled) {
    const header = await pinnedHeader(sessionId)
    if (cancelled() || !header || isSubagentHeader(header)) return false
    const registry = getWorkspaceRegistry ? getWorkspaceRegistry() : undefined
    const archivedIds = registry?.archivedSessionIds
    if (Array.isArray(archivedIds) && archivedIds.includes(sessionId)) {
      return unarchiveForDelivery(registry, sessionId, autoUnarchive)
    }
    return true
  }

  // 取消归档成功才继续投递:宿主可能没有该方法(旧版本)或写入失败,
  // 两种情况都退回「按丢失重建」,不让任务因归档状态而彻底停摆
  async function unarchiveForDelivery(registry, sessionId, autoUnarchive) {
    if (autoUnarchive !== true) return false
    if (typeof registry?.unarchiveSession !== 'function') {
      log('宿主未提供取消归档接口,已归档会话按丢失处理')
      return false
    }
    try {
      await registry.unarchiveSession(sessionId)
    } catch (error) {
      log('取消归档失败(' + sessionId + '): ' + String(error && error.message ? error.message : error))
      return false
    }
    const after = registry.archivedSessionIds
    if (!Array.isArray(after)) throw new Error('无法确认取消归档结果')
    return !after.includes(sessionId)
  }

  // 建会话请求:分组按 workdir 挂载(dsh-im 同构);执行预设非空才带字段,
  // 缺省时省略 agentPreset 由宿主解析当前默认
  async function createSession(sessionController, workdir, agentPreset, cancelled) {
    const payload = {}
    if (workdir) {
      const registry = getWorkspaceRegistry ? getWorkspaceRegistry() : undefined
      const workspaceId = await resolveWorkspaceId(registry, workdir, cancelled).catch(() => undefined)
      if (workspaceId) payload.workspaceId = workspaceId
      else payload.cwd = workdir
    }
    if (agentPreset) payload.agentPreset = agentPreset
    if (cancelled()) return null
    // 宿主 host 方法签名无默认参(create(request) 首行即读 request.workspaceId),
    // 进程内直调空载必须传空对象而非 undefined
    return sessionController.create(payload)
  }

  async function run(input) {
    const { job, readBinding } = input
    if (job.session?.mode !== 'pinned') return runAdmitted(input, job)
    // 先按任务交接新绑定,再按目标串行。全部调用遵守同一顺序,不交叉持锁。
    return admit('job:' + job.id, () => {
      const pinnedSessionId = readBinding ? readBinding() : job.session.pinnedSessionId
      const deliver = () => runAdmitted(input, { ...job, session: { ...job.session, pinnedSessionId } })
      return pinnedSessionId ? admit('session:' + pinnedSessionId, deliver) : deliver()
    })
  }

  async function runAdmitted({ env, mask, updateRecord, updateBinding, isCancelled, readBinding }, job) {
    const session = job.session || {}
    const isPinned = session.mode === 'pinned'
    const cancelled = () => isCancelled?.() || (isPinned && readBinding && readBinding() !== session.pinnedSessionId)
    const aborted = () => ({ status: 'cancelled', message: isCancelled?.() ? CANCELLED_MESSAGE : '固定目标已变更，取消本次投递' })
    if (cancelled()) return aborted()
    const sessionController = getSessionController ? getSessionController() : undefined
    if (!sessionController) {
      // 定时触发落到无服务宿主时补一次系统告警(手动运行同源,不重复实现)
      if (typeof reportSessionMissing === 'function') reportSessionMissing()
      return { status: 'fail', message: '会话服务不可用' }
    }
    let sessionId = isPinned ? session.pinnedSessionId : null
    let recreated = false

    if (isPinned) {
      if (!sessionId) {
        recreated = 'unbound'
      } else {
        try {
          if (!(await pinnedUsable(sessionId, session.autoUnarchive, cancelled))) recreated = 'lost'
          if (cancelled()) return aborted()
        } catch (error) {
          return { status: 'fail', message: '无法核实固定会话状态，保留原绑定，未投递：' + String(error?.message || error), sessionId }
        }
      }
    }

    // 模型指定面:任务显式配置才走,校验在建会话前(失败不残留新会话);
    // 未指定零动作,行为与未提供该设置的版本一致
    let model
    if (session.model && session.model.provider && session.model.model) {
      const error = await validateModelSelection(sessionController, getLlm?.(), session.model)
      if (error) return { status: 'fail', message: error }
      model = modelLabel(session.model)
    }

    if (recreated || !isPinned) {
      if (cancelled()) return aborted()
      const created = await createSession(sessionController, job.workdir, session.agentPreset, cancelled)
      if (created === null) return aborted()
      sessionId = created.sessionId
    }

    // 校验模型或恢复冷代理的等待期间，用户可能已经改绑、停止或重新归档。
    function interruption() {
      if (cancelled()) return { ...aborted(), sessionId }
      try {
        if (getWorkspaceRegistry?.()?.archivedSessionIds?.includes(sessionId)) {
          return { status: 'fail', message: '目标会话已在投递期间归档，未投递', sessionId }
        }
      } catch {
        return { status: 'fail', message: '无法核实目标会话归档状态，未投递', sessionId }
      }
    }
    if (model) {
      try {
        const before = interruption()
        if (before) return before
        const result = await sessionController.resolveAgent(sessionId)
        if (isPinned && !recreated && getSessionPersistence?.() && !await pinnedHeader(sessionId)) {
          return { status: 'fail', message: '目标会话已在投递期间删除，未投递', sessionId }
        }
        const after = interruption()
        if (after) return after
        if (result.error) throw result.error
        const message = installModel(result.agent, session.model)
        if (message) return { status: 'fail', message, sessionId }
      } catch (error) {
        // 宿主安装面异常(会话被写句柄占用、投影未注册等)在投递前收敛为可读 fail
        return { status: 'fail', message: MODEL_UNAVAILABLE_PREFIX + ':模型安装失败(' + String(error && error.message || error) + ')', sessionId }
      }
    }

    // 删除/停止可能发生在建会话或模型安装之后:投递前最后自检,不再向宿主送 prompt
    const stopped = interruption()
    if (stopped) return stopped
    const request = {
      requestId: randomUUID(),
      sessionId,
      mode: 'queue',
      content: [{ type: 'text', text: buildPromptText({ prompt: job.prompt || '', env, mask }) }],
    }
    let submission
    try {
      submission = await sessionController.prompt(request, ADMISSION_SIGNAL)
    } catch (error) {
      return { status: 'fail', message: UNCONFIRMED_MESSAGE + ': ' + String(error?.message || error), sessionId }
    }
    if (submission?.accepted !== true) {
      return { status: 'fail', message: submission?.accepted === false ? REJECTED_MESSAGE : UNCONFIRMED_MESSAGE, sessionId }
    }
    // 新绑定必须在准入锁释放前可见,终态记录可随后独立落定。
    let message = recreated ? recreatedMessage(recreated) : DELIVERED_MESSAGE
    if (recreated && updateBinding) {
      try {
        if (await updateBinding(sessionId, session.pinnedSessionId) === false) message = '已投递会话，任务已变更，未替换当前绑定'
      } catch (error) {
        message = '已投递会话，但固定会话绑定保存失败'
        log(message + ' job=' + job.id + ' session=' + sessionId + ': ' + String(error?.message || error))
      }
    }
    if (updateRecord) {
      try {
        await updateRecord({ sessionId })
      } catch (error) {
        log('已投递会话，会话标识写入失败 session=' + sessionId + ': ' + String(error?.message || error))
      }
    }
    // 投递即终态:运行记录反映触发结果,执行进展在会话内查看
    return {
      status: 'success',
      sessionId,
      ...(model ? { model } : {}),
      message,
      ...(recreated ? { pinnedNewId: sessionId } : {}),
    }
  }

  return {
    run,
  }
}
