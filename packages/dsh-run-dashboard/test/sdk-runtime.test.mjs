import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sdkToolsAvailable } from '../src/lib/sdk-runtime.mjs'

test('R-ENV: 仅模板构建要求绑定的本机 SDK 内有编译器', async t => {
  const binDir = await mkdtemp(join(tmpdir(), 'rd-no-compiler-'))
  t.after(() => rm(binDir, { recursive: true, force: true }))
  const bound = { target: { type: 'local' }, sdk: { binDir } }
  const available = hooks => sdkToolsAvailable({}, { sdkProfileId: 'go', hooks }, bound)
  assert.equal(available([]), true)
  assert.equal(available([{ kind: 'build', command: 'custom' }]), true)
  assert.equal(available([{ kind: 'build' }]), false)
})
