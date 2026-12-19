// 启动前任务(UI-03)的纯模型:hooks 校验与扁平执行计划。
// 契约:.work/run-dashboard-reference/idea-targets/sdk-profiles.md(启动前只提供三种操作)、ui.md UI-03。
// 不执行命令、不拉起进程:这里只产出有序步骤,执行、超时默认值与取消归执行器。
// hooks 存在时旧字段(build/beforeRun)一律忽略;未设置时按旧字段转换,空字符串脚本步骤保留。

import { resolveProfileRun, resolveSdkCommand } from './sdk-profile.js'
import { validateBuildShape } from '../lib/prepare.mjs'

const HOOK_KINDS = Object.freeze(['build', 'reference', 'script'])

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const fail = (field, reason) => ({ ok: false, field, reason })
const failWith = (field, reason, detail) => ({ ok: false, field, reason, detail })
const chainTextOf = (chain) => chain.join(' → ')
const commandMissing = (command) => typeof command !== 'string' || command.trim() === ''
const cwdOf = (config) => config.options?.cwd

/**
 * 校验 hooks 数组的形状。通过返回 {ok:true};失败返回 {ok:false,field,reason},field 定位到 hooks[i] 及其子字段。
 * 只判形状不查工作区:引用是否存在、构建能力是否具备,归 planHooks。
 */
export function validateHooks(hooks) {
  if (!Array.isArray(hooks)) return fail('hooks', 'shape')
  let buildSeen = false
  for (const [index, item] of hooks.entries()) {
    const at = `hooks[${index}]`
    if (!isObject(item)) return fail(at, 'shape')
    if (!HOOK_KINDS.includes(item.kind)) return fail(`${at}.kind`, 'unknown-kind')
    if (item.kind === 'build') {
      // 构建最多一次:第二次出现就地定位
      if (buildSeen) return fail(at, 'duplicate-build')
      buildSeen = true
    }
    if (item.kind === 'reference') {
      if (typeof item.configId !== 'string') return fail(`${at}.configId`, 'shape')
      if (item.configId === '') return fail(`${at}.configId`, 'empty')
    }
    if (item.kind === 'script' && Object.hasOwn(item, 'file')) {
      if (Object.hasOwn(item, 'command')) return fail(`${at}.command`, 'ambiguous-script')
      for (const key of ['file', 'interpreter']) {
        if (commandMissing(item[key]) || /[\r\n\0]/.test(item[key])) return fail(`${at}.${key}`, 'shape')
      }
      for (const key of ['interpreterArgs', 'args']) {
        const values = item[key]
        if (values !== undefined && (!Array.isArray(values) || values.some(value => typeof value !== 'string' || value.includes('\0')))) return fail(`${at}.${key}`, 'shape')
      }
    } else if (item.kind === 'script' && typeof item.command !== 'string') return fail(`${at}.command`, 'shape')
  }
  return { ok: true }
}

/**
 * 展开一次启动的完整准备计划。
 * config 为当前运行配置,configs 为工作区全部配置,settings 为全局设置(含 sdkProfiles)。
 * 成功返回 {ok:true,steps}:扁平有序,每步 {kind:'build'|'reference'|'script',config,command,args,cwd,timeoutMs},
 * config 是该步所属配置;引用项先展开其自身准备,再接它的主命令(经 resolveProfileRun 解析)。
 * 失败返回 {ok:false,field,reason,detail},detail 为引用链(configId 以 → 相连)。
 */
export function planHooks(config, configs, settings) {
  if (!isObject(config)) return failWith('config', 'shape', '')
  const list = Array.isArray(configs) ? configs : []
  const ctx = {
    configs: list,
    settings: isObject(settings) ? settings : {},
    expansions: 0,
    // 同链循环由引用链拦截;这里拦的是菱形引用的路径数膨胀
    cap: list.length ** 2,
  }
  return planOf(config, ctx, [typeof config.configId === 'string' ? config.configId : ''])
}

// 单个配置的准备步骤;chain 是当前展开路径上的 configId,供循环判定与链路呈现
function planOf(config, ctx, chain) {
  if (Array.isArray(config.hooks)) {
    const shape = validateHooks(config.hooks)
    if (shape.ok === false) return { ...shape, detail: chainTextOf(chain) }
    const steps = []
    for (const [index, item] of config.hooks.entries()) {
      const planned = stepsOfHook(item, index, config, ctx, chain)
      if (planned.ok === false) return planned
      steps.push(...planned.steps)
    }
    return { ok: true, steps }
  }
  return planLegacy(config, ctx, chain)
}

// 旧字段转换:build 一步在前,beforeRun 每个字符串一条脚本步骤(与编辑器 hooksOfDraft 同一优先级)
function planLegacy(config, ctx, chain) {
  const steps = []
  if (config.build !== undefined && config.build !== null) {
    const shape = validateBuildShape(config.build)
    if (shape.ok === false) return failWith(shape.field, 'shape-invalid', chainTextOf(chain))
    steps.push(stepOf(config, 'build', config.build.command, config.build.args, config.build.cwd ?? cwdOf(config), config.build.timeoutMs))
  }
  const beforeRun = Array.isArray(config.beforeRun) ? config.beforeRun : []
  for (const [index, line] of beforeRun.entries()) {
    // 执行器把每一项都当命令行送进目标:非字符串在计划期就拒绝,不留给执行期出垃圾
    if (typeof line !== 'string') return failWith(`beforeRun[${index}]`, 'shape', chainTextOf(chain))
    steps.push(stepOf(config, 'script', line, [], cwdOf(config), undefined))
  }
  return { ok: true, steps }
}

function stepsOfHook(item, index, config, ctx, chain) {
  const at = `hooks[${index}]`
  if (item.kind === 'script' && item.file) {
    const args = [...(item.interpreterArgs ?? []), item.file, ...(item.args ?? [])]
    return { ok: true, steps: [{ ...stepOf(config, 'script', item.interpreter, args, cwdOf(config), undefined), fileScript: true }] }
  }
  if (item.kind === 'script') return { ok: true, steps: [stepOf(config, 'script', item.command, [], cwdOf(config), undefined)] }
  if (item.kind === 'build') return buildStepsOf(at, config, ctx, chain)
  return referenceStepsOf(item, at, config, ctx, chain)
}

// 构建一步:优先用配置自带的显式构建设置,否则解析当前 SDK profile 的编译命令
function buildStepsOf(at, config, ctx, chain) {
  if (config.build !== undefined && config.build !== null) {
    const shape = validateBuildShape(config.build)
    if (shape.ok === false) return failWith(shape.field, 'shape-invalid', chainTextOf(chain))
    return { ok: true, steps: [stepOf(config, 'build', config.build.command, config.build.args, config.build.cwd ?? cwdOf(config), config.build.timeoutMs)] }
  }
  if (!config.sdkProfileId) return failWith(at, 'build-unavailable', chainTextOf(chain))
  const profile = ctx.settings.sdkProfiles?.find((candidate) => candidate.id === config.sdkProfileId)
  if (!profile) return failWith('sdkProfileId', 'sdk-profile-not-found', chainTextOf(chain))
  if (profile.build === undefined || profile.build === null) return failWith(at, 'build-unavailable', chainTextOf(chain))
  const resolved = resolveSdkCommand(profile, 'build', config.sdkValues ?? {})
  if (resolved.ok === false) return { ...resolved, detail: chainTextOf(chain) }
  return { ok: true, steps: [stepOf(config, 'build', resolved.command, resolved.args, cwdOf(config), undefined)] }
}

// 引用展开:被引用配置先跑完它自己的准备,再接它的主命令;它自己的目标与 SDK 归执行器按 config 解析
function referenceStepsOf(item, at, config, ctx, chain) {
  const target = ctx.configs.find((candidate) => candidate?.configId === item.configId)
  if (target === undefined) return failWith(`${at}.configId`, 'reference-missing', chainTextOf([...chain, item.configId]))
  if (chain.includes(item.configId)) return failWith(`${at}.configId`, 'reference-cycle', chainTextOf([...chain, item.configId]))
  ctx.expansions += 1
  if (ctx.expansions > ctx.cap) return failWith(`${at}.configId`, 'expansion-exceeded', chainTextOf(chain))
  const nested = planOf(target, ctx, [...chain, item.configId])
  if (nested.ok === false) return nested
  const run = resolveProfileRun(target, ctx.settings)
  if (run.ok === false) return { ...run, detail: chainTextOf([...chain, item.configId]) }
  if (commandMissing(run.config.command)) return failWith('command', 'command-missing', chainTextOf([...chain, item.configId]))
  return { ok: true, steps: [...nested.steps, stepOf(target, 'reference', run.config.command, run.config.args, cwdOf(target), undefined)] }
}

const stepOf = (config, kind, command, args, cwd, timeoutMs) => ({
  kind,
  config,
  command,
  args: [...(args ?? [])],
  cwd,
  timeoutMs,
})
