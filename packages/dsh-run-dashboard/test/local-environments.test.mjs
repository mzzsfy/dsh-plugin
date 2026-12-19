import { test } from 'node:test'
import assert from 'node:assert/strict'

import { localEnvironments } from '../src/lib/local-environments.mjs'

test('Windows 直接查询 WSL 列表和 Docker 服务端版本，按字典序返回发行版', async () => {
  const calls = []
  const run = async (file, args, options) => {
    calls.push({ file, args, options })
    const stdout = file === 'wsl.exe' ? '\uFEFF测试版\r\n\0 Ubuntu 24.04 \r\n\r\nDebian\n' : '27.4.1-ce\r\n'
    return { stdout, stderr: '' }
  }

  const result = await localEnvironments({ run, platform: 'win32' })

  assert.deepEqual(result, {
    wsl: { available: true, reason: null, distros: ['Debian', 'Ubuntu 24.04', '测试版'] },
    docker: { available: true, reason: null, version: '27.4.1-ce' },
  })
  assert.equal(calls.length, 2)
  const wsl = calls.find(call => call.file === 'wsl.exe')
  const docker = calls.find(call => call.file === 'docker')
  assert.deepEqual(wsl.args, ['-l', '-q'])
  assert.equal(wsl.options.encoding, 'utf16le')
  assert.deepEqual(docker.args, ['version', '--format', '{{.Server.Version}}'])
  for (const { options } of calls) {
    assert.equal(options.timeout, 5 * 1000)
    assert.equal(options.shell, false)
    assert.equal(options.windowsHide, true)
  }
})

test('非 Windows 不执行 WSL 命令，仍可探测 Docker', async () => {
  const calls = []
  const run = async file => {
    calls.push(file)
    return { stdout: '27.1.0', stderr: '' }
  }

  const { wsl, docker } = await localEnvironments({ run, platform: 'linux' })

  assert.deepEqual(calls, ['docker'])
  assert.equal(wsl.available, false)
  assert.deepEqual(wsl.distros, [])
  assert.match(wsl.reason, /Windows/)
  assert.deepEqual(docker, { available: true, reason: null, version: '27.1.0' })
})

test('WSL 读取失败不泄漏异常、不误报为空列表成功，也不影响 Docker', async () => {
  const run = async file => {
    if (file === 'wsl.exe') throw new Error('private-detail')
    return { stdout: '28.0.0', stderr: '' }
  }

  const result = await localEnvironments({ run, platform: 'win32' })

  assert.equal(result.wsl.available, false)
  assert.deepEqual(result.wsl.distros, [])
  assert.match(result.wsl.reason, /发行版/)
  assert.doesNotMatch(JSON.stringify(result), /private-detail/)
  assert.deepEqual(result.docker, { available: true, reason: null, version: '28.0.0' })
})

for (const [code, reason] of [['ENOENT', /命令/], [1, /服务/]]) {
  test(`Docker 探测失败（${code}）时不回退到 WSLC，WSL 空列表仍可用`, async () => {
    const calls = []
    const run = async file => {
      calls.push(file)
      if (file === 'docker') throw Object.assign(new Error('private-detail'), { code, stdout: 'private-output' })
      return { stdout: file === 'wsl.exe' ? '\r\n\0' : 'wslc', stderr: '' }
    }

    const result = await localEnvironments({ run, platform: 'win32' })

    assert.deepEqual(calls.sort(), ['docker', 'wsl.exe'])
    assert.deepEqual(result.wsl, { available: true, reason: null, distros: [] })
    assert.equal(result.docker.available, false)
    assert.equal(result.docker.version, null)
    assert.match(result.docker.reason, reason)
    assert.doesNotMatch(JSON.stringify(result), /private-/)
  })
}

test('Docker 未返回服务端版本时不可用，下一次调用对两项重新探测', async () => {
  let outputs = { 'wsl.exe': 'Debian', docker: ' \r\n' }
  const run = async file => ({ stdout: outputs[file], stderr: '' })
  const first = await localEnvironments({ run, platform: 'win32' })
  assert.deepEqual(first.wsl.distros, ['Debian'])
  assert.equal(first.docker.available, false)
  assert.equal(first.docker.version, null)
  assert.match(first.docker.reason, /版本/)

  outputs = { 'wsl.exe': 'Ubuntu', docker: '28.1.0' }
  assert.deepEqual(await localEnvironments({ run, platform: 'win32' }), {
    wsl: { available: true, reason: null, distros: ['Ubuntu'] },
    docker: { available: true, reason: null, version: '28.1.0' },
  })
})
