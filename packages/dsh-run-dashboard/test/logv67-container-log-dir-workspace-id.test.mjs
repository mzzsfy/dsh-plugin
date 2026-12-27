// ACC-LOGV-67: 容器内日志目录带工作区标识一段(宿主侧对 canonical 路径算 SHA-256 取前 32 个十六进制字符)。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

import { logPathIn, workspaceIdOf } from '../src/lib/service.mjs'
import { CONTAINER_LOG_HOST_DIR, CONTAINER_LOG_ROOT } from '../src/lib/targets.mjs'

test('ACC-LOGV-67 容器日志目录的工作区标识是 canonical 路径 SHA-256 前 32 位十六进制', () => {
  const workspace = 'C:/work/demo'
  const expected = createHash('sha256').update(workspace, 'utf8').digest('hex').slice(0, 32)
  assert.equal(workspaceIdOf(workspace), expected, '标识 = canonical 路径 SHA-256 前 32 位')
  assert.match(workspaceIdOf(workspace), /^[0-9a-f]{32}$/, '是 32 位十六进制')
  const path = logPathIn('/data', workspace, 'svc', { container: true, hostDir: CONTAINER_LOG_HOST_DIR })
  assert.equal(path, join(CONTAINER_LOG_HOST_DIR, expected, 'svc.log'), '容器内日志目录 = 固定根/标识/文件名')
  assert.equal(CONTAINER_LOG_ROOT, '/var/log/dsh-run', '容器内根与持有机固定目录同形')
  assert.equal(CONTAINER_LOG_HOST_DIR, CONTAINER_LOG_ROOT, '持有机固定目录与容器内路径同形')
})
