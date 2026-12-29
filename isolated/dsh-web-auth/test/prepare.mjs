// 只准备宿主依赖闭包，不装入 profile，不改变仓库根依赖。
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { CORDIS_GROUP_PIN, runCmd, workspaceYaml } from '../../../scripts/compat/lib.mjs'
import { acquireWorkstationUse } from '../../../scripts/compat/prune.mjs'

const versions = new Map([['030', '0.3.0-rc.5'], ['040', '0.4.0-rc.1'], ['042', '0.4.0-rc.2']])
const slot = process.argv[2]
const version = versions.get(slot)
if (!version) throw new Error('指定一个对照工位：030、040 或 042')
const compat = resolve(import.meta.dirname, '../../../.compat')
const parent = join(compat, `web-auth-${slot}`)
for (const dir of [compat, parent]) {
  if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir)
  if (!lstatSync(dir).isDirectory()) throw new Error('隔离工位不接受链接')
}
const release = acquireWorkstationUse(parent)
try {
  const cwd = join(parent, 'dsh-host')
  mkdirSync(cwd)
  const dependencies = {
    '@deepseek-ai/dsh': version,
    '@deepseek-ai/cordis-plugin-group': CORDIS_GROUP_PIN,
    ...(slot === '030' ? { 'dsh-web-startup-auth': '0.2.2' } : {}),
  }
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'web-auth-host', private: true, dependencies }))
  writeFileSync(join(cwd, 'pnpm-workspace.yaml'), workspaceYaml(true))
  await runCmd('pnpm', ['install', '--prefer-offline'], { cwd })
} finally { release() }
console.log(`已准备隔离工位 ${slot}，宿主 ${version}`)
