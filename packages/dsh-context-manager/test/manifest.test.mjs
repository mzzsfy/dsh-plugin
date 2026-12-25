import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

test('清单:宿主门槛抬升到 0.3.0-rc.1', () => {
  assert.equal(manifest.dsh.hostMin, '0.3.0-rc.1')
})

test('清单:所有 DSH peer 最低版本与宿主门槛一致', () => {
  const peers = Object.entries(manifest.peerDependencies)
    .filter(([name]) => name.startsWith('@deepseek-ai/dsh'))
  assert.ok(peers.length > 0)
  for (const [name, range] of peers) {
    assert.equal(range, '>=0.3.0-rc.1', name)
  }
})
