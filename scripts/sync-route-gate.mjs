// 只同步已有的包内副本，不为无路由的包创建文件。
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const packages = fileURLToPath(new URL('../packages/', import.meta.url))
const source = readFileSync(join(packages, 'dsh-common-tools/src/route-gate.mjs'))
for (const entry of readdirSync(packages, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  for (const dir of ['src', 'lib']) {
    const path = join(packages, entry.name, dir, 'route-gate.mjs')
    if (!existsSync(path) || source.equals(readFileSync(path))) continue
    writeFileSync(path, source)
    console.log(`已同步 ${entry.name}/${dir}/route-gate.mjs`)
  }
}
