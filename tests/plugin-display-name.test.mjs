// 插件页面显示名与图标守卫:带装载补丁的插件必须提供中英文通俗名称与说明、独立图标,且可通过包 exports 解析。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const packagesDir = fileURLToPath(new URL('../packages', import.meta.url))

const plugins = readdirSync(packagesDir, { withFileTypes: true })
  .filter(entry => entry.isDirectory())
  .filter(entry => existsSync(join(packagesDir, entry.name, 'cordis.patch.yml')))

test('插件都声明中英文标题与说明', () => {
  const missing = []
  for (const entry of plugins) {
    for (const language of ['zh', 'en']) {
      const file = join(packagesDir, entry.name, 'locale', `${language}.json`)
      if (!existsSync(file)) { missing.push(`${entry.name}: 缺 ${language}.json`); continue }
      const meta = JSON.parse(readFileSync(file, 'utf8')).meta ?? {}
      if (typeof meta.title !== 'string' || meta.title.trim() === '') missing.push(`${entry.name}: ${language} 缺 title`)
      if (typeof meta.description !== 'string' || meta.description.trim() === '') missing.push(`${entry.name}: ${language} 缺 description`)
    }
  }
  assert.deepEqual(missing, [])
})

test('插件 locale 通过 exports 可解析', () => {
  const unresolved = []
  for (const entry of plugins) {
    const manifest = JSON.parse(readFileSync(join(packagesDir, entry.name, 'package.json'), 'utf8'))
    const req = createRequire(join(packagesDir, entry.name, 'package.json'))
    for (const language of ['zh', 'en']) {
      try {
        req.resolve(`${manifest.name}/locale/${language}.json`)
      } catch {
        unresolved.push(`${entry.name}: ${language}.json`)
      }
    }
  }
  assert.deepEqual(unresolved, [])
})

test('插件都声明可独立渲染的图标', () => {
  const problems = []
  for (const entry of plugins) {
    const manifest = JSON.parse(readFileSync(join(packagesDir, entry.name, 'package.json'), 'utf8'))
    if (manifest.icon !== './icon.svg') { problems.push(`${entry.name}: package.json icon`); continue }
    const file = join(packagesDir, entry.name, 'icon.svg')
    if (!existsSync(file)) { problems.push(`${entry.name}: 缺 icon.svg`); continue }
    const svg = readFileSync(file, 'utf8')
    if (!svg.includes('viewBox=')) problems.push(`${entry.name}: icon 缺 viewBox`)
    if (svg.includes('currentColor')) problems.push(`${entry.name}: icon 用了 currentColor,图片上下文无法继承主题色`)
    const req = createRequire(join(packagesDir, entry.name, 'package.json'))
    try {
      req.resolve(`${manifest.name}/icon`)
    } catch {
      problems.push(`${entry.name}: icon 不可解析`)
    }
  }
  assert.deepEqual(problems, [])
})
