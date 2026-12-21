import { test } from 'node:test'
import assert from 'node:assert/strict'

import { buildInvocation, resolveConfigTarget } from '../src/lib/targets.mjs'

const settings = {
  targets: [
    { targetId: 'docker-dev11', type: 'docker-local', name: 'docker-dev11', image: 'jdk-image', cwd: '/work' },
  ],
  sdks: [
    { sdkId: 'temurin-jdk1.8-local', name: 'temurin-jdk1.8 (local)', type: 'java', targetId: null, binDir: process.cwd() },
    { sdkId: 'temurin-jdk1.8-docker-dev11', name: 'temurin-jdk1.8 (docker-dev11)', type: 'java', targetId: 'docker-dev11', binDir: '/opt/jdk1.8/bin' },
  ],
}

test('配置仅选 SDK 实例：同一类型的本机和 Docker 安装映射到不同环境', () => {
  const local = resolveConfigTarget(settings, { sdkId: 'temurin-jdk1.8-local', sdkProfileId: 'java' })
  const docker = resolveConfigTarget(settings, { sdkId: 'temurin-jdk1.8-docker-dev11', sdkProfileId: 'java' })

  assert.equal(local.ok, true)
  assert.equal(local.target.targetId, null)
  assert.equal(local.sdk.binDir, process.cwd())
  assert.equal(docker.ok, true)
  assert.equal(docker.target.targetId, 'docker-dev11')
  assert.equal(docker.sdk.binDir, '/opt/jdk1.8/bin')
  const command = buildInvocation({ ...docker, composed: 'java -version', hostEnv: { PATH: 'host-tools' }, platform: 'windows', runId: 'env-test' })
  assert.equal(command.argv[0], 'docker')
  assert.equal(command.argv.at(-1), `export PATH='/opt/jdk1.8/bin':"$PATH"; java -version`)
  assert.equal(command.env.PATH, 'host-tools')
})

test('SDK 实例缺失或其环境已删除时拒绝，不回落本机', () => {
  assert.equal(resolveConfigTarget(settings, { sdkId: 'missing', sdkProfileId: 'java' }).reason, 'sdk-unavailable')
  const noTarget = resolveConfigTarget({ ...settings, targets: [] }, { sdkId: 'temurin-jdk1.8-docker-dev11', sdkProfileId: 'java' })
  assert.equal(noTarget.ok, false)
  assert.equal(noTarget.reason, 'target-deleted')
})
