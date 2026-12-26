import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import semver from 'semver'

// 新宿主兼容门禁:窗口实测版本与 0.4 线目标必须被每个包的 dsh peer 范围接受;
// 声明 hostMin=0.3.0-rc.1 的包即已放弃 <0.3 旧宿主,不得再留接受旧宿主的下限。
const TARGET_VERSIONS = ['0.3.0-rc.4', '0.3.0-rc.5', '0.4.0-alpha.1']
const MODERN_FLOOR = '0.3.0-rc.1'
const OLD_HOST = '0.2.2-rc.1'

function packages() {
  const root = new URL('../packages/', import.meta.url)
  return readdirSync(root)
    .map((name) => ({ name, manifest: JSON.parse(readFileSync(new URL(`${name}/package.json`, root), 'utf8')) }))
}

function dshPeers(manifest) {
  return Object.entries(manifest.peerDependencies ?? {}).filter(([name]) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'))
}

test('全包 dsh peer 范围接受窗口版本与 0.4.0-alpha.1,且已登记 0.4.0-alpha.1 兼容', () => {
  for (const { name, manifest } of packages()) {
    for (const version of TARGET_VERSIONS) {
      for (const [peer, range] of dshPeers(manifest)) {
        assert.ok(semver.satisfies(version, range, { includePrerelease: true }), `${name} ${peer}=${range} 不接受 ${version}`)
      }
      const hostMin = manifest.dsh?.hostMin
      if (hostMin !== undefined) assert.ok(semver.satisfies(version, `>=${hostMin}`, { includePrerelease: true }), `${name} hostMin=${hostMin} 高于 ${version}`)
    }
    assert.equal(manifest.dsh?.compatibility?.dshReleases?.['0.4.0-alpha.1'], 'compatible', `${name} 未登记 0.4.0-alpha.1 compatible`)
  }
})

test('hostMin=0.3.0-rc.1 的包不再保留接受旧宿主的 dsh peer 下限', () => {
  for (const { name, manifest } of packages()) {
    if (manifest.dsh?.hostMin !== MODERN_FLOOR) continue
    for (const [peer, range] of dshPeers(manifest)) {
      assert.ok(!semver.satisfies(OLD_HOST, range, { includePrerelease: true }), `${name} ${peer}=${range} 仍接受旧宿主 ${OLD_HOST}`)
    }
  }
})
