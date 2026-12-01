import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isSafeModeProtectedPlugin } from './plugin-compat.mjs'

export async function planColdSelection(profileDir, inventory, whitelist, { explicit = false } = {}) {
  if (!Array.isArray(inventory)) throw new Error('无法核验插件清单')
  const path = join(profileDir, 'package.json')
  const metadata = await lstat(path)
  if (!metadata.isFile() || metadata.nlink !== 1) throw new Error('profile 清单不是独立的常规文件')
  const raw = await readFile(path, 'utf8')
  const manifest = JSON.parse(raw)
  const before = manifest?.dsh?.profile?.bundles
  if (!Array.isArray(before) || before.some(name => typeof name !== 'string') || new Set(before).size !== before.length) {
    throw new Error('无法核验 profile 的有序 bundle 选择')
  }
  const rows = new Map(inventory.filter(row => row && typeof row.name === 'string').map(row => [row.name, row]))
  const selected = new Set(whitelist)
  const options = []
  const disabled = []
  const after = before.filter(name => {
    const row = rows.get(name)
    if (row?.enabled !== true) throw new Error('插件清单与启动选择不一致: ' + name)
    if (row.official === true || row.availability === 'installation' || row.readOnlyReason !== undefined || isSafeModeProtectedPlugin(name)) return true
    if (row.installed !== true || row.availability !== 'profile') throw new Error('无法核验 bundle 归属: ' + name)
    const plugin = { name, version: row.version ?? null }
    const keep = selected.has(name)
    options.push({ ...plugin, selected: keep })
    if (!keep) disabled.push(plugin)
    return keep
  })
  if ([...rows.values()].some(row => row.enabled === true && !before.includes(row.name))) throw new Error('插件清单与启动选择不一致')
  if (explicit) {
    const selectable = new Set(options.map(({ name }) => name))
    const invalid = [...selected].filter(name => !selectable.has(name))
    if (invalid.length > 0) {
      throw Object.assign(new Error('本次安全模式白名单包含不可选插件: ' + invalid.join(', ')), { code: 'COLD_WHITELIST_UNSELECTABLE' })
    }
  }
  manifest.dsh.profile.bundles = after
  return { path, raw, before, after, disabled, options, next: JSON.stringify(manifest, null, 2) + '\n' }
}

export async function commitColdSelection(plan, writeAtomic) {
  const { path, raw, next } = plan
  const read = () => readFile(path, 'utf8')
  const rollback = async () => {
    const current = await read()
    if (current === raw) return
    if (current !== next) throw new Error('清单已变更，不能自动恢复')
    await writeAtomic(path, raw, { mode: 0o600 })
    if (await read() !== raw) throw new Error('恢复清单读回失败')
  }
  if (await read() !== raw) throw new Error('清单在提交前已变更')
  if (plan.disabled.length === 0) return async () => {}
  try {
    await writeAtomic(path, next, { mode: 0o600 })
    if (await read() !== next) throw new Error('冷启动清单读回失败')
  } catch (error) {
    try { await rollback() } catch (restore) {
      throw Object.assign(new AggregateError([error, restore], error.message + '；恢复清单失败: ' + restore.message), { indeterminate: true })
    }
    throw error
  }
  return rollback
}
