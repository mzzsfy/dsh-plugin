import test from 'node:test'
import assert from 'node:assert/strict'
import { globSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { discoverUnits, filterTestFiles } from '../scripts/aggregate-tests.mjs'

const repo = resolve(import.meta.dirname, '..')

for (const [pkg, browserFile] of [
  ['dsh-settings-nav-icons', 'scroll-style.e2e.test.mjs'],
  ['dsh-boss-simulator', 'workbench.e2e.test.mjs'],
]) {
  test(`${pkg}：包内入口与全量、增量聚合发现一致，浏览器只进独立单元`, () => {
    const cwd = join(repo, 'packages', pkg)
    const { scripts } = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
    const browserPath = join('test', 'e2e', browserFile)
    for (const changes of [undefined, [`packages/${pkg}/test/e2e/${browserFile}`]]) {
      const units = discoverUnits(repo, changes).filter(unit => unit.cwd === cwd)
      const regular = units.find(unit => unit.name === pkg)
      const browser = units.find(unit => unit.name === `${pkg}_e2e`)
      assert.deepEqual(units.flatMap(unit => unit.command.filter(arg => arg === browserPath).map(() => unit.name)), [`${pkg}_e2e`])
      assert.ok(!units.some(unit => unit.command.some(arg => arg.startsWith(join('test', 'browser') + sep))))
      assert.ok(regular?.command.includes('--test'))
      assert.ok(!regular.command.some(arg => arg.startsWith(join('test', 'e2e') + sep)))
      for (const [unit, script] of [[regular, scripts.test], [browser, scripts['test:e2e']]]) {
        const pattern = /^node --test "([^"]+)"$/.exec(script)?.[1]
        assert.ok(pattern, `缺少 node --test 文件匹配入口: ${unit.name}`)
        assert.deepEqual(unit.command, [process.execPath, '--test', ...filterTestFiles(globSync(pattern, { cwd }).sort())])
      }
    }
  })
}
