// 定价规则持久化:usage_pricing 域单表单行。规则表属于插件自有数据,不进
// profile 配置槽位——逐条规则的嵌套结构在 YAML 里会把整节配置撑散。
// 读同步取内存快照;写串行在域写链上,revision 每次整表替换自增。
// 打开失败只降级(定价能力缺席),不拖垮采集与面板。

import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

import { CURRENCIES, GLOBAL_DEFAULT_MODEL, UNIT_PER_MILLION, expressionSetKey, isTwoSegmentModel, completePricingRules } from './pricing.js'

const DOMAIN_NAME = 'usage_pricing'
const TABLE_RULES = 'rules'
const ROW_KEY = 'current'

// 读写共用校验，存量数据允许省略旧版可选字段。先验证再去重，避免把坏行丢成空表。
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const monthDay = z.int().min(1).max(31)
const condition = z.union([
  z.object({ kind: z.literal('dailyWindow'), from: time, to: time }),
  z.object({ kind: z.literal('weekdays'), days: z.array(z.int().min(0).max(6)) }),
  z.object({ kind: z.literal('monthDays'), from: monthDay, to: monthDay }),
  z.object({ kind: z.literal('dateRange'), from: z.iso.date(), to: z.iso.date() }).refine(({ from, to }) => from <= to),
])
const amount = z.number().nonnegative()
const expression = z.string().refine(isTwoSegmentModel)
// 拓展表达式与主表达式共用一条规则:同类表达式不能重复,全局兜底只能作主表达式
const ruleFields = {
  model: z.string().refine(isTwoSegmentModel),
  extraModels: z.array(expression)
    .refine((values) => new Set(values).size === values.length)
    .refine((values) => !values.includes(GLOBAL_DEFAULT_MODEL))
    .optional(),
  unit: z.literal(UNIT_PER_MILLION).optional(),
  currency: z.enum(CURRENCIES).nullable(),
  price: z.object({ input: amount, output: amount, cacheRead: amount, cacheWrite: amount }),
  conditions: z.array(condition),
}
const validateRuleExpressions = (rule) => (rule.extraModels ?? []).every((value) => value !== rule.model)
  && (rule.model !== GLOBAL_DEFAULT_MODEL || !(rule.extraModels?.length))
const ruleSchema = z.object(ruleFields).refine(validateRuleExpressions)
// 同一表达式只能属于一个表达式集合;同集合的多层规则(条件不同)仍共享表达式
const uniqueExpressionOwners = (rules) => {
  const owners = new Map()
  for (const rule of rules) {
    const owner = expressionSetKey(rule)
    for (const expression of [rule.model, ...(Array.isArray(rule.extraModels) ? rule.extraModels : [])]) {
      if (typeof expression !== 'string') continue
      const previous = owners.get(expression)
      if (previous !== undefined && previous !== owner) return false
      owners.set(expression, owner)
    }
  }
  return true
}
const singleCurrency = rules => new Set(rules.map(rule => rule.currency).filter(Boolean)).size <= 1
export const pricingRulesSchema = z.array(ruleSchema).refine(uniqueExpressionOwners).refine(singleCurrency)
const storedRulesSchema = z.array(z.object(ruleFields).partial({ currency: true }).extend({
  conditions: ruleFields.conditions.nullish(),
}).refine(validateRuleExpressions)).refine(uniqueExpressionOwners).refine(singleCurrency)

// 域只约束容器，可读的坏表仍允许用户主动重置。
export const pricingDomain = defineDomain({
  name: DOMAIN_NAME,
  version: 1,
  tables: {
    [TABLE_RULES]: domainTable(z.object({
      rules: z.array(z.unknown()),
      revision: z.number().default(0),
      updatedAt: z.number().default(0),
    })),
  },
})

const EMPTY_RECORD = Object.freeze({ rules: Object.freeze([]), revision: 0, updatedAt: 0 })

const normalizeRecord = (record) => {
  storedRulesSchema.parse(record.rules)
  return { ...record, rules: completePricingRules(record.rules) }
}

export class PricingStore {
  constructor(facility, options = {}) {
    this.now = options.now ?? Date.now
    this.table = undefined
    this.record = EMPTY_RECORD
    this.invalid = false
    this.persisted = false
    this.openError = undefined
    // 域打开完成才允许写读走持久层;降级态恒 false
    this.opened = false
    // 写链:replace/importLegacy 串行,保证 revision 单调且不丢写
    this.chain = Promise.resolve()
    // ready 永远 resolve(打开失败转降级),逃逸拒绝会拖垮宿主
    this.ready = this.initialize(facility).catch((err) => {
      this.openError = err
    })
  }

  async initialize(facility) {
    const domain = await facility.open(pricingDomain)
    this.table = domain.table(TABLE_RULES)
    const stored = this.table.get(ROW_KEY)
    this.persisted = stored !== undefined
    try {
      this.record = normalizeRecord(stored ?? EMPTY_RECORD)
    } catch (error) {
      if (!(error instanceof z.ZodError)) throw error
      this.invalid = true
      this.record = { ...stored, rules: [] }
    }
    this.opened = true
  }

  get degradation() {
    return this.openError
  }

  async readyPromise() {
    await this.ready
  }

  // 只读快照:域未就绪时为空表,调用方按 active 判断是否挂费用
  rules() {
    return this.record.rules
  }

  revision() {
    return this.record.revision
  }

  // 是否已有任何写入(迁移据此判断要不要导入存量配置)
  hasRecord() {
    return this.persisted
  }

  degradedError() {
    const detail = this.openError instanceof Error ? this.openError.message : String(this.openError)
    return new Error(`pricing store degraded (domain unavailable: ${detail})`)
  }

  // 整表替换:先落盘再更新内存快照,失败保持旧值
  async save(rules) {
    const next = normalizeRecord({ rules, revision: this.record.revision + 1, updatedAt: this.now() })
    await this.table.put(ROW_KEY, next)
    this.record = next
    this.invalid = false
    this.persisted = true
    return next.rules
  }

  replace(rules) {
    return this.enqueue(() => this.save(rules))
  }

  // 一次性导入存量 profile 规则:域内已有记录时不覆盖(用户可能已在新编辑器改过)
  importLegacy(rules) {
    return this.enqueue(async () => {
      if (this.hasRecord()) return false
      await this.save(rules)
      return true
    })
  }

  enqueue(write) {
    const run = this.chain.then(async () => {
      await this.ready
      // 降级态下写一律失败,读侧由 active 关掉
      if (this.openError !== undefined) throw this.degradedError()
      return write()
    })
    this.chain = run.then(() => {}, () => {})
    return run
  }
}

const SHARED_STORE_KEY = '__dshUsageDashPricingStores'

// 单例按 facility 关联:热重载换 facility 后旧实例不该泄漏给新一代;
// 降级实例一律重建(与 usage 桶 store 同口径)
export function sharedPricingStore(facility, options = {}) {
  const cacheable = (typeof facility === 'object' && facility !== null) || typeof facility === 'function'
  const existing = cacheable ? globalThis[SHARED_STORE_KEY]?.get?.(facility) : undefined
  if (existing && existing.degradation === undefined) return existing
  const store = new PricingStore(facility, options)
  if (cacheable) (globalThis[SHARED_STORE_KEY] ??= new WeakMap()).set(facility, store)
  return store
}

export function __resetSharedPricingStoreForTests() {
  delete globalThis[SHARED_STORE_KEY]
}
