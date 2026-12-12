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

test('受阻与完成的末行示例能直接用于结案', () => {
  const { text } = buildSection(systemPrompt)
  for (const [branch, expected] of [['受阻', 'blocked'], ['已完成', 'done']]) {
    const line = text.split('\n').find((line) => line.includes(branch))
    const example = line?.match(/(?:末行|最后一行)单独写\s+(.+)$/u)?.[1]
    assert.equal(matchMarker(example), expected, `${branch}分支须提供独占末行的标记`)
  }
})

test('提示词不再要求 present 交付', () => {
  const { text } = buildSection(systemPrompt)
  assert.equal(/present/i.test(text), false, '改没改文件不影响结案口径')
  assert.equal(/三选一/u.test(text), false)
})

test('默认结案提醒与标记一致', () => {
  for (const marker of ['TASK_DONE', 'TASK_BLOCKED: 原因']) {
    assert.ok(DEFAULTS.closureText.includes(marker), `缺少 ${marker}`)
  }
  assert.equal(DEFAULTS.closureText.includes('present'), false)
})
