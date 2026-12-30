import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { acquireWorkstationUse } from '../../../../scripts/compat/prune.mjs'

const candidate = resolve(import.meta.dirname, '../..')
const compat = resolve(candidate, '../../.compat')
const remote = 'remote-connection'
const token = 'authentication-token'
const manifest = dir => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))

function unique(rows, id) {
  const matches = rows.filter(row => row.id === id)
  assert.equal(matches.length, 1, `${id} 必须恰好有一行`)
  return matches[0]
}

for (const [slot, version] of [['030', '0.3.0-rc.5'], ['040', '0.4.0-rc.1'], ['042', '0.4.0-rc.2']]) {
  test(`AUTH-16 ${version} 组合固定浏览器目录选择并仅停用原生远程连接，去掉候选层恢复原生组合`, async t => {
    const station = join(compat, `web-auth-${slot}`)
    assert.equal(realpathSync.native(compat), compat)
    t.after(acquireWorkstationUse(station))
    const modules = join(station, 'dsh-host', 'node_modules', '@deepseek-ai')
    function installed(name) {
      const dir = join(modules, name)
      assert.equal(realpathSync.native(dir), dir, `${name} 必须来自指定隔离工位`)
      const pkg = manifest(dir)
      assert.equal(pkg.name, `@deepseek-ai/${name}`)
      assert.equal(pkg.version, version)
      return dir
    }
    const boot = installed('dsh-app-boot')
    const api = await import(pathToFileURL(resolve(boot, manifest(boot).main)))
    const patches = dir => api.bundlePatchPaths(dir, manifest(dir).dsh.bundle)
      .flatMap(file => api.loadOverlayPatches('web-auth-composition', file))
    // 只组合各包声明的层，不加载 profile、启动入口或任何插件。
    const layers = [patches(installed('dsh-base')), patches(installed('dsh-web-app'))]
    const overlay = patches(candidate)
    function compose(...extra) {
      const warnings = []
      const rows = api.composeEntries([...layers, ...extra], message => warnings.push(message))
      assert.deepEqual(warnings, [], '存在未命中或被跳过的补丁')
      return rows
    }

    const native = compose()
    const original = unique(native, remote)
    assert.equal(original.name, '@deepseek-ai/dsh-client-remote-connection')
    assert.ok(!original.disabled)
    assert.equal(unique(native, token).name, '@deepseek-ai/dsh-host-authentication-token')
    for (const id of ['connection', 'api-remotes', 'remote-access', 'ui-settings-general', 'device-hub', 'ui-device-info']) {
      assert.ok(!unique(native, id).disabled, `${id} 原生行应可用`)
    }

    const expected = structuredClone(native)
    unique(expected, token).inject = ['webAuthReady']
    unique(expected, 'directory-picker').disabled = true
    expected.push(
      { id: 'directory-picker-browse', name: '@deepseek-ai/dsh-host-directory-picker-browse' },
      { id: 'web-auth', name: '@mzzsfy/dsh-web-auth' },
    )
    const withoutOverride = compose(overlay.filter(patch => patch.id !== remote))
    assert.deepEqual(withoutOverride, expected, '去除远程覆写时只应固定目录选择、增加账号插件和原生就绪依赖')

    unique(expected, remote).disabled = true
    const combined = compose(overlay)
    assert.equal(unique(combined, remote).disabled, true)
    assert.deepEqual(combined, expected, '不得改动其他原生行、配置或顺序')
    assert.deepEqual(compose(), native, '移除整个候选层后应恢复原生组合')
  })
}
