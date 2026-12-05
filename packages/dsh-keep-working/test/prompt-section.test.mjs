import { test } from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULTS } from '../src/config.mjs'
import { matchMarker } from '../src/closure.mjs'
import { SECTION_NAME, buildSection } from '../src/index.js'

/** 宿主文件引用段的真实位置,取自 dsh-system-prompt 的 SECTION_ORDERS。 */
const FILE_REFERENCE_ORDER = 900

const systemPrompt = { getSectionOrder: () => FILE_REFERENCE_ORDER }

test('结案段落排在文件引用建议之后', () => {
  const section = buildSection(systemPrompt)
  assert.equal(section.name, SECTION_NAME)
  assert.ok(section.order > FILE_REFERENCE_ORDER, '结案规则必须压在被覆盖的建议之后')
})

test('受阻与未改文件的末行示例能直接用于结案', () => {
  const { text } = buildSection(systemPrompt)
  for (const [branch, expected] of [['受阻', 'blocked'], ['未改文件', 'done']]) {
    const line = text.split('\n').find((line) => line.includes(branch))
    const example = line?.match(/(?:末行|最后一行)单独写\s+(.+)$/u)?.[1]
    assert.equal(matchMarker(example), expected, `${branch}分支须提供独占末行的标记`)
  }
})

test('改过源文件也须用 present 成功交付后再总结', () => {
  assert.match(buildSection(systemPrompt).text, /改过文件.*源文件.*必须.*present.*成功交付.*总结/u)
})

test('结案提示显式覆盖宿主对源文件调用 present 的限制', () => {
  const { text } = buildSection(systemPrompt)
  assert.ok(text.includes('present 的时机以本段为准，不受"不要只为列出源文件调用 present"约束'))
})

test('再改已交付文件须重新 present', () => {
  assert.match(buildSection(systemPrompt).text, /再改.*已交付文件.*重新.*present/u)
})

test('默认结案提醒与新标记一致', () => {
  for (const marker of ['TASK_DONE', 'TASK_BLOCKED: 原因']) {
    assert.ok(DEFAULTS.closureText.includes(marker), `缺少 ${marker}`)
  }
})
