import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { probeRemotePage } from '../src/lib/local-environments.mjs'
import { buildInvocation, resolveConfigTarget, wslEnvironmentValid } from '../src/lib/targets.mjs'

const wsl = { type: 'wsl-bare', distro: 'Debian', user: 'runner', targetId: 'linux' }

test('R-ENV 普通 WSL：只传别名，任务覆盖安装变量，匹配大小写并保留 SDK 路径优先级', t => {
  const value = `a'" $HOME; $(echo no)\n&*`
  const hostEnv = { Path: 'host-bin', WslEnv: 'HOST_ONLY/u', HOST_ONLY: 'private', dsh_rd_env_0: 'occupied' }
  const sdk = { targetId: 'linux', sdkId: 'node', binDir: '/opt/dev kit/bin', env: { FOO: 'old', SDK_HOME: 'jdk', foo: 'lower' } }
  const bound = resolveConfigTarget({ targets: [wsl], sdks: [sdk] }, { sdkId: 'node' }, 'win32')
  const { argv, env } = buildInvocation({ ...bound, targetCwd: '/app', platform: 'windows', hostEnv,
    envOverrides: { FOO: value, PATH: '/task/bin', DSH_RD_ENV_1: 'task', EMPTY: '' },
    composed: `printf '%s|' "$FOO" "$SDK_HOME" "$foo" "$PATH" "$DSH_RD_ENV_1" "\${EMPTY-set}" "\${HOST_ONLY-unset}"`,
  })
  assert.deepEqual(argv.slice(0, -1), ['wsl.exe', '-d', 'Debian', '--cd', '/app', '-u', 'runner', '--exec', 'sh', '-lc'])
  assert.equal(env.Path, 'host-bin')
  assert.equal(hostEnv.WslEnv, 'HOST_ONLY/u')
  assert.equal(env.dsh_rd_env_0, 'occupied')
  assert.equal(env.FOO, undefined)
  assert.equal(argv.join(' ').includes(value), false)
  assert.equal(Object.values(env).includes('old'), false)
  // 模拟 WSLENV 单向桥，执行生成的内层脚本，不调用 WSL。
  const guest = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }
  for (const name of env.WslEnv.split(':')) {
    assert.match(name, /^DSH_RD_ENV_\d+\/u$/)
    const alias = name.slice(0, -2)
    assert.notEqual(alias, 'DSH_RD_ENV_1')
    guest[alias] = env[alias]
  }
  const inner = spawnSync('sh', ['-c', argv.at(-1)], { env: guest, encoding: 'utf8', timeout: 5000 })
  if (process.platform === 'win32' && inner.error?.code === 'ENOENT') return t.skip('未安装 Git Bash')
  assert.equal(inner.status, 0, inner.error?.message ?? inner.stderr)
  assert.equal(inner.stdout, `${value}|jdk|lower|/opt/dev kit/bin:/task/bin|task||unset|`)
})

test('R-ENV 普通 WSL：拒绝不可传递的 SDK/任务变量，不把变量名当作 shell 代码', () => {
  for (const env of [undefined, {}, { _KEY: ' a\nb' }]) assert.equal(wslEnvironmentValid(env), true)
  for (const env of [{ 'X; echo nope': 'private' }, { '1X': 'private' }, { '': 'private' }, { A: 'secret\0value' }, { A: null }]) {
    assert.equal(wslEnvironmentValid(env), false)
    for (const source of [{ sdk: { env } }, { envOverrides: env }]) {
      assert.throws(() => buildInvocation({ target: wsl, ...source, composed: 'echo ok' }), /环境变量/)
    }
  }
})

test('R-ENV 远端页：限并发、乱序完成保序、失败不泄露细节也不丢页信息', async () => {
  const items = ['A', 'B', 'C', 'D', 'E', 'F'].map(targetId => ({ targetId, name: `环境${targetId}` }))
  const meta = { total: 14, offset: 6, limit: 6, nextOffset: 12, truncated: true }
  const seen = []
  const slow = Promise.withResolvers()
  const result = probeRemotePage({ ...meta, items }, async ({ targetId }) => {
    seen.push(targetId)
    if (targetId === 'A') await slow.promise
    if (targetId === 'B') throw new Error('private')
    if (targetId === 'C') return { ok: false, reason: 'ssh-agent-unavailable' }
    if (targetId === 'D') return { ok: false, reason: 'docker-missing' }
    return { ok: true }
  })
  assert.deepEqual(seen, ['A', 'B', 'C', 'D'])
  slow.resolve()
  const reasons = [null, 'ssh-unreachable', 'ssh-auth-failed', 'docker-missing', null, null]
  assert.deepEqual(await result, { ...meta, items: items.map(({ targetId, name }, index) => ({
    targetId, targetLabel: name, available: !reasons[index], reason: reasons[index],
  })) })
  assert.deepEqual(seen, ['A', 'B', 'C', 'D', 'E', 'F'])
  assert.deepEqual(await probeRemotePage({ items: [] }, () => seen.push('extra')), { items: [] })
  assert.equal(seen.length, 6)
})
