import { test } from 'node:test'
import assert from 'node:assert/strict'

import { localEnvironments, probeLocalEngine } from '../src/lib/local-environments.mjs'
import * as settingsView from '../src/client-settings-view.js'

const versionArgs = ['version', '--format', '{{.Server.Version}} {{.Server.Os}}']

test('只读取 WSL 分段时不探测容器引擎，只读取 Docker 分段时不枚举发行版', async () => {
  const calls = []
  const run = async file => {
    calls.push(file)
    return { stdout: file === 'wsl.exe' ? 'Ubuntu\r\n' : '', stderr: '' }
  }
  assert.deepEqual(await localEnvironments({ run, platform: 'win32', section: 'wsl' }), {
    wsl: { available: true, reason: null, distros: ['Ubuntu'] },
  })
  assert.deepEqual(calls, ['wsl.exe'])
  const dockerOnly = await localEnvironments({ run, platform: 'win32', section: 'docker' })
  assert.deepEqual(Object.keys(dockerOnly), ['docker'])
  assert.equal(dockerOnly.docker.available, false)
  assert.deepEqual(calls, ['wsl.exe', 'docker'])
})

for (const [platform, endpoint] of [
  ['win32', 'npipe:////./pipe/docker_engine'],
  ['linux', 'unix:///var/run/docker.sock'],
]) {
  test(`${platform} Docker 探测显式锁定本机 endpoint，不继承远程 context`, async () => {
    const calls = []
    const run = async (file, args, options) => {
      calls.push({ file, args, options })
      return { stdout: file === 'docker' ? '27.4.1-ce linux\r\n' : 'Ubuntu\n', stderr: '' }
    }

    const result = await localEnvironments({
      run,
      platform,
      environment: {
        PATH: 'runner-path',
        DOCKER_CONTEXT: 'remote',
        docker_host: 'tcp://remote:2376',
        DOCKER_TLS: '1',
        docker_tls_verify: '1',
        Docker_Cert_Path: 'remote-certs',
        DOCKER_CONFIG: 'remote-config',
        WslEnv: 'DOCKER_HOST/u',
      },
    })

    const docker = calls.find(call => call.file === 'docker')
    assert.deepEqual(docker.args, ['--host', endpoint, ...versionArgs])
    assert.deepEqual(docker.options.env, { PATH: 'runner-path' })
    assert.deepEqual(result.docker, { available: true, reason: null, version: '27.4.1-ce' })
  })
}

test('设置动作的常见内部 reason 给出中文恢复提示且不回显内部码', () => {
  for (const [reason, expected] of [
    ['workspace-busy', /工作区正在写入.*稍后重试/],
    ['target-not-found', /运行环境不存在.*重新加载/],
    ['sdk-bin-invalid', /bin 目录不合法.*有效路径/],
  ]) {
    const text = settingsView.settingsFailureText({ code: 'internal', reason, message: `raw ${reason} detail` })
    assert.match(text, expected)
    assert.doesNotMatch(text, new RegExp(reason))
  }
})

test('Windows 直接查询 WSL 列表和 Docker 服务端版本，按字典序返回发行版', async () => {
  const calls = []
  const run = async (file, args, options) => {
    calls.push({ file, args, options })
    const stdout = file === 'wsl.exe' ? '\uFEFF测试版\r\n\0 Ubuntu 24.04 \r\n\r\nDebian\n' : '27.4.1-ce linux\r\n'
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
  assert.deepEqual(docker.args, ['--host', 'npipe:////./pipe/docker_engine', ...versionArgs])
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
    return { stdout: '27.1.0 linux', stderr: '' }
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
    return { stdout: '28.0.0 linux', stderr: '' }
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

  outputs = { 'wsl.exe': 'Ubuntu', docker: '28.1.0 linux' }
  assert.deepEqual(await localEnvironments({ run, platform: 'win32' }), {
    wsl: { available: true, reason: null, distros: ['Ubuntu'] },
    docker: { available: true, reason: null, version: '28.1.0' },
  })
})

test('本机 Docker:拒绝 Windows 容器模式，提示切换 Linux 容器', async () => {
  const run = async () => ({ stdout: '27.4.1 windows\r\n', stderr: '' })
  const { docker } = await localEnvironments({ run, platform: 'win32', section: 'docker' })
  assert.equal(docker.available, false)
  assert.equal(docker.version, null)
  assert.match(docker.reason, /Windows.*Linux/)
})

test('本机 Docker:只有版本、非 Linux 服务端或混入诊断时均不报可用，不回显输出', async () => {
  for (const stdout of ['27.4.1', '27.4.1 other', 'private-detail linux', '27.4.1 linux\nprivate-output']) {
    const run = async () => ({ stdout, stderr: 'private-detail' })
    const { docker } = await localEnvironments({ run, platform: 'win32', section: 'docker' })
    assert.equal(docker.available, false)
    assert.equal(docker.version, null)
    assert.match(docker.reason, /版本|Linux/)
    assert.doesNotMatch(JSON.stringify(docker), /private-/)
  }
})

test('按需测试本机 Docker 仅请求所选端点，结果与环境探测一致', async () => {
  const calls = []
  const run = async (file, args) => {
    calls.push([file, ...args])
    return { stdout: '27.4.1 linux', stderr: '' }
  }
  const result = await probeLocalEngine({ run, engine: 'docker-local', platform: 'win32' })
  assert.deepEqual(calls, [['docker', '--host', 'npipe:////./pipe/docker_engine', ...versionArgs]])
  assert.deepEqual(result, { available: true, reason: null, version: '27.4.1' })
})

test('本机 Docker:保留 Linux 发行版打包的版本号和构建后缀', async () => {
  for (const version of ['5:28.1.1-1~debian.12~bookworm', '20.10.24+dfsg1-1+deb12u1', '27.5.1-0ubuntu3~24.04.2']) {
    const run = async () => ({ stdout: `${version} linux\n`, stderr: '' })
    const result = await probeLocalEngine({ run, engine: 'docker-local', platform: 'linux' })
    assert.deepEqual(result, { available: true, reason: null, version })
  }
})

test('按需测试拒绝未知引擎、无效发行版、参数错配和不支持的平台，不运行任何命令', async () => {
  const calls = []
  const run = async file => { calls.push(file) }
  for (const params of [
    {}, { engine: 'docker' }, { engine: 'docker-remote' },
    { engine: 'docker-local', distro: 'Debian' }, { engine: 'wslc', distro: 'Debian' },
    { engine: 'docker-wsl' }, { engine: 'docker-wsl', distro: '--help' }, { engine: 'docker-wsl', distro: 'Ubuntu\n' },
    { engine: 'docker-wsl', distro: 'Debian', platform: 'linux' }, { engine: 'wslc', platform: 'darwin' },
  ]) {
    const result = await probeLocalEngine({ run, platform: 'win32', ...params })
    assert.equal(result.available, false, JSON.stringify(params))
    assert.equal(result.version, null)
    assert.ok(result.reason)
  }
  assert.deepEqual(calls, [])
})

test('WSL Docker:先核对已安装列表，只对指定发行版按单独参数访问 Linux 套接字', async () => {
  const calls = []
  const run = async (file, args, options) => {
    calls.push({ argv: [file, ...args], options })
    return { stdout: args[0] === '-l' ? '\uFEFFDebian\r\n研发 & Ubuntu 24.04\r\n' : '28.1.0 linux\n', stderr: '' }
  }
  const result = await probeLocalEngine({
    run, engine: 'docker-wsl', distro: ' 研发 & Ubuntu 24.04 ', platform: 'win32',
    environment: { PATH: 'runner-path', Docker_Host: 'tcp://remote', WSLENV: 'Docker_Host/u' },
  })
  assert.deepEqual(calls.map(call => call.argv), [
    ['wsl.exe', '-l', '-q'],
    ['wsl.exe', '-d', '研发 & Ubuntu 24.04', '--exec', 'docker', '--host', 'unix:///var/run/docker.sock', ...versionArgs],
  ])
  assert.deepEqual(calls.map(call => call.options.encoding), ['utf16le', 'utf8'])
  for (const { options } of calls) {
    assert.deepEqual(options.env, { PATH: 'runner-path' })
    assert.equal(options.shell, false)
    assert.equal(options.timeout, 5 * 1000)
  }
  assert.deepEqual(result, { available: true, reason: null, version: '28.1.0' })
})

test('WSL Docker:列表不可读或发行版未安装时不进入默认或相似发行版', async () => {
  for (const stdout of [null, 'Ubuntu-24.04\r\nDebian\r\n']) {
    const calls = []
    const run = async (file, args) => {
      calls.push([file, ...args])
      if (stdout === null) throw new Error('private-detail')
      return { stdout, stderr: '' }
    }
    const result = await probeLocalEngine({ run, engine: 'docker-wsl', distro: 'Ubuntu', platform: 'win32' })
    assert.deepEqual(calls, [['wsl.exe', '-l', '-q']])
    assert.equal(result.available, false)
    assert.equal(result.version, null)
    assert.match(result.reason, /发行版/)
    assert.doesNotMatch(result.reason, /private-|Debian/)
  }
})

test('WSL Docker:服务端不支持或连接失败时不切换引擎、不回显诊断', async () => {
  for (const [stdout, message] of [['27.4.1 windows', /Windows.*Linux/], [null, /发行版.*Docker/]]) {
    const calls = []
    const run = async (file, args) => {
      calls.push([file, ...args])
      if (args[0] === '-l') return { stdout: 'Ubuntu\r\nDebian', stderr: '' }
      if (stdout === null) throw Object.assign(new Error('private-detail'), { code: 1, stderr: 'private-output' })
      return { stdout, stderr: '' }
    }
    const result = await probeLocalEngine({ run, engine: 'docker-wsl', distro: 'Ubuntu', platform: 'win32' })
    assert.equal(calls.length, 2)
    assert.equal(result.available, false)
    assert.equal(result.version, null)
    assert.match(result.reason, message)
    assert.doesNotMatch(result.reason, /private-/)
  }
})

test('WSLC:用 info 核验引擎，不查询 WSL 或 Docker，不返回系统信息', async () => {
  const calls = []
  const run = async (file, args, options) => {
    calls.push({ argv: [file, ...args], options })
    return { stdout: 'Server:\r\n Name: private-name\r\n', stderr: '' }
  }
  const result = await probeLocalEngine({
    run, engine: 'wslc', platform: 'win32', environment: { PATH: 'runner-path', DOCKER_CONTEXT: 'remote', WSLENV: 'secret' },
  })
  assert.deepEqual(calls.map(call => call.argv), [['wslc', 'info']])
  assert.deepEqual(calls[0].options.env, { PATH: 'runner-path' })
  assert.equal(calls[0].options.shell, false)
  assert.deepEqual(result, { available: true, reason: null, version: null })
})

test('WSLC:缺少命令、服务失败或空响应均不回退，不泄露系统信息', async () => {
  for (const [code, expected] of [['ENOENT', /命令/], [1, /引擎/], [0, /引擎/]]) {
    const calls = []
    const run = async (file, args) => {
      calls.push([file, ...args])
      if (code) throw Object.assign(new Error('private-detail'), { code, stdout: 'private-data' })
      return { stdout: ' \r\n', stderr: 'private-detail' }
    }
    const result = await probeLocalEngine({ run, engine: 'wslc', platform: 'win32' })
    assert.deepEqual(calls, [['wslc', 'info']])
    assert.equal(result.available, false)
    assert.equal(result.version, null)
    assert.match(result.reason, expected)
    assert.doesNotMatch(result.reason, /private-/)
  }
})
