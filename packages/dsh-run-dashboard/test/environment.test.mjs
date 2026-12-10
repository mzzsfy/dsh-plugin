// 运行环境(environment.mjs)的纯函数与构造面测试。
// 覆盖四种 kind 的命令形态、转义安全、错误分支、路径映射与镜像/主机探测。
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildEnvironmentLaunch,
  buildWindowsCarrier,
  containerCommandLine,
  containerCommandOf,
  containerTail,
  isContainerKind,
  listImages,
  normalizeEnvironment,
  parseImages,
  probeContainerTools,
  testRemoteHosts,
  toContainerPath,
  KIND_DOCKER_LOCAL,
  KIND_DOCKER_REMOTE,
  KIND_LOCAL,
  KIND_WSLC,
} from '../src/lib/environment.mjs'

const WSLC_IMAGE = 'node:24-alpine'

const launchOf = (environment, spec = { command: 'node', args: ['-e', '1+1'] }, options = {}) =>
  buildEnvironmentLaunch(environment, spec, {
    platform: 'linux',
    workspace: '/work/app',
    available: { wslc: true, docker: true },
    ...options,
  })

// ---- 四种 kind 的 argv 构造 ----

test('local 环境(缺省与显式)都退回本机命令,不带容器参数', () => {
  for (const environment of [undefined, { kind: KIND_LOCAL }]) {
    const described = launchOf(environment)
    assert.equal(described.kind, KIND_LOCAL)
    assert.equal(described.error, undefined)
    assert.deepEqual(described.argv, ['node', '-e', '1+1'])
  }
})

test('wslc 环境:argv 逐个元素直传,--rm 与 --memory 在前,镜像与命令在后', () => {
  const described = launchOf({ kind: KIND_WSLC, image: WSLC_IMAGE })
  assert.equal(described.error, undefined)
  assert.deepEqual(described.argv, [
    'wslc', 'run', '--rm', '--memory', '400m', '-v', '/work/app:/src', '-w', '/src', WSLC_IMAGE, 'node', '-e', '1+1',
  ])
  assert.deepEqual(described.container, { mode: 'command', command: 'node', args: ['-e', '1+1'] })
})

test('docker-local 环境:同一套参数换到 docker 二进制', () => {
  const described = launchOf({ kind: KIND_DOCKER_LOCAL, image: WSLC_IMAGE })
  assert.equal(described.error, undefined)
  assert.equal(described.argv[0], 'docker')
  // 与 wslc 的差异只在二进制名:其余参数逐项相同
  const wslc = launchOf({ kind: KIND_WSLC, image: WSLC_IMAGE })
  assert.deepEqual(described.argv.slice(1), wslc.argv.slice(1))
  for (const token of ['run', '--rm', '--memory', '400m', '-w', '/src']) {
    assert.equal(described.argv.includes(token), true, `缺少 ${token}`)
  }
})

test('容器类:未声明 volumes 时把工作区挂到 workdir, 否则容器里是空目录', () => {
  const described = launchOf({ kind: KIND_WSLC, image: WSLC_IMAGE })
  assert.equal(described.argv.includes('-v'), true)
  assert.equal(described.argv.includes('/work/app:/src'), true)
  // 声明了 volumes 就尊重声明, 不再补默认
  const declared = launchOf({ kind: KIND_WSLC, image: WSLC_IMAGE, volumes: [{ host: '/data', container: '/data' }] })
  assert.equal(declared.argv.includes('/data:/data'), true)
  assert.equal(declared.argv.includes('/work/app:/src'), false)
  // 远程 docker 的 host 侧路径是远程主机的, 本机工作区挂不进去, 不补默认
  const remote = launchOf({ kind: KIND_DOCKER_REMOTE, image: WSLC_IMAGE, host: 'ssh://builder' })
  assert.equal(remote.error, undefined)
  assert.equal(remote.argv.includes('/work/app:/src'), false)
})

test('docker-remote 环境:主机构成一个独立 argv 元素,位于子命令之后', () => {
  const described = launchOf({ kind: KIND_DOCKER_REMOTE, image: WSLC_IMAGE, host: 'ssh://builder' })
  assert.equal(described.error, undefined)
  assert.deepEqual(described.argv.slice(0, 4), ['docker', 'run', '-H', 'ssh://builder'])
})

test('removeOnStop 显式 false 时不带 --rm,容器在停止后保留', () => {
  const kept = launchOf({ kind: KIND_WSLC, image: WSLC_IMAGE, removeOnStop: false })
  assert.equal(kept.argv.includes('--rm'), false)
  const defaulted = launchOf({ kind: KIND_WSLC, image: WSLC_IMAGE })
  assert.equal(defaulted.argv.includes('--rm'), true)
})

test('挂载、端口、环境变量与自定义内存按声明落成参数', () => {
  const described = launchOf({
    kind: KIND_WSLC,
    image: WSLC_IMAGE,
    memory: '256m',
    volumes: [{ host: '/work/app', container: '/src', readonly: true }],
    ports: [{ host: 8080, container: 80 }],
    env: { NODE_ENV: 'test' },
  })
  assert.equal(described.error, undefined)
  const argv = described.argv
  assert.equal(argv[argv.indexOf('--memory') + 1], '256m')
  assert.equal(argv[argv.indexOf('-v') + 1], '/work/app:/src:ro')
  assert.equal(argv[argv.indexOf('-p') + 1], '8080:80')
  assert.equal(argv[argv.indexOf('-e') + 1], 'NODE_ENV=test')
})

test('shellCommand 形态经 sh 的位置参数执行,整串命令是单个 argv 元素', () => {
  const described = launchOf({ kind: KIND_WSLC, image: WSLC_IMAGE }, { shellCommand: 'echo a && echo b' })
  assert.equal(described.container.mode, 'shell')
  assert.deepEqual(described.argv.slice(-5), ['/bin/sh', '-c', 'exec "$@"', '_', 'echo a && echo b'])
})

test('容器类只声明镜像、不声明命令时,argv 以镜像结尾,入口交给 ENTRYPOINT', () => {
  const described = launchOf({ kind: KIND_WSLC, image: WSLC_IMAGE }, {})
  assert.equal(described.error, undefined)
  assert.deepEqual(described.argv, ['wslc', 'run', '--rm', '--memory', '400m', '-v', '/work/app:/src', '-w', '/src', WSLC_IMAGE])
  assert.deepEqual(described.container, { mode: 'image' })
  assert.equal(containerCommandLine(described.container), '')
  assert.deepEqual(containerTail(described.container), [])
})

test('isContainerKind 只认三种容器 kind', () => {
  assert.equal(isContainerKind(KIND_WSLC), true)
  assert.equal(isContainerKind(KIND_DOCKER_LOCAL), true)
  assert.equal(isContainerKind(KIND_DOCKER_REMOTE), true)
  assert.equal(isContainerKind(KIND_LOCAL), false)
  assert.equal(isContainerKind(undefined), false)
})

// ---- 转义安全:参数只能以独立 argv 元素到达容器 ----

test('转义安全:命令注入样式的参数原样成为独立 argv 元素,不被拼进命令行', () => {
  const dangerous = ['$(rm -rf /)', '; shutdown', '`id`', 'a && b', 'x | y', '> /etc/passwd', '\n shutdown']
  const described = launchOf({ kind: KIND_WSLC, image: WSLC_IMAGE }, { command: 'sh', args: ['-c', 'echo', ...dangerous] })
  assert.equal(described.error, undefined)
  const tail = described.argv.slice(described.argv.indexOf(WSLC_IMAGE) + 1)
  assert.deepEqual(tail, ['sh', '-c', 'echo', ...dangerous])
  // 每个危险参数都是独立元素:没有任何一个被并进别的元素,也没有多出 shell 参与
  for (const item of dangerous) assert.equal(tail.filter((token) => token === item).length, 1)
  assert.equal(described.argv.includes('/bin/sh'), false)
})

test('转义安全:参数个数与元素边界严格等于声明,不因空白或引号被重新切词', () => {
  const args = ['a b', '  pad  ', 'tab\there', '"quoted"', "it's", '']
  const described = launchOf({ kind: KIND_DOCKER_LOCAL, image: WSLC_IMAGE }, { command: 'echo', args })
  assert.equal(described.error, undefined)
  // 镜像之后依次是命令本身与每个参数,一个不多一个不少
  assert.deepEqual(described.argv.slice(-args.length), args)
  assert.equal(described.argv.length, described.argv.indexOf(WSLC_IMAGE) + 1 + 1 + args.length)
})

test('转义安全:consoleLine 只用于展示,执行面始终是数组', () => {
  const described = launchOf({ kind: KIND_WSLC, image: WSLC_IMAGE }, { command: 'echo', args: ['a b', '$(id)'] })
  assert.equal(typeof described.consoleLine, 'string')
  assert.equal(described.consoleLine.includes('"a b"'), true)
  assert.deepEqual(described.argv.slice(-2), ['a b', '$(id)'])
})

test('containerCommandOf:结构化、整串、无命令三种形态彼此不混', () => {
  assert.deepEqual(containerCommandOf({ command: 'node', args: ['-v'] }), { mode: 'command', command: 'node', args: ['-v'] })
  assert.deepEqual(containerCommandOf({ shellCommand: 'echo hi' }), { mode: 'shell', shellCommand: 'echo hi' })
  assert.deepEqual(containerCommandOf({}), { mode: 'image' })
  assert.deepEqual(containerCommandOf({ command: '' }), { mode: 'image' })
})

// ---- 错误分支 ----

test('docker-remote 缺 host:报 environment/host,不回落本机', () => {
  const described = launchOf({ kind: KIND_DOCKER_REMOTE, image: WSLC_IMAGE, host: '' })
  assert.equal(described.error.code, 'environment/host')
  assert.equal(described.argv, undefined)
})

test('容器 kind 缺镜像:报 environment/image,不回落本机', () => {
  const described = launchOf({ kind: KIND_WSLC })
  assert.equal(described.error.code, 'environment/image')
})

test('wslc 不存在:runtime/unavailable,并说明要装什么', () => {
  const described = launchOf({ kind: KIND_WSLC, image: WSLC_IMAGE }, undefined, { available: { wslc: false, docker: true } })
  assert.equal(described.error.code, 'runtime/unavailable')
  assert.match(described.error.message, /wslc/u)
})

test('docker 不存在:runtime/unavailable,本地与远程两个 docker kind 都拒绝', () => {
  for (const environment of [
    { kind: KIND_DOCKER_LOCAL, image: WSLC_IMAGE },
    { kind: KIND_DOCKER_REMOTE, image: WSLC_IMAGE, host: 'ssh://builder' },
  ]) {
    const described = launchOf(environment, undefined, { available: { wslc: true, docker: false } })
    assert.equal(described.error.code, 'runtime/unavailable')
    assert.match(described.error.message, /docker/u)
  }
})

test('挂载源是相对路径:使用容器环境时报错,而不是把相对目录当成宿主路径', () => {
  const described = launchOf({ kind: KIND_WSLC, image: WSLC_IMAGE, volumes: [{ host: 'src', container: '/src' }] })
  assert.equal(described.error.code, 'environment/volume')
})

// ---- 路径映射 ----

test('toContainerPath:命中挂载点前缀时映射成容器内路径,未命中返回 null', () => {
  const volumes = [{ host: 'C:/work/app', container: '/src' }]
  assert.equal(toContainerPath('C:/work/app/dist/index.js', volumes, { platform: 'win32' }), '/src/dist/index.js')
  assert.equal(toContainerPath('C:\\work\\app\\dist\\index.js', volumes, { platform: 'win32' }), '/src/dist/index.js')
  assert.equal(toContainerPath('C:/work/app', volumes, { platform: 'win32' }), '/src')
  assert.equal(toContainerPath('C:/other/app/x', volumes, { platform: 'win32' }), null)
})

test('toContainerPath:按路径段判定,不做字符串前缀误命中', () => {
  const volumes = [{ host: '/work/app', container: '/src' }]
  assert.equal(toContainerPath('/work/application/x.js', volumes, { platform: 'linux' }), null)
  assert.equal(toContainerPath('/work/app/x.js', volumes, { platform: 'linux' }), '/src/x.js')
})

test('toContainerPath:盘符大小写不敏感,取最长前缀', () => {
  const volumes = [
    { host: 'c:/work', container: '/base' },
    { host: 'C:/work/app', container: '/src' },
  ]
  assert.equal(toContainerPath('C:/work/app/deep/x.js', volumes, { platform: 'win32' }), '/src/deep/x.js')
  assert.equal(toContainerPath('C:/work/other/y.js', volumes, { platform: 'win32' }), '/base/other/y.js')
})

test('normalizeEnvironment:缺省是 local,容器缺省值补齐', () => {
  assert.equal(normalizeEnvironment(undefined).kind, KIND_LOCAL)
  const normalized = normalizeEnvironment({ kind: KIND_WSLC, image: WSLC_IMAGE })
  assert.equal(normalized.memory, '400m')
  assert.equal(normalized.workdir, '/src')
  assert.equal(normalized.removeOnStop, true)
  assert.deepEqual(normalized.volumes, [])
  assert.deepEqual(normalized.ports, [])
})

test('normalizeEnvironment:挂载里的 ${workspace} 展开成宿主工作目录', () => {
  const normalized = normalizeEnvironment(
    { kind: KIND_WSLC, image: WSLC_IMAGE, volumes: [{ host: '${workspace}', container: '/src' }] },
    { workspace: '/work/app' },
  )
  assert.equal(normalized.volumes[0].host, '/work/app')
})

// ---- Windows 承载 ----

test('Windows 承载:命令行直接写入正文,不经变量中转;行宽受控', () => {
  const argv = ['wslc', 'run', '--rm', '--memory', '400m', '-v', '/work/app:/src', '-w', '/src', WSLC_IMAGE, 'node', '-e', '1+1']
  const carrier = buildWindowsCarrier(argv)
  assert.equal(carrier.lines[0].startsWith('where wslc'), true)
  // 变量中转会把值里的内层引号提前闭合外层 set "..." 的引号, & 于是逃出去被当命令分隔符。
  // 实测 set "V=echo "a & b"" 会执行两条命令, 所以正文必须是直接命令行。
  assert.equal(carrier.lines.some((line) => line.includes('set "')), false)
  assert.equal(carrier.lines.some((line) => line.startsWith('cmd /c')), false)
  // 每行都远小于最小终端列宽(120),避免被 conpty 折断
  for (const line of carrier.lines) assert.equal(line.length < 100, true, `行过长: ${line}`)
  assert.equal(carrier.inner.includes('node:24-alpine'), true)
})

test('Windows 承载:批处理元字符在引号内逐字送达, % 按批处理规则写成 %%', () => {
  // 实测 cmd /c 执行该正文:node 收到的四个参数与入参逐字相同, & | < 都没有分段
  const tokens = ['a & b', '100%', 'c | d', 'e < f']
  const carrier = buildWindowsCarrier(['node', 'probe', ...tokens])
  assert.equal(carrier.lines.some((line) => line.includes('"a & b"')), true)
  assert.equal(carrier.lines.some((line) => line.includes('"100%%"')), true)
  assert.equal(carrier.lines.some((line) => line.includes('"c | d"')), true)
  assert.equal(carrier.lines.some((line) => line.includes('"e < f"')), true)
})

test('Windows 承载:含空格或引号的参数在正文里被引号包住,空参数不被丢', () => {
  const carrier = buildWindowsCarrier(['wslc', 'run', 'img', 'echo', 'a b', '"q"', ''])
  assert.equal(carrier.inner.includes('"a b"'), true)
  assert.equal(carrier.inner.includes('"""q"""'), true)
})

// ---- 宿主机探测与镜像清单 ----

// 逐字模拟子进程的两种事件:data(可多次)与 exit。data 用 microtask 入队、exit 用 timer,
// 保证聚合时输出已经收全。
const fakeSpawn = (replies) => {
  const calls = []
  const spawnImpl = (bin, args) => {
    calls.push([bin, ...args])
    const reply = replies[`${bin} ${args.join(' ')}`] ?? replies[bin] ?? { code: 1, stdout: '', stderr: 'not found' }
    const exitHandlers = []
    const outEvent = (text, name) => ({
      on: (event, fn) => {
        if (event !== 'data' || !text) return
        queueMicrotask(() => fn(text))
      },
      name,
    })
    const child = {
      stdout: outEvent(reply.stdout, 'stdout'),
      stderr: outEvent(reply.stderr, 'stderr'),
      on: (event, fn) => { if (event === 'exit') exitHandlers.push(fn) },
      kill: () => {},
    }
    // data 事件先于 exit 入队,保证聚合时输出已经收全
    setTimeout(() => { for (const fn of exitHandlers) fn(reply.code ?? 0) }, 2)
    return child
  }
  return { spawnImpl, calls }
}

test('probeContainerTools:按 --version 判定可用与版本', async () => {
  const { spawnImpl, calls } = fakeSpawn({
    'wslc --version': { code: 0, stdout: 'wslc 3.0.5.0\n' },
    'wsl --version': { code: 0, stdout: 'WSL 版本: 3.0.5.0\n内核版本: 6.18.58.1-1\n' },
    'docker --version': { code: 0, stdout: 'Docker version 27.3.1, build abc\n' },
  })
  const probed = await probeContainerTools({ spawnImpl, platform: 'win32' })
  // 三个工具各探一次:wsl 供裸机 run 用,不是容器工具但仍走同一次探测
  assert.deepEqual(calls.sort(), [['docker', '--version'], ['wsl', '--version'], ['wslc', '--version']])
  assert.equal(probed.wslc.available, true)
  assert.equal(probed.wslc.version, '3.0.5.0')
  assert.equal(probed.wsl.available, true)
  // wsl.exe 的 --version 是中文多行正文,取第一处版本号
  assert.equal(probed.wsl.version, '3.0.5.0')
  assert.equal(probed.docker.available, true)
  assert.equal(probed.docker.version, '27.3.1')
})

test('probeContainerTools:命令不存在时不可用,并带上失败原因', async () => {
  const { spawnImpl } = fakeSpawn({})
  const probed = await probeContainerTools({ spawnImpl, platform: 'win32' })
  assert.equal(probed.wslc.available, false)
  assert.equal(probed.wslc.version, null)
  assert.notEqual(probed.wslc.error, undefined)
  assert.equal(probed.docker.available, false)
  assert.notEqual(probed.docker.error, undefined)
})

// 镜像清单的解析结果按行记账:真实 `--format` 输出是两列(仓库:标签 与 镜像 ID)。
test('parseImages:每行一条记录,包含仓库与标签两部分', () => {
  const images = parseImages('alpine:3.21\tabc123\ndockerproxy.net/library/node:24-alpine\tdef456\n')
  assert.equal(images.length, 2)
  assert.match(images[0].name, /^alpine:3\.21/u)
  assert.match(images[1].name, /^dockerproxy\.net\/library\/node:24-alpine/u)
})

test('parseImages:空输入回空清单,不抛错', () => {
  assert.deepEqual(parseImages(''), [])
  assert.deepEqual(parseImages(undefined), [])
})

test('listImages:本地带 --format;远程 docker 追加 -H;wslc 不接受 host', async () => {
  const reply = { code: 0, stdout: 'alpine:3.21\tabc\n' }
  const local = fakeSpawn({ docker: reply })
  await listImages('docker', { spawnImpl: local.spawnImpl, platform: 'linux' })
  assert.deepEqual(local.calls[0], ['docker', 'images', '--format', '{{.Repository}}:{{.Tag}}\t{{.ID}}'])

  const remote = fakeSpawn({ docker: reply })
  await listImages('docker', { host: 'ssh://builder', spawnImpl: remote.spawnImpl, platform: 'linux' })
  assert.deepEqual(remote.calls[0].slice(0, 3), ['docker', '-H', 'ssh://builder'])

  const wslc = fakeSpawn({ wslc: reply })
  await listImages('wslc', { host: 'ssh://builder', spawnImpl: wslc.spawnImpl, platform: 'linux' })
  assert.equal(wslc.calls[0].includes('-H'), false)
})

test('listImages:失败时回 available=false 与原因,不抛错', async () => {
  const { spawnImpl } = fakeSpawn({ docker: { code: 1, stderr: 'Cannot connect to the Docker daemon' } })
  const listed = await listImages('docker', { spawnImpl, platform: 'linux' })
  assert.equal(listed.available, false)
  assert.match(String(listed.error), /daemon|Cannot/u)
})

test('testRemoteHosts:逐主机回报服务端版本与失败原因', async () => {
  const { spawnImpl, calls } = fakeSpawn({
    'docker -H ssh://ok version --format {{.Server.Version}}': { code: 0, stdout: '27.3.1\n' },
    'docker -H ssh://bad version --format {{.Server.Version}}': { code: 1, stderr: 'permission denied' },
  })
  const results = await testRemoteHosts(['ssh://ok', 'ssh://bad'], { spawnImpl, platform: 'linux' })
  assert.equal(calls.length, 2)
  assert.deepEqual(results[0], { host: 'ssh://ok', ok: true, serverVersion: '27.3.1' })
  assert.equal(results[1].ok, false)
  assert.match(String(results[1].error), /permission/u)
})