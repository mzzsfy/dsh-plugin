import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { dirname } from 'node:path'

import { logPathIn } from '../src/lib/service.mjs'

// r24 L665/L733:容器内日志目录的工作区标识段 = canonical 工作区路径的 SHA-256 取前 32 个十六进制字符
const hexSegmentOf = (workspace) => createHash('sha256').update(workspace ?? '', 'utf8').digest('hex').slice(0, 32)

const segmentOf = (workspace) => dirname(logPathIn('/data', workspace, 'svc')).split(/[\\/]/).pop()

test('目录段等于 sha256(workspace) 的前 32 个十六进制字符', () => {
  const workspace = 'C:/work/demo-project'
  assert.equal(segmentOf(workspace), hexSegmentOf(workspace))
})

test('目录段固定 32 位十六进制', () => {
  const segment = segmentOf('/home/u/w')
  assert.match(segment, /^[0-9a-f]{32}$/)
  assert.equal(segment, hexSegmentOf('/home/u/w'))
})

test('不同工作区目录不同,同工作区目录相同', () => {
  const alpha = logPathIn('/data', 'C:/ws/alpha', 'svc')
  const beta = logPathIn('/data', 'C:/ws/beta', 'svc')
  const alphaAgain = logPathIn('/data', 'C:/ws/alpha', 'svc')
  assert.notEqual(alpha, beta)
  assert.equal(alpha, alphaAgain)
})
