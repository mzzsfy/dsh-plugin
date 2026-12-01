import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

async function fixture(t) {
  const profileDir = await mkdtemp(join(tmpdir(), 'maintain-cold-selection-'))
  t.after(() => rm(profileDir, { recursive: true, force: true }))
  const name = join(profileDir, 'package.json')
  const raw = JSON.stringify({ dependencies: { 'third-a': '1.0.0' }, dsh: { profile: { bundles: ['official', 'third-a', 'keep', 'third-b'], other: true }, other: 1 } })
  await writeFile(name, raw)
  const write = async (path, value) => {
    await writeFile(path + '.new', value)
    await rename(path + '.new', path)
  }
  const api = await import('../src/cold-selection.mjs')
  return { profileDir, name, raw, write, ...api }
}

const inventory = [
  { name: 'official', enabled: true, installed: true, official: true, availability: 'installation' },
  { name: 'third-a', enabled: true, installed: true, availability: 'profile', version: '1.0.0' },
  { name: 'keep', enabled: true, installed: true, availability: 'profile' },
  { name: 'third-b', enabled: true, installed: true, availability: 'profile' },
  { name: 'already-off', enabled: false, installed: true, availability: 'profile' },
]

test('冷启动选择仅一次写入有序启用列表，并能精确恢复', async t => {
  const { profileDir, name, raw, write, planColdSelection, commitColdSelection } = await fixture(t)
  const plan = await planColdSelection(profileDir, inventory, ['keep'])
  assert.deepEqual(plan.before, ['official', 'third-a', 'keep', 'third-b'])
  assert.deepEqual(plan.after, ['official', 'keep'])
  assert.deepEqual(plan.disabled.map(x => x.name), ['third-a', 'third-b'])
  const writes = []
  const rollback = await commitColdSelection(plan, async (...args) => { writes.push(args); await write(...args) })
  const actual = JSON.parse(await readFile(name, 'utf8'))
  assert.deepEqual(actual, { dependencies: { 'third-a': '1.0.0' }, dsh: { profile: { bundles: ['official', 'keep'], other: true }, other: 1 } })
  assert.equal(writes.length, 1)
  await rollback()
  assert.equal(await readFile(name, 'utf8'), raw)
})

test('清单已变化时既不提交也不覆盖外部改动', async t => {
  const { profileDir, name, write, planColdSelection, commitColdSelection } = await fixture(t)
  const plan = await planColdSelection(profileDir, inventory, ['keep'])
  await writeFile(name, '{}')
  await assert.rejects(commitColdSelection(plan, write), /清单.*变更/)
  assert.equal(await readFile(name, 'utf8'), '{}')
})

test('无需停用任何 bundle 时仍验证磁盘快照，不能放行迟到的改动', async t => {
  const { profileDir, name, planColdSelection, commitColdSelection } = await fixture(t)
  const plan = await planColdSelection(profileDir, inventory, ['keep', 'third-a', 'third-b'])
  assert.equal(plan.disabled.length, 0)
  const write = t.mock.fn(() => { throw new Error('不应写盘') })
  await commitColdSelection(plan, write)
  await writeFile(name, '{}')
  await assert.rejects(commitColdSelection(plan, write), /清单.*变更/)
  assert.equal(write.mock.callCount(), 0)
})

test('原子写抛错但目标已落盘时仍恢复清单', async t => {
  const { profileDir, name, raw, write, planColdSelection, commitColdSelection } = await fixture(t)
  const plan = await planColdSelection(profileDir, inventory, ['keep'])
  let writes = 0
  await assert.rejects(commitColdSelection(plan, async (...args) => {
    await write(...args)
    if (++writes === 1) throw new Error('提交后的清理错误')
  }), /提交后的清理错误/)
  assert.equal(await readFile(name, 'utf8'), raw)
})

test('清单与原生插件管理器的启用集合不一致时拒绝生成计划', async t => {
  const { profileDir, planColdSelection } = await fixture(t)
  await assert.rejects(planColdSelection(profileDir, inventory.filter(row => row.name !== 'third-b'), ['keep']), /third-b/)
})
