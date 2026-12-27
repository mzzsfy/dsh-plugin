import test from 'node:test'
import assert from 'node:assert/strict'
import { globSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { subset } from 'semver'

const root = join(import.meta.dirname, '..')
const manifest = file => JSON.parse(readFileSync(join(root, file), 'utf8'))

test('根解析桥直接声明所有插件外部运行依赖，且声明范围满足每个消费方', () => {
  const bridge = manifest('package.json').dependencies
  const problems = []
  for (const file of globSync('packages/*/package.json', { cwd: root }).sort()) {
    const pkg = manifest(file)
    for (const [name, range] of Object.entries(pkg.dependencies ?? {})) {
      if (name.startsWith('@mzzsfy/')) continue
      if (!bridge[name] || !subset(bridge[name], range)) {
        problems.push(`${pkg.name} 需要 ${name}@${range}，根清单为 ${bridge[name] ?? '未声明'}`)
      }
    }
  }
  assert.deepEqual(problems, [])
})
