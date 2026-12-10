// 运行环境(environment.mjs)的纯函数与构造面测试。
// 覆盖五种 kind 的命令形态、转义安全、错误分支、路径映射与镜像/主机探测。
// docker-remote 的形态是"经 ssh 在远端执行 docker":宿主侧 argv 以 ssh 开头、远端命令整段占一个元素,
// 与 wslc / docker-local 的逐项直传不同。真实 docker 上的行为见 test/docker-live.test.mjs(不在 npm test 内)。
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildEnvironmentLaunch,
  buildWindowsCarrier,
  containerCommandLine,
  containerCommandOf,
  containerNameFor,
  containerTail,
  isContainerKind,
  listImages,
  normalizeEnvironment,
  parseImages,
  parseSshHost,
  probeContainerTools,
  quoteForRemoteSh,
  remoteCommandLine,
  sshPrefix,
  stopRemoveArgv,
  testRemoteHosts,
  toContainerPath,
  CONTAINER_NAME,
  KIND_DOCKER_LOCAL,
  KIND_DOCKER_REMOTE,
  KIND_LOCAL,
  KIND_WSLC,
} from '../src/lib/environment.mjs'

const WSLC_IMAGE = 'node:24-alpine'
const REMOTE_HOST = 'ssh://builder'
// 远端形态的 workspace 是远端主机上的路径:本机 workspace 在远端不存在
const REMOTE_WORKSPACE = '/work/app'

const launchOf = (environment, spec = { command: 'node', args: ['-e', '1+1'] }, options = {}) =>
  buildEnvironmentLaunch(environment, spec, {
    platform: 'linux',
    workspace: '/work/app',
    available: { wslc: true, docker: true, ssh: true },
    containerId: 'c1',
    ...options,
  })

// 远端形态:宿主是 Windows(本机),远端是 posix
const remoteOf = (environment, spec, options = {}) => launchOf({ kind: KIND_DOCKER_REMOTE, ...environment }, spec, {
  platform: 'win32',
  workspace: REMOTE_WORKSPACE,
  ...options,
})

// ---- 五种 kind 的 argv 构造 ----

test('local 环境(缺省与显式)都退回本机命令,不带容器参数', () => {
  for (const environment of [undefined, { kind: KIND_LOCAL }]) {
    const described = launchOf(environment)
    assert.equal(described.kind, KIND_LOCAL)
    assert.equal(described.error, undefined)
    assert.deepEqual(described.argv, ['node', '-e', '1+1'])
  }
})

test('wslc 环境:argv 逐个元素直传,--rm、--memory 与 --name 在前,镜像与命令在后', () => {
  const described = launchOf({ kind: KIND_WSLC, image: WSLC_IMAGE })
  assert.equal(described.error, undefined)
  assert.deepEqual(described.argv, [
    'wslc', 'run', '--rm', '--memory', '400m', '--name', 'rd-c1-node', '-v', '/work/app:/src', '-w', '/src', WSLC_IMAGE, 'node', '-e', '1+1',
  ])
  assert.deepEqual(described.container, { mode: 'command', command: 'node', args: ['-e', '1+1'] })
})

test('docker-local 环境:同一套参数换到 docker 二进制,不带 -H', () => {
  const described = launchOf({ kind: KIND_DOCKER_LOCAL, image: WSLC_IMAGE })
  assert.equal(described.error, undefined)
  assert.equal(described.argv[0], 'docker')
  // 与 wslc 的差异只在二进制名:其余参数逐项相同
  const wslc = launchOf({ kind: KIND_WSLC, image: WSLC_IMAGE })
  assert.deepEqual(described.argv.slice(1), wslc.argv.slice(1))
  for (const token of ['run', '--rm', '--memory', '400m', '--name', '-w', '/src']) {
    assert.equal(described.argv.includes(token), true, `缺少 ${token}`)
  }
  // 本机 docker 不消费 host:写了也进不了命令
  const withHost = launchOf({ kind: KIND_DOCKER_LOCAL, image: WSLC_IMAGE, host: 'ssh://builder' })
  assert.equal(withHost.argv.includes('-H'), false)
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
  const remote = remoteOf({ image: WSLC_IMAGE, host: REMOTE_HOST })
  assert.equal(remote.error, undefined)
  assert.equal(remote.remote.argv.includes(`${REMOTE_WORKSPACE}:/src`), false)
})

test('docker-remote 环境:宿主侧 argv 以 ssh 开头,远端命令整段是一个元素', () => {
  const described = remoteOf({ image: WSLC_IMAGE, host: 'ssh://me@builder' })
  assert.equal(described.error, undefined)
  assert.equal(described.kind, KIND_DOCKER_REMOTE)
  assert.equal(described.bin, 'ssh')
  assert.deepEqual(described.argv.slice(0, 7), ['ssh', '-o', 'BatchMode=yes', '-o', 'LogLevel=ERROR', 'me@builder', '--'])
  // 远端命令是"一条命令行":ssh 把它交给远端登录 shell,由 shell 再解析一次
  assert.equal(described.argv.length, 8)
  const remoteLine = described.argv[7]
  assert.equal(remoteLine.startsWith('docker run --rm --memory 400m --name rd-c1-node '), true)
  // 尾部还挂着退出清容:容器退出后远端 shell 自己删掉自己,
  // 并把容器退出码原样交回(rc=$? → exit $rc),否则 ssh 的退出码会变成清容命令的
  assert.match(remoteLine, /; rc=\$\?; docker rm -f rd-c1-node >\/dev\/null 2>&1; exit \$rc$/u)
  // 本机不需要 docker CLI:远端那条 docker 不出现在宿主 argv 的独立元素里
  assert.equal(described.argv.includes('docker'), false)
  assert.deepEqual(described.remote.argv.slice(0, 2), ['docker', 'run'])
  assert.equal(described.remote.removeOnExit, 'docker rm -f rd-c1-node >/dev/null 2>&1')
})

test('docker-remote 环境:ssh 端口写进 -p,主机名原样成目的地', () => {
  const described = remoteOf({ image: WSLC_IMAGE, host: 'ssh://me@builder:2222' })
  assert.equal(described.error, undefined)
  assert.deepEqual(described.argv.slice(0, 9), ['ssh', '-o', 'BatchMode=yes', '-o', 'LogLevel=ERROR', '-p', '2222', 'me@builder', '--'])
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
  assert.deepEqual(described.argv, ['wslc', 'run', '--rm', '--memory', '400m', '--name', 'rd-c1-node', '-v', '/work/app:/src', '-w', '/src', WSLC_IMAGE])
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

// ---- 容器名:清理的唯一凭据 ----

test('容器名:缺省按实例 id 与镜像生成,形态落在 docker 允许的字符集内', () => {
  assert.equal(containerNameFor('api#3', 'node:24-alpine'), 'rd-api-3-node')
  assert.equal(containerNameFor('', 'registry.local:5000/team/app:1.0'), 'rd-run-app')
  assert.match(containerNameFor('x'.repeat(80), 'alpine:latest'), CONTAINER_NAME)
})

test('容器名:声明值必须过严格规则,否则拒绝构造命令', () => {
  // 名字会进 `docker rm -f <name>`:空白、分号、斜杠都可能把清理指向别处
  for (const name of ['bad name', 'a;b', '../x', '-x']) {
    const described = launchOf({ kind: KIND_WSLC, image: WSLC_IMAGE, name })
    assert.equal(described.error.code, 'environment/name', name)
    assert.equal(described.argv, undefined)
  }
  // 空串表示"没声明",回落默认名
  assert.equal(launchOf({ kind: KIND_WSLC, image: WSLC_IMAGE, name: '' }).error, undefined)
  const declared = launchOf({ kind: KIND_WSLC, image: WSLC_IMAGE, name: 'my-app_1' })
  assert.equal(declared.argv[declared.argv.indexOf('--name') + 1], 'my-app_1')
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

// ---- 远端那一层引用 ----

test('远端引用:白名单外的 token 一律单引号包裹,内部单引号写成三段落', () => {
  for (const token of ['$(whoami)', '; shutdown', 'a & b', 'a b', '$HOME', '`id`', 'x;y', '']) {
    const quoted = quoteForRemoteSh(token)
    assert.equal(quoted.startsWith("'") && quoted.endsWith("'"), true, `${JSON.stringify(token)} 应当被单引号包住,实际 ${quoted}`)
  }
  assert.equal(quoteForRemoteSh("it's"), `'it'\\''s'`)
  // 绝对安全的字符裸写:引用只为隔开语法,不给干净的 token 添乱
  assert.equal(quoteForRemoteSh('docker'), 'docker')
  assert.equal(quoteForRemoteSh('/srv/app:/src:ro'), '/srv/app:/src:ro')
})

test('远端引用:整条命令行按 sh 规则引用后,每个 token 在远端 shell 里还原成同一个词', () => {
  const argv = ['docker', 'run', '--rm', 'alpine:latest', 'echo', '$(whoami)', '; shutdown', 'a & b', "it's"]
  const line = remoteCommandLine(argv)
  assert.equal(line, `docker run --rm alpine:latest echo '$(whoami)' '; shutdown' 'a & b' 'it'\\''s'`)
  // 单引号之外没有 $()、反引号、分号、& 裸露
  const outside = line.replace(/'[^']*'/gu, '').replace(/\\''/gu, '')
  assert.equal(/[$`;&|<>]/u.test(outside), false, outside)
})

test('远端引用:容器内的命令与参数不含本机 shell 参与,远端 argv 直传 docker run', () => {
  const described = remoteOf({ image: 'alpine:latest', host: REMOTE_HOST }, { command: 'echo', args: ['$(whoami)', '; shutdown', 'a & b'] })
  assert.equal(described.error, undefined)
  // 拆开看:远端 argv 的尾部就是用户声明的三个参数,逐字
  assert.deepEqual(described.remote.argv.slice(-3), ['$(whoami)', '; shutdown', 'a & b'])
  // 宿主侧只有一个元素承载远端命令,容器 argv 没有任何一层落进本机 shell
  assert.equal(described.argv.length, 8)
})

// ---- 主机地址 ----

test('parseSshHost:ssh:// 前缀、用户、端口都认,裸主机名也认', () => {
  assert.deepEqual(parseSshHost('ssh://me@builder'), { ok: true, user: 'me', host: 'builder', port: null })
  assert.deepEqual(parseSshHost('ssh://me@builder:2222'), { ok: true, user: 'me', host: 'builder', port: 2222 })
  assert.deepEqual(parseSshHost('builder'), { ok: true, user: '', host: 'builder', port: null })
  assert.deepEqual(parseSshHost('me@10.0.0.5'), { ok: true, user: 'me', host: '10.0.0.5', port: null })
})

test('parseSshHost:非 ssh 地址、选项注入、路径与坏端口都被拒绝', () => {
  const bad = ['tcp://10.0.0.5:2375', 'unix:///var/run/docker.sock', '-oProxyCommand=x', 'ssh://-o@x', 'a/b', 'ssh://h:', 'ssh://h:0', 'ssh://h:70000', 'ssh://[::1]', '']
  for (const host of bad) {
    const parsed = parseSshHost(host)
    assert.equal(parsed.ok, false, `${host} 不该被接受`)
    assert.equal(parsed.code, 'environment/host')
  }
})

test('sshPrefix:BatchMode 与 -- 固定在命令里', () => {
  const prefix = sshPrefix('ssh://me@builder')
  assert.deepEqual(prefix.argv, ['ssh', '-o', 'BatchMode=yes', '-o', 'LogLevel=ERROR', 'me@builder', '--'])
})

// ---- 停止清容 ----

test('stopRemoveArgv:远端清容命令是 ssh + docker rm -f <name>', () => {
  const planned = stopRemoveArgv({ kind: KIND_DOCKER_REMOTE, host: 'ssh://me@builder', name: 'rd-c1-node' })
  assert.equal(planned.ok, true)
  assert.deepEqual(planned.argv, ['ssh', '-o', 'BatchMode=yes', '-o', 'LogLevel=ERROR', 'me@builder', '--', 'docker', 'rm', '-f', 'rd-c1-node'])
})

test('stopRemoveArgv:缺名与非法名都拒绝,绝不发出没有目标或目标可疑的 rm', () => {
  assert.equal(stopRemoveArgv({ kind: KIND_DOCKER_REMOTE, host: 'ssh://me@builder', name: '' }).code, 'environment/name')
  assert.equal(stopRemoveArgv({ kind: KIND_DOCKER_REMOTE, host: 'ssh://me@builder', name: 'a b' }).code, 'environment/name')
  // 本机形态不需要也不允许走这条清理
  assert.equal(stopRemoveArgv({ kind: KIND_WSLC, image: WSLC_IMAGE, name: 'x' }).code, 'environment/kind')
})

// ---- 错误分支 ----

test('docker-remote 缺 host:报 environment/host,不回落本机', () => {
  const described = remoteOf({ image: WSLC_IMAGE, host: '' })
  assert.equal(described.error.code, 'environment/host')
  assert.equal(described.argv, undefined)
})

test('docker-remote 的 tcp:// 地址:报 environment/host 并说明只支持 ssh', () => {
  const described = remoteOf({ image: WSLC_IMAGE, host: 'tcp://10.0.0.5:2375' })
  assert.equal(described.error.code, 'environment/host')
  assert.match(described.error.message, /ssh/u)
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

test('docker 不存在:docker-local 拒绝;docker-remote 只看 ssh,不看 docker', () => {
  const local = launchOf({ kind: KIND_DOCKER_LOCAL, image: WSLC_IMAGE }, undefined, { available: { wslc: true, docker: false, ssh: true } })
  assert.equal(local.error.code, 'runtime/unavailable')
  assert.match(local.error.message, /docker/u)
  // 本机没有 docker CLI 也能用 docker-remote:这是改造的核心结论
  const remote = remoteOf({ image: WSLC_IMAGE, host: REMOTE_HOST }, undefined, { available: { wslc: true, docker: false, ssh: true } })
  assert.equal(remote.error, undefined)
  assert.equal(remote.bin, 'ssh')
  // 缺 ssh 才是 docker-remote 的前置条件
  const noSsh = remoteOf({ image: WSLC_IMAGE, host: REMOTE_HOST }, undefined, { available: { ssh: false } })
  assert.equal(noSsh.error.code, 'runtime/unavailable')
  assert.match(noSsh.error.message, /ssh/u)
})

test('挂载源是相对路径且没有 workspace:报错,而不是把相对目录当成宿主路径', () => {
  const described = launchOf({ kind: KIND_WSLC, image: WSLC_IMAGE, volumes: [{ host: 'src', container: '/src' }] }, undefined, { workspace: '' })
  assert.equal(described.error.code, 'environment/volume')
})

test('docker-remote 的挂载源是本机盘符路径:拒绝,并说明远端路径语义', () => {
  // 本机 workspace 的路径在远端不存在:这类配置在构造期就挡住,不要等容器起来才报目录缺失
  const described = remoteOf({ image: WSLC_IMAGE, host: REMOTE_HOST, volumes: [{ host: 'C:/Users/me/app', container: '/src' }] })
  assert.equal(described.error.code, 'environment/volume')
  assert.match(described.error.message, /远端/u)
  // 远端绝对路径原样进 -v,不经过本机 resolve 归一
  const fine = remoteOf({ image: WSLC_IMAGE, host: REMOTE_HOST, volumes: [{ host: '/srv/app', container: '/src' }] })
  assert.equal(fine.error, undefined)
  assert.equal(fine.remote.argv.includes('/srv/app:/src'), true)
})

test('docker-remote 的挂载源相对路径:按 workspace(远端路径)拼接', () => {
  const described = remoteOf({ image: WSLC_IMAGE, host: REMOTE_HOST, volumes: [{ host: 'data', container: '/data' }] }, undefined, { workspace: '/srv/app' })
  assert.equal(described.error, undefined)
  assert.equal(described.remote.argv.includes('/srv/app/data:/data'), true)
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
  assert.equal(normalized.name, '')
  assert.deepEqual(normalized.volumes, [])
  assert.deepEqual(normalized.ports, [])
})

test('normalizeEnvironment:host 只属于 docker-remote,其余 kind 归一后不带这个字段', () => {
  assert.equal(normalizeEnvironment({ kind: KIND_DOCKER_REMOTE, image: WSLC_IMAGE, host: 'ssh://x' }).host, 'ssh://x')
  for (const kind of [KIND_WSLC, KIND_DOCKER_LOCAL]) {
    assert.equal('host' in normalizeEnvironment({ kind, image: WSLC_IMAGE, host: 'ssh://x' }), false, kind)
  }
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
  // 内层双引号按 MSVCRT 规则写成 \"(而不是 ""):后者在 cmd 的引号配对里会把 -c 之后的整段吞成一段
  assert.equal(carrier.inner.includes('\\"q\\"'), true)
  // 空参数写成 ""(紧挨着的两个引号),cmd 与 MSVCRT 都会保留这个空参数的位置
  assert.equal(carrier.inner.endsWith('""'), true, carrier.inner)
})

test('Windows 承载:引号内不加 ^ 转义(实测 ^ 会被原样带进参数), 引号外的元字符才加 ^', () => {
  // 远端命令整段是一个元素:里面有单引号包住的 ; & 与外层的 ; docker rm
  const remoteArgv = [
    'ssh', '-o', 'BatchMode=yes', 'host', '--',
    "docker run --rm --name rd-x alpine echo '$(whoami)' '; shutdown' 'a & b'; docker rm -f rd-x",
  ]
  const carrier = buildWindowsCarrier(remoteArgv)
  // 引号内的内容原样:没有 ^ 混进来(实测 `'a ^& b'` 会让容器收到带 ^ 的参数)
  assert.equal(carrier.inner.includes("'a & b'"), true, carrier.inner)
  assert.equal(carrier.inner.includes("'$(whoami)'"), true, carrier.inner)
  assert.equal(carrier.inner.includes('^^'), false)
  assert.equal(carrier.inner.includes('^& b'), false)
  // 引号之外的 & 必须转义:否则 cmd 会把 "…' 与 '…" 当成两条命令
  assert.equal(carrier.inner.startsWith('ssh -o BatchMode=yes host -- "'), true)
})

// ---- 宿主机探测与镜像清单 ----

// 逐字模拟子进程的三种事件:data(可多次)、exit、error(命令不存在)。
// data 用 microtask 入队、exit 用 timer,保证聚合时输出已经收全。
// 未被 replies 覆盖的命令按"命令不存在"处理(触发 error 事件),与真实 spawn 的 ENOENT 一致——
// 探测面新增一个工具时,老用例不该因为没给新工具的应答而静默拿到 exit 0。
const fakeSpawn = (replies) => {
  const calls = []
  const spawnImpl = (bin, args) => {
    calls.push([bin, ...args])
    // 允许按整串命令行匹配(远端形态只有一次调用,命令很长)
    const key = `${bin} ${args.join(' ')}`
    const reply = replies[key] ?? replies[bin] ?? null
    const exitHandlers = []
    const errorHandlers = []
    const outEvent = (text) => ({
      on: (event, fn) => {
        if (event !== 'data' || !text) return
        queueMicrotask(() => fn(text))
      },
    })
    const child = {
      stdout: outEvent(reply?.stdout),
      stderr: outEvent(reply?.stderr),
      on: (event, fn) => {
        if (event === 'exit') exitHandlers.push(fn)
        if (event === 'error') errorHandlers.push(fn)
      },
      kill: () => {},
    }
    setTimeout(() => {
      if (reply === null) {
        for (const fn of errorHandlers) fn(new Error(`spawn ${bin} ENOENT`))
        return
      }
      for (const fn of exitHandlers) fn(reply.code ?? 0)
    }, 2)
    return child
  }
  return { spawnImpl, calls }
}

test('probeContainerTools:按 --version 判定可用与版本,ssh 的版本打在 stderr 上也能读到', async () => {
  const { spawnImpl, calls } = fakeSpawn({
    'wslc --version': { code: 0, stdout: 'wslc 3.0.5.0\n' },
    'wsl --version': { code: 0, stdout: 'WSL 版本: 3.0.5.0\n内核版本: 6.18.58.1-1\n' },
    'docker --version': { code: 0, stdout: 'Docker version 27.3.1, build abc\n' },
    'ssh -V': { code: 0, stderr: 'OpenSSH_9.5p1, OpenSSL 3.0.13\n' },
  })
  const probed = await probeContainerTools({ spawnImpl, platform: 'win32' })
  // 四个工具各探一次:wsl 供裸机 run 用,ssh 供 docker-remote 用,都不是容器工具但仍走同一次探测
  assert.deepEqual(calls.sort(), [['docker', '--version'], ['ssh', '-V'], ['wsl', '--version'], ['wslc', '--version']])
  assert.equal(probed.wslc.available, true)
  assert.equal(probed.wslc.version, '3.0.5.0')
  assert.equal(probed.wsl.available, true)
  // wsl.exe 的 --version 是中文多行正文,取第一处版本号
  assert.equal(probed.wsl.version, '3.0.5.0')
  assert.equal(probed.docker.available, true)
  assert.equal(probed.docker.version, '27.3.1')
  assert.equal(probed.ssh.available, true)
  // ssh -V 的正文是 OpenSSH_9.5p1, OpenSSL 3.0.13:取第一处完整三段版本号即为 OpenSSH 自身版本
  assert.equal(probed.ssh.version, '3.0.13')
})

test('probeContainerTools:命令不存在时不可用,并带上失败原因', async () => {
  const { spawnImpl } = fakeSpawn({})
  const probed = await probeContainerTools({ spawnImpl, platform: 'win32' })
  assert.equal(probed.wslc.available, false)
  assert.equal(probed.wslc.version, null)
  assert.notEqual(probed.wslc.error, undefined)
  assert.equal(probed.docker.available, false)
  assert.notEqual(probed.docker.error, undefined)
  assert.equal(probed.ssh.available, false)
  // ssh 的缺失提示要指向 ssh 与远端 docker,而不是"装 docker CLI"
  assert.match(probed.ssh.error, /ssh/u)
  assert.match(probed.ssh.error, /docker/u)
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

test('listImages:本地带 --format;远端 docker 走 ssh 远端执行;wslc 不接受 host', async () => {
  const reply = { code: 0, stdout: 'alpine:3.21\tabc\n' }
  // 本地形态只调 docker:给 docker 键即可(其余命令一律 ENOENT)
  const local = fakeSpawn({ docker: reply })
  await listImages('docker', { spawnImpl: local.spawnImpl, platform: 'linux' })
  assert.deepEqual(local.calls[0], ['docker', 'images', '--format', '{{.Repository}}:{{.Tag}}\t{{.ID}}'])

  const remoteLine = "docker images --format '{{.Repository}}:{{.Tag}}\t{{.ID}}'"
  const remote = fakeSpawn({ [`ssh -o BatchMode=yes -o LogLevel=ERROR builder -- ${remoteLine}`]: reply })
  await listImages('docker', { host: 'ssh://builder', spawnImpl: remote.spawnImpl, platform: 'linux' })
  // 不再用 -H:本机没有 docker CLI 也要能读远端镜像
  assert.deepEqual(remote.calls[0], [
    'ssh', '-o', 'BatchMode=yes', '-o', 'LogLevel=ERROR', 'builder', '--', remoteLine,
  ])

  const wslc = fakeSpawn({ wslc: reply })
  const listed = await listImages('wslc', { host: 'ssh://builder', spawnImpl: wslc.spawnImpl, platform: 'linux' })
  // wslc 没有远端执行口:带 host 直接拒绝,不发进程
  assert.equal(wslc.calls.length, 0)
  assert.equal(listed.available, false)
  assert.match(String(listed.error), /wslc/u)
})

test('listImages:失败时回 available=false 与原因,不抛错', async () => {
  const { spawnImpl } = fakeSpawn({ docker: { code: 1, stderr: 'Cannot connect to the Docker daemon' } })
  const listed = await listImages('docker', { spawnImpl, platform: 'linux' })
  assert.equal(listed.available, false)
  assert.match(String(listed.error), /daemon|Cannot/u)
})

test('testRemoteHosts:逐主机回报服务端版本与失败原因,非法地址不起进程', async () => {
  const reply = { code: 0, stdout: '27.3.1\n' }
  const { spawnImpl, calls } = fakeSpawn({
    "ssh -o BatchMode=yes -o LogLevel=ERROR ok -- docker version --format '{{.Server.Version}}'": reply,
    "ssh -o BatchMode=yes -o LogLevel=ERROR bad -- docker version --format '{{.Server.Version}}'": { code: 255, stderr: 'permission denied' },
  })
  const results = await testRemoteHosts(['ssh://ok', 'ssh://bad', 'tcp://x:2375'], { spawnImpl, platform: 'linux' })
  // 非法地址直接回地址错误,不发起进程
  assert.equal(calls.length, 2)
  assert.deepEqual(results[0], { host: 'ssh://ok', ok: true, serverVersion: '27.3.1' })
  assert.equal(results[1].ok, false)
  assert.match(String(results[1].error), /permission/u)
  assert.equal(results[2].ok, false)
  assert.match(String(results[2].error), /ssh/u)
})