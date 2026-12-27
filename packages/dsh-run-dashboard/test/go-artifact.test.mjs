import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeSpawnProcess } from './helpers/subprocess.mjs'
import * as delivery from '../src/lib/project-delivery.mjs'

test('P1: 构建只读取独占输出目录，错误源码不会把旧程序当成新产物', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-artifact-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  await writeFile(join(workspace, 'server'), 'old')
  const captured = []
  const spawnProcess = spec => {
    captured.push(spec)
    return fakeSpawnProcess({ ...spec, argv: [process.execPath, '-e', 'process.stderr.write("build failed");process.exit(1)'] })
  }
  assert.equal(typeof delivery.buildGoArtifact, 'function')
  await assert.rejects(delivery.buildGoArtifact({ workspace, dir: '.', build: { flags: [], source: '.' }, path: 'server', arch: 'amd64', spawnProcess }), /build failed/)
  assert.equal(captured[0].env.GOOS, 'linux')
  assert.equal(captured[0].env.GOARCH, 'amd64')
  assert.equal(captured[0].env.CGO_ENABLED, '0')
  assert.equal(await readFile(join(workspace, 'server'), 'utf8'), 'old')
})
