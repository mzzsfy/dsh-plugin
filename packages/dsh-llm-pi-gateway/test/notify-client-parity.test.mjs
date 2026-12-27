// parity 测试:client.js LOGIC 段的 IM 目标列表操作与 src/notify.mjs 同源。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  imBoundBotIds, imTargetKey, removeImTargetFromList, toggleImTargetList, unregisterImBotList,
} from '../src/notify.mjs'

function clientLogic() {
  const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  const begin = source.indexOf('/* LOGIC-BEGIN */')
  const end = source.indexOf('/* LOGIC-END */')
  assert.ok(begin >= 0 && end > begin, 'client.js 缺少 LOGIC 标记段')
  const section = source.slice(begin + '/* LOGIC-BEGIN */'.length, end)
  return new Function(section
    + '; return { imTargetKey, toggleImTargetList, removeImTargetFromList, unregisterImBotList, imBoundBotIds };')()
}

const A = { botId: 'wx_aaa', targetId: 'tgt_1' }
const B = { botId: 'wx_aaa', targetId: 'tgt_2' }
const C = { botId: 'wx_bbb', targetId: 'tgt_1' }

test('client 与 host 的 IM 目标列表操作逐项一致', () => {
  const client = clientLogic()
  assert.equal(client.imTargetKey(A), imTargetKey(A))
  for (const list of [[], [A], [A, B, C]]) {
    for (const checked of [true, false]) {
      assert.deepEqual(client.toggleImTargetList(list, 'wx_aaa', 'tgt_1', checked), toggleImTargetList(list, 'wx_aaa', 'tgt_1', checked))
    }
    assert.deepEqual(client.removeImTargetFromList(list, 'wx_aaa', 'tgt_2'), removeImTargetFromList(list, 'wx_aaa', 'tgt_2'))
    assert.deepEqual(client.unregisterImBotList(list, 'wx_aaa'), unregisterImBotList(list, 'wx_aaa'))
    assert.deepEqual(client.imBoundBotIds(list), imBoundBotIds(list))
  }
})
