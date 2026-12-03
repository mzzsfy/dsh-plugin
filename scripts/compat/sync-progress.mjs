#!/usr/bin/env node
// 把最新一轮兼容性结论写入本地进度表(单槽/多版本通用)
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const PROGRESS_FILE = 'docs/兼容性测试/逐包测试进度.md'
const LATEST_PREFIX = '## 最新轮 '
const HISTORY_PREFIX = '## 历史轮 '

function parseArgs(argv) {
  const options = { file: PROGRESS_FILE }
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.replace(/^--/, '')
    if (!key) continue
    options[key] = argv[i + 1]
  }
  return options
}

function requireOption(options, key) {
  const value = options[key]
  if (!value) throw new Error(`缺少 --${key}`)
  return value
}

function buildSection(options) {
  const date = requireOption(options, 'date')
  const title = requireOption(options, 'title')
  const versions = requireOption(options, 'versions')
  const rows = [
    ['G1 全仓门禁', options.g1 ?? '未执行'],
    ['G2 ci 双槽', options.g2 ?? '未执行'],
    ['A 三渠道 full', options.a ?? options.full ?? '未执行'],
    ['L2 逐包装载', options.l2 ?? '未执行'],
    ['L3 机检格', options.l3 ?? '未执行'],
  ]
  const table = [
    '| 层/窗口 | 当前结果 | 证据 |',
    '|---|---|---|',
    ...rows.map(([name, result]) => `| ${name} | ${result} | ${options.evidence ?? '`' + options.report + '`'} |`),
  ].join('\n')
  const boundary = options.note ?? `本轮执行版本 ${versions}；逐格结论以各包 \`兼容性测试.md\` 为准，不得由本行推导全维度兼容。`
  return `${LATEST_PREFIX}${date}:${title}\n\n${table}\n\n窗口/装载层判定:${boundary}\n`
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const file = resolve(options.file)
  if (!existsSync(file)) throw new Error(`进度表不存在: ${file}`)
  const original = readFileSync(file, 'utf8')
  const date = requireOption(options, 'date')
  const section = buildSection(options)
  const latestIndex = original.indexOf(LATEST_PREFIX)
  if (latestIndex < 0) throw new Error('进度表缺少「最新轮」节，无法定位插入点')

  const rest = original.slice(latestIndex)
  const nextSectionIndex = rest.indexOf('\n## ', 1)
  const currentSection = nextSectionIndex < 0 ? rest : rest.slice(0, nextSectionIndex + 1)
  const hasSameDate = currentSection.startsWith(`${LATEST_PREFIX}${date}`)

  const updated = hasSameDate
    ? original.slice(0, latestIndex) + section + original.slice(latestIndex + currentSection.length)
    : original.slice(0, latestIndex) +
      section +
      '\n' +
      rest.replace(LATEST_PREFIX, HISTORY_PREFIX)

  // 文件头说明里的最新轮日期与轮次描述同步推进
  const withHeader = updated.replace(/最新 L1 结论见下方 \d{4}-\d{2}-\d{2}[^,]*,/, `最新 L1 结论见下方 ${date} 轮,`)
  writeFileSync(file, withHeader, 'utf8')
  console.log(JSON.stringify({ file, date, replaced: hasSameDate }))
}

main()
