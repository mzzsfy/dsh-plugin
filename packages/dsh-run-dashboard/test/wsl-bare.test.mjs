// WSL 裸机 run(kind=wsl-bare)的测试:命令构造、路径映射、发行版清单、容器字段拒绝与承载形态。
//
// 这一族的接口事实来自 wsl.exe 自己:`--exec, -e <CommandLine>` 收的是**一整条命令行字符串**,
// 没有逐项 argv 的入口。于是裸机 run 的 argv 末尾是一个"已经按 Linux sh 引用好"的单字符串,
// 而不是像 wslc 那样每个参数各占一个元素。本文件断言的就是这条字符串的确定形态。
//
// 构造面断言逐字确定;真实边界由文件末尾的真机用例在有发行版时验证。
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync, spawn } from 'node:child_process'

import {
  bareCommandLine,
  buildEnvironmentLaunch,
  buildBareCommandLine,
  buildWindowsCarrier,
  containerCommandOf,
  decodeWslText,
  isContainerKind,
  isRemoteKind,
  isWslKind,
  listWslDistros,
  normalizeEnvironment,
  parseWslDistros,
  probeAvailability,
  quoteForLinuxSh,
  resolveBareCwd,
  toBareLinuxPath,
  KIND_LOCAL,
  KIND_WSL_BARE,
  KIND_WSLC,
} from '../src/lib/environment.mjs'
import { validateConfiguration, loadConfigs, saveConfigs } from '../src/lib/config.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const bare = (environment, spec = { command: 'go', args: ['run', 'main.go'] }, options = {}) =>
  buildEnvironmentLaunch({ kind: KIND_WSL_BARE, ...environment }, spec, {
    platform: 'win32',
    workspace: 'C:\\work\\app',
    available: { wsl: true, wslDistros: ['Debian', 'Ubuntu'] },
    ...options,
  })

// ---- 命令构造 ----

test('wsl-bare:基本形态是 wsl --distribution <发行版> --exec <命令行>', () => {
  const described = bare({ distro: 'Debian', cwd: '/home/me/app' })
  assert.equal(described.error, undefined)
  assert.equal(described.kind, KIND_WSL_BARE)
  // --exec 之后逐项直传命令与参数,中间不插任何分隔符
  assert.deepEqual(described.argv, ['wsl', '--distribution', 'Debian', '--cd', '/home/me/app', '--exec', 'go', 'run', 'main.go'])
  // 裸机 run 没有容器形态:镜像、内存、挂载一个都不带。
  // 只查带 -- 前缀的容器选项:命令自身可能就有 run 这类子命令(go run),不能按裸词判断
  for (const token of ['--rm', '--memory', '--volume', '-v', '-p', '-w', '--publish']) {
    assert.equal(described.argv.includes(token), false, `不该出现容器参数 ${token}`)
  }
})

test('wsl-bare:声明了 user 时带 --user,--user 位于 --distribution 之后、--cd 之前', () => {
  const described = bare({ distro: 'Debian', user: 'root', cwd: '/srv' })
  assert.deepEqual(described.argv.slice(0, 7), ['wsl', '--distribution', 'Debian', '--user', 'root', '--cd', '/srv'])
})

test('wsl-bare:发行版、用户、cwd 全部省略时只剩 --exec,由 wsl 用默认发行版与默认目录', () => {
  const described = bare({})
  assert.equal(described.error, undefined)
  assert.deepEqual(described.argv, ['wsl', '--exec', 'go', 'run', 'main.go'])
  assert.equal(described.argv.includes('--distribution'), false)
  assert.equal(described.argv.includes('--user'), false)
  assert.equal(described.argv.includes('--cd'), false)
  assert.equal(described.distro, '')
  assert.equal(described.cwd, '')
})

test('wsl-bare:声明了不存在的发行版直接报错,不静默退回默认发行版', () => {
  const described = bare({ distro: 'Archlinux' })
  assert.equal(described.error.code, 'environment/distro')
  assert.equal(described.argv, undefined)
  assert.match(described.error.message, /Archlinux/u)
  assert.match(described.error.message, /Debian \/ Ubuntu/u)
})

test('wsl-bare:一个发行版都没装时,声明任何发行版都报错并说明清单为空', () => {
  const described = bare({ distro: 'Debian' }, undefined, { available: { wsl: true, wslDistros: [] } })
  assert.equal(described.error.code, 'environment/distro')
  assert.match(described.error.message, /\(无\)/u)
})

test('wsl-bare:wsl 不存在时 runtime/unavailable 并提示装什么', () => {
  const described = bare({ distro: 'Debian' }, undefined, { available: { wsl: false } })
  assert.equal(described.error.code, 'runtime/unavailable')
  assert.match(described.error.message, /wsl/u)
  assert.match(described.error.message, /wsl --install/u)
})

test('wsl-bare:没有命令时拒绝——--exec 需要一条命令行,发行版没有可回落的入口', () => {
  const described = bare({ distro: 'Debian' }, {})
  assert.equal(described.error.code, 'environment/command')
})

test('wsl-bare:containerCommandOf 的三种形态各走各的编码', () => {
  assert.equal(bareCommandLine(containerCommandOf({ command: 'go', args: ['build', './...'] })), 'go build ./...')
  // 整串命令是用户自己写的 sh 脚本:原样送进 sh,不再引用
  assert.equal(bareCommandLine(containerCommandOf({ shellCommand: 'echo a && echo b' })), 'echo a && echo b')
  assert.equal(bareCommandLine(containerCommandOf({})), '')
})

// ---- 参数引用:每个 token 先过 Linux sh 的单引号规则 ----

test('wsl-bare 引用:含空格的参数整体进单引号,sh 还原后仍是一个参数', () => {
  assert.equal(quoteForLinuxSh('/mnt/c/Program Files/app'), "'/mnt/c/Program Files/app'")
  assert.equal(quoteForLinuxSh('a b'), "'a b'")
})

test('wsl-bare 引用:& $ 反引号分号 | < > 一律进单引号,不给 sh 任何语法机会', () => {
  const dangerous = ['a & b', '$(rm -rf /)', '`id`', 'x;y', 'a | b', 'p > q', 'a<b', '$(whoami)', '${HOME}']
  for (const token of dangerous) {
    const quoted = quoteForLinuxSh(token)
    assert.equal(quoted.startsWith("'") && quoted.endsWith("'"), true, `${token} 应被单引号包住, 实际 ${quoted}`)
    assert.equal(quoted.includes('"'), false, '不使用双引号: $ 与反引号在双引号里仍会被展开')
  }
})

test("wsl-bare 引用:token 内的单引号写成 '\\'' 三段拼接", () => {
  assert.equal(quoteForLinuxSh("it's"), `'it'\\''s'`)
  assert.equal(quoteForLinuxSh("'"), `''\\'''`)
})

test('wsl-bare 引用:中文与空格进整条命令行后仍是同一个参数', () => {
  const described = bare({ distro: 'Debian' }, { command: 'echo', args: ['中文 参数', '/mnt/c/用户 目录'] })
  // argv 逐项直传, 引用只发生在 Windows 承载层
  const commandLine = described.bare.commandLine
  assert.equal(commandLine, `echo '中文 参数' '/mnt/c/用户 目录'`)
  // 整条命令行里只有一处空白分组之外的空格:两个参数各自被单引号包住
  assert.equal(commandLine.split("'").length, 5)
})

test('wsl-bare:命令与参数里的反斜杠在构造期拒绝,不让它在 sh 或 cmd 里被当成转义符吃掉', () => {
  // 反斜杠本身在实测里会出错:C:\work 这类汇入 sh 后反斜杠吃字符,在 MSVCRT 层又与引号组合转义。
  // 裸机 run 的路径一律经 toBareLinuxPath 换成正斜杠,cwd 不受这条限制
  for (const spec of [
    { command: 'cat', args: ['C:\\work\\app'] },
    { command: 'C:\\Windows\\app.exe', args: [] },
  ]) {
    const described = bare({ distro: 'Debian' }, spec)
    assert.equal(described.error.code, 'environment/backslash')
  }
  // cwd 走映射,反斜杠在配置里写没问题
  const mapped = bare({ distro: 'Debian', cwd: 'C:\\work\\app' })
  assert.equal(mapped.argv[mapped.argv.indexOf('--cd') + 1], '/mnt/c/work/app')
  assert.equal(mapped.argv[mapped.argv.length - 1].includes('\\'), false)
})

test('wsl-bare 引用:空参数也保留位置(两个引号),不因空串被丢掉', () => {
  const described = bare({ distro: 'Debian' }, { command: 'echo', args: ['', 'x'] })
  // argv 里空参数原样保留, 承载层才需要把它引用成 ''
  const at = described.argv.indexOf('--exec')
  assert.deepEqual(described.argv.slice(at), ['--exec', 'echo', '', 'x'])
  assert.equal(described.bare.commandLine, "echo '' x")
})

test('wsl-bare:--exec 之后逐项直传命令与参数', () => {
  const described = bare({ distro: 'Debian' }, { command: 'bash', args: ['-lc', 'echo $HOME'] })
  const argv = described.argv
  // command 形态逐项直传:显式写 bash -lc 就原样送进 --exec 之后, 不再包一层 sh
  const at = argv.indexOf('--exec')
  assert.deepEqual(argv.slice(at), ['--exec', 'bash', '-lc', 'echo $HOME'])
  // 不注入 -- 分隔符
  assert.equal(argv.includes('--'), false)
})

test('wsl-bare:shellCommand 形态交给 /bin/sh -c 解析', () => {
  const described = bare({ distro: 'Debian' }, { shellCommand: 'make | tee log' })
  const at = described.argv.indexOf('--exec')
  assert.deepEqual(described.argv.slice(at), ['--exec', '/bin/sh', '-c', 'make | tee log'])
})

// ---- 环境变量 ----

test('wsl-bare:env 前缀拼进同一条命令行,不单独占 argv 元素', () => {
  const described = bare({ distro: 'Debian', env: { GOFLAGS: '-mod=mod', 'A B': 'x' } }, undefined, {
    env: { PATH_PREFIX: '/opt/bin' },
  })
  const argv = described.argv
  // --exec 之后逐项排列:env 是独立的可执行文件,键值对与命令各占一个元素
  const at = argv.indexOf('--exec')
  assert.deepEqual(argv.slice(at), ['--exec', 'env', 'PATH_PREFIX=/opt/bin', 'GOFLAGS=-mod=mod', 'A B=x', 'go', 'run', 'main.go'])
})

test('wsl-bare:环境级 env 覆盖配置级同名键', () => {
  const described = bare({ distro: 'Debian', env: { A: 'environment' } }, undefined, { env: { A: 'config', B: 'config' } })
  const at = described.argv.indexOf('--exec')
  assert.deepEqual(described.argv.slice(at), ['--exec', 'env', 'A=environment', 'B=config', 'go', 'run', 'main.go'])
})

test('wsl-bare:没有 env 时命令行不带 env 前缀', () => {
  const described = bare({ distro: 'Debian' })
  const at = described.argv.indexOf('--exec')
  assert.deepEqual(described.argv.slice(at), ['--exec', 'go', 'run', 'main.go'])
  assert.equal(described.argv[described.argv.length - 1].startsWith('env '), false)
})

// ---- 路径映射 ----

test('toBareLinuxPath:盘符路径换成 /mnt/<小写盘符>,反斜杠转正斜杠', () => {
  assert.equal(toBareLinuxPath('C:\\Users\\foo\\bar', 'win32'), '/mnt/c/Users/foo/bar')
  assert.equal(toBareLinuxPath('D:\\work', 'win32'), '/mnt/d/work')
  assert.equal(toBareLinuxPath('C:/Users/foo/bar', 'win32'), '/mnt/c/Users/foo/bar')
})

test('toBareLinuxPath:盘符大小写不影响结果,一律小写挂载点', () => {
  assert.equal(toBareLinuxPath('c:\\work', 'win32'), '/mnt/c/work')
  assert.equal(toBareLinuxPath('E:\\Tool\\bin', 'win32'), '/mnt/e/Tool/bin')
})

test('toBareLinuxPath:已经是 Linux 绝对路径的一律不动', () => {
  for (const path of ['/mnt/c/Users/foo', '/home/me/app', '/']) {
    assert.equal(toBareLinuxPath(path, 'win32'), path)
  }
})

test('toBareLinuxPath:UNC 路径没有自然映射,返回 null', () => {
  assert.equal(toBareLinuxPath('\\\\server\\share\\app', 'win32'), null)
  assert.equal(toBareLinuxPath('//server/share/app', 'win32'), null)
})

test('toBareLinuxPath:空输入与相对路径返回 null,由调用方决定报错', () => {
  assert.equal(toBareLinuxPath('', 'win32'), null)
  assert.equal(toBareLinuxPath(undefined, 'win32'), null)
  assert.equal(toBareLinuxPath('work/app', 'win32'), null)
})

test('toBareLinuxPath:去掉重复分隔符与末尾分隔符', () => {
  assert.equal(toBareLinuxPath('C:\\\\work\\\\app\\\\', 'win32'), '/mnt/c/work/app')
})

test('resolveBareCwd:空的 cwd 不产生 --cd', () => {
  assert.deepEqual(resolveBareCwd('', { workspace: 'C:\\work' }), { path: '' })
  assert.deepEqual(resolveBareCwd(undefined, {}), { path: '' })
})

test('resolveBareCwd:Linux 绝对路径原样保留,Windows 盘符路径映射成 /mnt', () => {
  assert.deepEqual(resolveBareCwd('/home/me/app', { platform: 'win32' }), { path: '/home/me/app' })
  assert.deepEqual(resolveBareCwd('C:\\work\\app', { platform: 'win32' }), { path: '/mnt/c/work/app' })
})

test('resolveBareCwd:相对路径按 workspace 解析后再映射', () => {
  assert.deepEqual(
    resolveBareCwd('sub', { platform: 'win32', workspace: 'C:\\work' }),
    { path: '/mnt/c/work/sub' },
  )
})

test('resolveBareCwd:UNC 路径报 environment/cwd,不猜一个 /mnt 路径出来', () => {
  const resolved = resolveBareCwd('\\\\server\\share\\app', { platform: 'win32' })
  assert.equal(resolved.error.code, 'environment/cwd')
  assert.equal(resolved.path, undefined)
})

test('wsl-bare:配置里的 Windows cwd 落成 --cd /mnt/c/...', () => {
  const described = bare({ distro: 'Debian', cwd: 'C:\\work\\app' })
  assert.equal(described.argv[described.argv.indexOf('--cd') + 1], '/mnt/c/work/app')
  assert.equal(described.cwd, '/mnt/c/work/app')
})

test('wsl-bare:UNC cwd 在构造期就被拒绝', () => {
  const described = bare({ distro: 'Debian', cwd: '\\\\server\\share' })
  assert.equal(described.error.code, 'environment/cwd')
})

// ---- 容器字段与 kind 判定 ----

test('isContainerKind 对 wsl-bare 返回 false:wsl-bare 不是容器', () => {
  assert.equal(isContainerKind(KIND_WSL_BARE), false)
  assert.equal(isContainerKind(KIND_WSLC), true)
  assert.equal(isWslKind(KIND_WSL_BARE), true)
  assert.equal(isWslKind(KIND_WSLC), true)
  assert.equal(isWslKind(KIND_LOCAL), false)
  assert.equal(isRemoteKind(KIND_WSL_BARE), true)
  assert.equal(isRemoteKind(KIND_LOCAL), false)
})

test('normalizeEnvironment:wsl-bare 只补 distro/user/cwd/env,不产出容器默认值', () => {
  const normalized = normalizeEnvironment({ kind: KIND_WSL_BARE })
  assert.deepEqual(normalized, { kind: KIND_WSL_BARE, distro: '', user: '', cwd: '', env: {} })
  assert.equal('memory' in normalized, false)
  assert.equal('image' in normalized, false)
  assert.equal('workdir' in normalized, false)
})

test('normalizeEnvironment:wsl-bare 的字符串字段去首尾空白,非法形态回落空串', () => {
  const normalized = normalizeEnvironment({ kind: KIND_WSL_BARE, distro: '  Debian  ', user: 42, cwd: null })
  assert.equal(normalized.distro, 'Debian')
  assert.equal(normalized.user, '')
  assert.equal(normalized.cwd, '')
})

test('wsl-bare 运行期兜底:环境对象里混进容器字段时报 config/environment-field', () => {
  // 配置校验已拦住这几种写法,但环境也可能在代码里直接构造,构造期必须同样拒绝
  for (const extra of [{ image: 'node:24' }, { memory: '400m' }, { volumes: [] }, { ports: [] }]) {
    const described = buildEnvironmentLaunch({ kind: KIND_WSL_BARE, distro: 'Debian', ...extra }, { command: 'go' }, {
      platform: 'win32',
      available: { wsl: true },
    })
    assert.equal(described.error.code, 'config/environment-field', JSON.stringify(extra))
    assert.match(described.error.message, new RegExp(Object.keys(extra)[0], 'u'))
  }
})

test('wsl-bare:--user 拒绝以 - 开头的值,避免被 wsl.exe 当成选项', () => {
  const described = bare({ distro: 'Debian', user: '--help' })
  assert.equal(described.error.code, 'environment/user')
})

// ---- 配置校验 ----

const CONFIG = (environment) => ({
  id: 'bare',
  run: { command: 'go', args: ['run', 'main.go'] },
  environment,
})

const validate = (environment, platform = 'win32') => validateConfiguration(CONFIG(environment), { platform, index: 0 })

test('配置校验:wsl-bare 的合法声明通过,归一后只留四个字段', () => {
  const result = validate({ kind: KIND_WSL_BARE, distro: 'Debian', user: 'root', cwd: '/mnt/c/work', env: { A: '1' } })
  assert.equal(result.ok, true)
  assert.deepEqual(result.value.environment, { kind: KIND_WSL_BARE, distro: 'Debian', user: 'root', cwd: '/mnt/c/work', env: { A: '1' } })
})

test('配置校验:image / memory / volumes / ports 逐个报 config/environment-field', () => {
  const cases = [
    { image: 'node:24' },
    { memory: '400m' },
    { volumes: [{ host: '/a', container: '/b' }] },
    { ports: [{ host: 8080, container: 80 }] },
  ]
  for (const extra of cases) {
    const result = validate({ kind: KIND_WSL_BARE, ...extra })
    assert.equal(result.ok, false, JSON.stringify(extra))
    assert.equal(result.error.code, 'config/environment-field')
    assert.match(result.error.path, /^configurations\[0\]\.environment\./u)
    assert.match(result.error.message, /wsl-bare/u)
  }
})

test('配置校验:workdir / removeOnStop / host 同样是容器概念,一并拒绝', () => {
  for (const extra of [{ workdir: '/src' }, { removeOnStop: true }, { host: 'ssh://x' }]) {
    const result = validate({ kind: KIND_WSL_BARE, ...extra })
    assert.equal(result.ok, false, JSON.stringify(extra))
    assert.equal(result.error.code, 'config/environment-field')
  }
})

test('配置校验:distro 与 user 的形态受约束', () => {
  assert.equal(validate({ kind: KIND_WSL_BARE, distro: 'bad name' }).error.code, 'config/environment-distro')
  assert.equal(validate({ kind: KIND_WSL_BARE, user: '-root' }).error.code, 'config/environment-user')
  assert.equal(validate({ kind: KIND_WSL_BARE, distro: 3 }).error.code, 'config/type')
})

test('配置校验:cwd 接受 Linux 绝对路径与 Windows 盘符,拒绝 UNC 与相对路径', () => {
  assert.equal(validate({ kind: KIND_WSL_BARE, cwd: '/home/me' }).ok, true)
  assert.equal(validate({ kind: KIND_WSL_BARE, cwd: 'C:\\work' }).ok, true)
  assert.equal(validate({ kind: KIND_WSL_BARE, cwd: '\\\\server\\share' }).error.code, 'config/environment-path')
  assert.equal(validate({ kind: KIND_WSL_BARE, cwd: 'relative/dir' }).error.code, 'config/environment-path')
})

test('配置校验:容器环境里写 distro 是无效字段', () => {
  const result = validate({ kind: KIND_WSLC, image: 'node:24', distro: 'Debian' })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'config/environment-field')
  assert.match(result.error.path, /\.distro$/u)
})

test('配置校验:local 写了 wsl-bare 字段也被拒', () => {
  const result = validate({ kind: KIND_LOCAL, distro: 'Debian' })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'config/environment-kind')
  assert.match(result.error.path, /\.distro$/u)
})

test('配置校验:容器环境归一后落盘再读回来仍然合法(归一产物自身能通过校验)', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-roundtrip-'))
  try {
    const saved = await saveConfigs(workspace, {
      version: '1',
      configurations: [{ id: 'wslc', run: { command: 'node', args: ['a.js'] }, environment: { kind: KIND_WSLC, image: 'node:24-alpine' } }],
    }, { platform: 'win32' })
    assert.equal(saved.ok, true)
    // 落盘的是归一形态(host 缺省空串):读回来必须还能通过,否则保存一次就再也打不开
    const loaded = await loadConfigs(workspace, { platform: 'win32' })
    assert.equal(loaded.ok, true, JSON.stringify(loaded.error))
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('配置校验:整份配置文档里 wsl-bare 与 wslc 并存都通过', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-bare-'))
  try {
    const saved = await saveConfigs(workspace, {
      version: '1',
      configurations: [
        { id: 'container', run: { command: 'node', args: ['a.js'] }, environment: { kind: KIND_WSLC, image: 'node:24-alpine' } },
        { id: 'bare', run: { command: 'go', args: ['run', '.'] }, environment: { kind: KIND_WSL_BARE, distro: 'Debian' } },
      ],
    }, { platform: 'win32' })
    assert.equal(saved.ok, true)
    const loaded = await loadConfigs(workspace, { platform: 'win32' })
    assert.equal(loaded.ok, true)
    assert.deepEqual(loaded.value.configurations.map((entry) => entry.environment.kind), [KIND_WSLC, KIND_WSL_BARE])
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

// ---- 发行版清单 ----

test('parseWslDistros:-l -q 的一行一个名字,去掉 BOM 与空字符', () => {
  assert.deepEqual(parseWslDistros('\uFEFFDebian\r\nUbuntu\r\n'), ['Debian', 'Ubuntu'])
  assert.deepEqual(parseWslDistros('D\u0000e\u0000b\u0000i\u0000a\u0000n\u0000\r\u0000\n\u0000'), ['Debian'])
})

test('parseWslDistros:-l -v 的输出跳过表头与版本列', () => {
  const output = '  NAME      STATE           VERSION\n* Debian    Running         2\n  Ubuntu    Stopped         2\n'
  assert.deepEqual(parseWslDistros(output), ['Debian', 'Ubuntu'])
  const chinese = '  名称      状态           版本\n* Debian    正在运行        2\n'
  assert.deepEqual(parseWslDistros(chinese), ['Debian'])
})

test('parseWslDistros:空输入回空清单', () => {
  assert.deepEqual(parseWslDistros(''), [])
  assert.deepEqual(parseWslDistros(undefined), [])
})

test('decodeWslText:UTF-16LE 输出被正确解码,不被当成 UTF-8 乱码', () => {
  const text = 'WSL 版本: 3.0.5.0\r\n内核版本: 6.18.58.1-1\r\n'
  assert.equal(decodeWslText(Buffer.from(text, 'utf16le')), text)
})

test('decodeWslText:UTF-8 输出不被误判成 UTF-16', () => {
  const text = 'Debian\nUbuntu\n'
  assert.equal(decodeWslText(Buffer.from(text, 'utf8')), text)
})

test('decodeWslText:去掉 BOM', () => {
  assert.equal(decodeWslText(Buffer.from('\uFEFFDebian\n', 'utf16le')), 'Debian\n')
})

// 逐字模拟子进程:stdout 是可多次触发的 data 事件,exit 用 timer 结算
const fakeSpawn = (reply) => {
  const calls = []
  const spawnImpl = (bin, args) => {
    calls.push([bin, ...args])
    const exitHandlers = []
    const stream = (bytes) => ({
      on: (event, fn) => {
        if (event !== 'data' || bytes === undefined || bytes.length === 0) return
        // 分两块发送:覆盖"跨 data 分块切断"的解码路径
        const half = Math.max(1, Math.floor(bytes.length / 2))
        queueMicrotask(() => fn(bytes.subarray(0, half)))
        queueMicrotask(() => fn(bytes.subarray(half)))
      },
    })
    const child = {
      stdout: stream(reply.stdout),
      stderr: stream(reply.stderr),
      on: (event, fn) => { if (event === 'exit') exitHandlers.push(fn) },
      kill: () => {},
    }
    setTimeout(() => { for (const fn of exitHandlers) fn(reply.code ?? 0) }, 2)
    return child
  }
  return { spawnImpl, calls }
}

test('listWslDistros:调 wsl -l -q,UTF-16LE 输出解成发行版名', async () => {
  const { spawnImpl, calls } = fakeSpawn({ code: 0, stdout: Buffer.from('\uFEFFDebian\r\nUbuntu\r\n', 'utf16le') })
  const listed = await listWslDistros(spawnImpl, { platform: 'win32' })
  assert.equal(listed.ok, true)
  assert.deepEqual(listed.distros, ['Debian', 'Ubuntu'])
  assert.deepEqual(calls, [['wsl', '-l', '-q']])
})

test('listWslDistros:一个发行版都没有时回 ok 与空清单,不当成故障', async () => {
  const { spawnImpl } = fakeSpawn({ code: 0, stdout: Buffer.from('', 'utf16le') })
  const listed = await listWslDistros(spawnImpl, { platform: 'win32' })
  assert.deepEqual(listed, { ok: true, distros: [] })
})

test('listWslDistros:非 0 退出但带正文(wsl 自己的提示)仍按"没有发行版"处理', async () => {
  const message = '用于 Linux 的 Windows 子系统没有已安装的分发版。\r\n'
  const { spawnImpl } = fakeSpawn({ code: -1, stderr: Buffer.from(message, 'utf16le') })
  const listed = await listWslDistros(spawnImpl, { platform: 'win32' })
  assert.equal(listed.ok, true)
  // 提示正文不是发行版名:一行中文被当成名字是解析缺陷,这里要求清单为空
  assert.deepEqual(listed.distros, [])
})

test('listWslDistros:wsl.exe 不存在时回 ok=false 与安装提示', async () => {
  // 只发生 error 事件、永不 exit:命令不存在时 node 的行为
  const spawnImpl = () => ({
    stdout: { on: () => {} },
    stderr: { on: () => {} },
    on: (event, fn) => { if (event === 'error') setTimeout(() => fn(new Error('spawn wsl ENOENT')), 1) },
    kill: () => {},
  })
  const listed = await listWslDistros(spawnImpl, { platform: 'win32' })
  assert.equal(listed.ok, false)
  assert.equal(listed.distros.length, 0)
  assert.match(listed.error, /wsl --install/u)
})

test('probeAvailability:一次探测填满 wslc / wsl / docker / 发行版清单', async () => {
  const replies = {
    'wslc --version': Buffer.from('wslc 3.0.5.0\n'),
    'wsl --version': Buffer.from('WSL 版本: 3.0.5.0\n', 'utf16le'),
    'docker --version': Buffer.from('Docker version 27.3.1\n'),
    'wsl -l -q': Buffer.from('Debian\n', 'utf16le'),
  }
  const spawnImpl = (bin, args) => {
    const key = [bin, ...args].join(' ')
    const bytes = replies[key] ?? Buffer.from('')
    const exitHandlers = []
    const stream = (data) => ({ on: (event, fn) => { if (event === 'data' && data.length > 0) queueMicrotask(() => fn(data)) } })
    const child = {
      stdout: stream(bytes),
      stderr: stream(Buffer.from('')),
      on: (event, fn) => { if (event === 'exit') exitHandlers.push(fn) },
      kill: () => {},
    }
    setTimeout(() => { for (const fn of exitHandlers) fn(key in replies ? 0 : 1) }, 2)
    return child
  }
  const available = await probeAvailability({ spawnImpl, platform: 'win32' })
  assert.equal(available.wslc, true)
  assert.equal(available.wsl, true)
  assert.equal(available.docker, true)
  assert.deepEqual(available.wslDistros, ['Debian'])
})

// ---- Windows 承载 ----

test('承载:wsl-bare 整条命令行只占一个 cmd 参数,外层双引号包住', () => {
  const described = bare({ distro: 'Debian', cwd: 'C:\\work\\app' }, { command: 'make', args: ['all', 'CC=gcc'] })
  const carrier = buildBareCommandLine(described.argv)
  // 正文是可以直接交给 cmd 的一行:-- 之后紧跟被双引号包住的整条命令行
  assert.equal(carrier.inner, 'wsl --distribution Debian --cd /mnt/c/work/app --exec make all "CC=gcc"')
  // 首行存在性检查与退出码透传与容器载体一致
  assert.equal(carrier.lines[0].startsWith('where wsl'), true)
  assert.equal(carrier.lines[carrier.lines.length - 1], 'exit /b %ERRORLEVEL%')
})

test('承载:cmd 里 /mnt/c/... 不会被改写(反斜杠不出现在裸 token 里)', () => {
  const described = bare({ distro: 'Debian', cwd: 'C:\\work\\app' }, { command: 'node', args: ['/mnt/c/work/app/index.js'] })
  const carrier = buildBareCommandLine(described.argv)
  // --cd 的值是裸 token:不含反斜杠、不含盘符冒号形态
  assert.equal(carrier.inner.includes('--cd /mnt/c/work/app'), true)
  assert.equal(carrier.inner.includes('C:\\'), false)
  // cmd 不把裸 token 里的 / 当选项前缀,反斜杠才是路径分隔符
  assert.equal(/[A-Za-z]:\\/.test(carrier.inner), false)
})

test('承载:内含 & | < > 的命令行被外层引号挡住,cmd 不分段', () => {
  const described = bare({ distro: 'Debian' }, { command: 'bash', args: ['-lc', 'a & b | c > d'] })
  const carrier = buildBareCommandLine(described.argv)
  // 承载层用双引号挡住(& | > 在 cmd 的引号内不分段),argv 直传给 wsl,不需要 sh 的单引号规则
  assert.equal(carrier.inner.includes(`"a & b | c > d"`), true)
})

test('承载:百分号按批处理规则写成 %%;已有双引号写成 ""', () => {
  const described = bare({ distro: 'Debian' }, { command: 'echo', args: ['100%', '"q"'] })
  const carrier = buildBareCommandLine(described.argv)
  assert.equal(carrier.inner.includes('100%%'), true)
  assert.equal(carrier.inner.includes('""q""'), true)
})

test('承载:中文参数原样进正文', () => {
  const described = bare({ distro: 'Debian' }, { command: 'echo', args: ['中文 参数'] })
  const carrier = buildBareCommandLine(described.argv)
  assert.equal(carrier.inner.includes('中文 参数'), true)
})

test('承载:与容器的逐 token 承载不同,裸机 argv 的 --exec 实参必须整段包起来', () => {
  // 挂载源显式给出,不依赖 workspace 的平台路径换算(测试在 Windows 上跑,node:path 会按 win32 解析)
  const containerArgv = buildEnvironmentLaunch({ kind: KIND_WSLC, image: 'node:24', volumes: [{ host: '/work/app', container: '/src' }] }, { command: 'node', args: ['-e', '1+1'] }, {
    platform: 'win32',
    workspace: 'C:\\work',
    available: { wslc: true },
  }).argv
  // 容器 argv 逐项都是独立参数:最后两个 token 各自成词,逐项承载后仍是两个 cmd 参数
  assert.equal(buildBareCommandLine(containerArgv).inner.endsWith('node -e "1+1"'), true)
  // 裸机 argv 的最后一项是整条命令行,内部有空格,必须整段包在双引号里才算一个参数
  const bareArgv = bare({ distro: 'Debian' }).argv
  const lastToken = bareArgv[bareArgv.length - 1]
  const inner = buildBareCommandLine(bareArgv).inner
  assert.equal(inner.endsWith(`"${lastToken}"`), true)
  // 整段只加了一对双引号:其余 token 都不带引号,不会被一并包进去
  assert.equal(inner.split('"').length, 3)
})

test('承载:argv 为空或不是数组时回结构化错误,不把 undefined 抛给调用方', () => {
  for (const bad of [undefined, null, [], 'go run main.go']) {
    assert.equal(buildBareCommandLine(bad).error.code, 'environment/argv', `裸机承载: ${JSON.stringify(bad)}`)
    assert.equal(buildWindowsCarrier(bad).error.code, 'environment/argv', `Windows 承载: ${JSON.stringify(bad)}`)
  }
})

// ---- 真机验证(有发行版时才跑) ----

const hasDistro = () => {
  try {
    const listed = execFileSync('wsl.exe', ['--list', '--quiet'], { encoding: 'buffer' })
    // wsl.exe 输出 UTF-16LE, 含 BOM
    const text = listed.toString('utf16le').replaceAll(String.fromCharCode(0), '')
    return text.includes('Debian')
  } catch {
    return false
  }
}

const runArgv = (argv) => new Promise((resolve) => {
  const child = spawn(argv[0], argv.slice(1), { windowsHide: true })
  let out = ''
  child.stdout.on('data', (chunk) => { out += chunk })
  child.stderr.on('data', (chunk) => { out += chunk })
  child.on('close', (code) => resolve({ code, out: out.trim() }))
})

const realLaunch = (spec) => buildEnvironmentLaunch(
  { kind: KIND_WSL_BARE, distro: 'Debian', user: 'root' },
  spec,
  { platform: 'win32', workspace: process.cwd(), available: { wsl: true } },
)

test('真机:--exec 不展开 $, 与 -- 分隔符的展开行为相反', { skip: !hasDistro() && '本机没有 Debian 发行版' }, async () => {
  const { argv, error } = realLaunch({ command: 'echo', args: ['$HOME', '$(whoami)'] })
  assert.equal(error, undefined)
  const { code, out } = await runArgv(argv)
  assert.equal(code, 0)
  // 若用了 -- 分隔符, 这里会变成 /root 与实际用户名
  assert.equal(out, '$HOME $(whoami)')
})

test('真机:空格、& |、中文、分号都按字面送达', { skip: !hasDistro() && '本机没有 Debian 发行版' }, async () => {
  const { argv } = realLaunch({ command: 'echo', args: ['a & b', 'c | d', '中文 参数', '; shutdown'] })
  const { code, out } = await runArgv(argv)
  assert.equal(code, 0)
  assert.equal(out, 'a & b c | d 中文 参数 ; shutdown')
})

test('真机:shellCommand 走 /bin/sh -c, 管道与算术生效', { skip: !hasDistro() && '本机没有 Debian 发行版' }, async () => {
  const { argv } = realLaunch({ shellCommand: 'echo one | tr a-z A-Z; echo $((1+1))' })
  const { code, out } = await runArgv(argv)
  assert.equal(code, 0)
  assert.equal(out, 'ONE' + String.fromCharCode(10) + '2')
})

test('真机:cwd 映射成 /mnt/<盘符>/... 后 pwd 落在宿主目录', { skip: !hasDistro() && '本机没有 Debian 发行版' }, async () => {
  const { argv, cwd, error } = realLaunch({ command: 'pwd' })
  assert.equal(error, undefined)
  const { code, out } = await runArgv(argv)
  assert.equal(code, 0)
  // 不声明 cwd 时用发行版默认目录(通常是 /root), 显式声明才带 --cd
  assert.equal(out.startsWith('/'), true)
  assert.equal(cwd, '')
})