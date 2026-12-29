// 内置 SDK 目录的独立核对:预期 argv 全部手写,不引用生产解析逻辑拼接,防止同源自证。
// 逐项断言版本/运行/构建三个阶段的完整命令与参数、必填缺失定位、常量结构。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { BUILTIN_SDK_PROFILES } from '../src/model/builtin-sdk-profiles.js'
import { validateSdkProfile, validateSdkValues, resolveSdkCommand, scanSdkFields, sdkCatalog, syncTargetError } from '../src/model/sdk-profile.js'
import { resolveConfigTarget } from '../src/lib/targets.mjs'
import { draftFromProfile, profileOfDraft } from '../src/client-sdk-profiles.js'

const profileOf = (id) => BUILTIN_SDK_PROFILES.find((profile) => profile.id === id)
const expectArgs = (id, stage, values, expected) => {
  const result = resolveSdkCommand(profileOf(id), stage, values)
  assert.deepEqual(result, { ok: true, command: expected[0], args: expected.slice(1) }, `${id} ${stage}`)
}

test('目录结构:全部通过同一份模型校验且为冻结的内置条目', () => {
  assert.equal(BUILTIN_SDK_PROFILES.length, 36)
  for (const profile of BUILTIN_SDK_PROFILES) {
    assert.deepEqual(validateSdkProfile(profile), { ok: true }, profile.id)
    assert.equal(profile.builtin, true, profile.id)
    assert.equal(profile.schemaVersion, 1, profile.id)
    assert.equal(typeof profile.id, 'string')
    assert.notEqual(profile.id, 'generic')
    assert.equal(profile.run !== undefined, true, `${profile.id} 必须可运行`)
  }
})

test('目录结构:标识唯一且简短', () => {
  const ids = BUILTIN_SDK_PROFILES.map((profile) => profile.id)
  assert.equal(new Set(ids).size, ids.length)
  for (const id of ids) assert.match(id, /^[a-z][a-z0-9-]*$/)
})

test('工程入口：项目工具受语言限制，模板构建不能误用，同名用户定义不接管导入', () => {
  const suggestion = { kind: 'node', command: 'pnpm', args: ['run', 'dev server'] }
  const custom = { schemaVersion: 1, id: 'node', name: '本地脚本', run: { executable: 'custom', args: [] } }
  assert.deepEqual(scanSdkFields({ sdkProfiles: [custom] }, suggestion), {})
  assert.deepEqual(scanSdkFields({}, { ...suggestion, command: 'unknown' }), {})
  const { sdkValues } = scanSdkFields({}, suggestion)
  assert.deepEqual(validateSdkValues(profileOf('node'), sdkValues), { ok: true })
  expectArgs('node', 'run', sdkValues, ['pnpm', 'run', 'dev server'])
  for (const tool of ['cargo', '../bin/tool', '', null]) {
    const result = resolveSdkCommand(profileOf('node'), 'run', { ...sdkValues, projectTool: tool })
    assert.equal(result.ok, false)
    assert.equal(result.field, 'projectTool')
  }
  const go = { projectTool: 'go', projectArgs: ['run', '.'] }
  expectArgs('go', 'run', go, ['go', 'run', '.'])
  assert.equal(resolveSdkCommand(profileOf('go'), 'build', go).ok, false)
  expectArgs('dotnet', 'run', { project: 'my app.vbproj' }, ['dotnet', 'run', '--project', 'my app.vbproj'])
})

test('rsync:本地源与 SSH 目的地保留参数边界，只更新文件，不删除远端多余文件', () => {
  const source = './my api/'
  const destination = 'deploy@build-box:/srv/my api/'
  const defaults = ['rsync', '-rtci', '--protect-args', '--exclude=.*', '--exclude=node_modules/', '--exclude=__pycache__/',
    '--exclude=venv/', '--exclude=*.pem', '--exclude=*.key', '--exclude=*.p12', '--exclude=*.pfx', '--exclude=*.ppk',
    '--exclude=id_rsa', '--exclude=id_dsa', '--exclude=id_ecdsa', '--exclude=id_ed25519', '--exclude=id_ecdsa_sk', '--exclude=id_ed25519_sk']
  expectArgs('rsync', 'version', {}, ['rsync', '--version'])
  expectArgs('rsync', 'run', { source, destination }, [...defaults, '--', source, destination])
  expectArgs('rsync', 'run', { source, destination, exclude: '' }, [...defaults, '--', source, destination])
  expectArgs('rsync', 'run', { source: 'id_parser.go', destination: 'build-box:/srv/api' }, [...defaults, '--', 'id_parser.go', 'build-box:/srv/api/'])
  const exclude = ['*.log', 'local files/', '--delete']
  expectArgs('rsync', 'run', { source: 'app.go', destination: 'box:/srv/demo/', exclude }, [
    ...defaults, '--exclude=*.log', '--exclude=local files/', '--exclude=--delete', '--', 'app.go', 'box:/srv/demo/',
  ])
  assert.equal(profileOf('rsync').build, undefined)
})

test('rsync:复制为自定义模板后排除项仍是模式而非选项或额外源', () => {
  const copy = profileOfDraft({ ...draftFromProfile(profileOf('rsync')), id: 'my-sync' })
  const values = { source: './src/', destination: 'box:/srv/demo/', exclude: ['tmp/', '--delete'] }
  const result = resolveSdkCommand(copy, 'run', values)
  assert.equal(result.ok, true)
  assert.deepEqual(result.args.slice(-5), ['--exclude=tmp/', '--exclude=--delete', '--', './src/', 'box:/srv/demo/'])
  assert.match(syncTargetError(copy, { type: 'ssh' }), /请选择本机/)
})

test('rsync:拒绝拉取、本地覆盖、越界及不明确的 SSH 目标', () => {
  const values = { source: './', destination: 'box:/srv/api/' }
  for (const [field, invalid] of Object.entries({
    source: ['box:/src/', 'C:/src/', '/src/', '../src/', 'api/../../tmp', ' ', '${workspaceFolder}/', './.ssh/', 'api/node_modules/pkg/', 'api/id_rsa', 'api/test.pem'],
    destination: ['user@box', '/tmp/local', 'C:/src/', 'box::module', '-bad:/srv/api', 'box:/', 'box:/srv/../', 'box:/a\nb'],
    exclude: [[''], ['x\ny'], ['!'], ['+ *.key'], ['- *.key'], ['${workspaceFolderBasename}'], [1], 'oops'],
  })) for (const value of invalid) {
    const result = resolveSdkCommand(profileOf('rsync'), 'run', { ...values, [field]: value })
    assert.equal(result.ok, false, String(value))
    assert.equal(result.field, field)
  }
})

test('rsync:远程实例不能让内置同步改在远端运行，同名已有用户模板不受影响', () => {
  const settings = { targets: [{ type: 'docker-local', image: 'test', targetId: 'box' }],
    sdks: [{ sdkId: 'bound', type: 'rsync', binDir: '/bin', targetId: 'box' }] }
  const config = { sdkProfileId: 'rsync', sdkId: 'bound' }
  assert.match(resolveConfigTarget(settings, config).reason, /请选择本机/)
  const custom = { schemaVersion: 1, id: 'rsync', name: '已有自定义', run: { executable: 'custom', args: [{ spread: 'exclude' }] },
    fields: [{ id: 'exclude', name: '参数', type: 'args' }] }
  settings.sdkProfiles = sdkCatalog([custom])
  const profile = settings.sdkProfiles.find(item => item.id === 'rsync')
  assert.deepEqual(resolveSdkCommand(profile, 'run', { exclude: ['a', 'b'] }), { ok: true, command: 'custom', args: ['a', 'b'] })
  assert.equal(resolveConfigTarget(settings, config).ok, true)
})

test('java:主类运行按 类路径→JVM 参数→主类→程序参数 顺序,javac 编译输出类目录', () => {
  expectArgs('java', 'version', {}, ['java', '-version'])
  expectArgs('java', 'build', {
    source: 'src/Main Java.java',
    outDir: 'out classes',
    buildArgs: ['-encoding', 'UTF-8'],
  }, ['javac', '-encoding', 'UTF-8', '-d', 'out classes', 'src/Main Java.java'])
  expectArgs('java', 'run', {
    classpath: 'out;lib/my app.jar',
    mainClass: 'com.example.Main',
    jvmArgs: ['-Xms64m', '-Dfile.encoding=UTF-8'],
    programArgs: ['--name', '张三'],
  }, ['java', '-cp', 'out;lib/my app.jar', '-Xms64m', '-Dfile.encoding=UTF-8', 'com.example.Main', '--name', '张三'])
  const missingBuildSource = resolveSdkCommand(profileOf('java'), 'build', { outDir: 'out' })
  assert.deepEqual(missingBuildSource, { ok: false, field: 'source', reason: '缺少必填字段值' })
  const missingRun = resolveSdkCommand(profileOf('java'), 'run', { classpath: 'out' })
  assert.deepEqual(missingRun, { ok: false, field: 'mainClass', reason: '缺少必填字段值' })
})

test('java-jar:JVM 参数在 -jar 之前,程序参数在 JAR 之后', () => {
  expectArgs('java-jar', 'version', {}, ['java', '-version'])
  expectArgs('java-jar', 'run', {
    jar: 'build/libs/app fat.jar',
    jvmArgs: ['-Xmx512m'],
    programArgs: ['serve', '--port', '8080'],
  }, ['java', '-Xmx512m', '-jar', 'build/libs/app fat.jar', 'serve', '--port', '8080'])
  const missing = resolveSdkCommand(profileOf('java-jar'), 'run', { jvmArgs: ['-Xmx512m'] })
  assert.deepEqual(missing, { ok: false, field: 'jar', reason: '缺少必填字段值' })
})

test('kotlin:脚本解释与 kotlinc 编译,开关缺省时不产生参数', () => {
  expectArgs('kotlin', 'version', {}, ['kotlin', '-version'])
  expectArgs('kotlin', 'run', { entry: 'scripts/demo.kts', programArgs: ['a', 'b'] }, ['kotlin', 'scripts/demo.kts', 'a', 'b'])
  expectArgs('kotlin', 'build', {
    source: 'src/main file.kt',
    output: 'dist/app.jar',
    includeRuntime: true,
    buildArgs: ['-nowarn'],
  }, ['kotlinc', '-nowarn', '-include-runtime', '-d', 'dist/app.jar', 'src/main file.kt'])
  const off = resolveSdkCommand(profileOf('kotlin'), 'build', { source: 'src/main.kt', output: 'app.jar' })
  assert.deepEqual(off, { ok: true, command: 'kotlinc', args: ['-d', 'app.jar', 'src/main.kt'] })
  const missing = resolveSdkCommand(profileOf('kotlin'), 'build', { output: 'app.jar' })
  assert.deepEqual(missing, { ok: false, field: 'source', reason: '缺少必填字段值' })
})

test('scala:解释型,参数按序展开', () => {
  expectArgs('scala', 'version', {}, ['scala', '-version'])
  expectArgs('scala', 'run', { entry: 'main scala.scala', interpreterArgs: ['-deprecation'], programArgs: ['run'] }, ['scala', '-deprecation', 'main scala.scala', 'run'])
  const missing = resolveSdkCommand(profileOf('scala'), 'run', {})
  assert.deepEqual(missing, { ok: false, field: 'entry', reason: '缺少必填字段值' })
})

test('groovy:解释型', () => {
  expectArgs('groovy', 'version', {}, ['groovy', '-version'])
  expectArgs('groovy', 'run', { entry: 'hello world.groovy', programArgs: ['--fast'] }, ['groovy', 'hello world.groovy', '--fast'])
  assert.equal(resolveSdkCommand(profileOf('groovy'), 'run', {}).field, 'entry')
})

test('node:运行库参数→入口→程序参数', () => {
  expectArgs('node', 'version', {}, ['node', '--version'])
  expectArgs('node', 'run', {
    entry: 'src/server js.js',
    interpreterArgs: ['--experimental-vm-modules'],
    programArgs: ['--port', '3000'],
  }, ['node', '--experimental-vm-modules', 'src/server js.js', '--port', '3000'])
  assert.equal(resolveSdkCommand(profileOf('node'), 'run', {}).field, 'entry')
})

test('typescript:tsc 编译产物目录,node 跑产物入口', () => {
  expectArgs('typescript', 'version', {}, ['tsc', '--version'])
  expectArgs('typescript', 'build', { source: 'src/main.ts', outDir: 'dist out', buildArgs: ['--strict'] }, ['tsc', '--strict', '--outDir', 'dist out', 'src/main.ts'])
  expectArgs('typescript', 'run', { outEntry: 'dist out/main.js', programArgs: ['serve'] }, ['node', 'dist out/main.js', 'serve'])
  assert.equal(resolveSdkCommand(profileOf('typescript'), 'build', { outDir: 'dist' }).field, 'source')
  assert.equal(resolveSdkCommand(profileOf('typescript'), 'run', {}).field, 'outEntry')
})

test('deno:run 子命令与权限参数,compile 产出可执行文件', () => {
  expectArgs('deno', 'version', {}, ['deno', '--version'])
  expectArgs('deno', 'run', { entry: 'main.ts', interpreterArgs: ['--allow-net', '--allow-read'], programArgs: ['x'] }, ['deno', 'run', '--allow-net', '--allow-read', 'main.ts', 'x'])
  expectArgs('deno', 'build', { entry: 'main.ts', output: 'bin/my cli', buildArgs: ['--target', 'x86_64-unknown-linux-gnu'] }, ['deno', 'compile', '--target', 'x86_64-unknown-linux-gnu', '-o', 'bin/my cli', 'main.ts'])
  assert.equal(resolveSdkCommand(profileOf('deno'), 'build', { entry: 'main.ts' }).field, 'output')
})

test('bun:解释运行与 build 子命令', () => {
  expectArgs('bun', 'version', {}, ['bun', '--version'])
  expectArgs('bun', 'run', { entry: 'src/app.ts', programArgs: ['dev'] }, ['bun', 'src/app.ts', 'dev'])
  expectArgs('bun', 'build', { entry: 'src/app.ts', outDir: './dist', buildArgs: ['--minify'] }, ['bun', 'build', 'src/app.ts', '--outdir', './dist', '--minify'])
  assert.equal(resolveSdkCommand(profileOf('bun'), 'build', { entry: 'src/app.ts' }).field, 'outDir')
})

test('python:解释型', () => {
  expectArgs('python', 'version', {}, ['python', '--version'])
  expectArgs('python', 'run', { entry: 'my script.py', interpreterArgs: ['-u'], programArgs: ['-v', '--json'] }, ['python', '-u', 'my script.py', '-v', '--json'])
  assert.equal(resolveSdkCommand(profileOf('python'), 'run', {}).field, 'entry')
})

test('go:契约示例同构,build 后跑产物', () => {
  expectArgs('go', 'version', {}, ['go', 'version'])
  expectArgs('go', 'build', { source: 'cmd/app/main.go', output: 'bin/app', buildArgs: ['-trimpath'] }, ['go', 'build', '-trimpath', '-o', 'bin/app', 'cmd/app/main.go'])
  expectArgs('go', 'run', { output: 'bin/app', programArgs: ['-c', 'my conf.json'] }, ['bin/app', '-c', 'my conf.json'])
  assert.equal(resolveSdkCommand(profileOf('go'), 'build', { output: 'bin/app' }).field, 'source')
})

test('rust:rustc 编译,产物直接运行', () => {
  expectArgs('rust', 'version', {}, ['rustc', '--version'])
  expectArgs('rust', 'build', { source: 'main.rs', output: 'target/local/app', buildArgs: ['-O'] }, ['rustc', '-O', '-o', 'target/local/app', 'main.rs'])
  expectArgs('rust', 'run', { output: 'target/local/app', programArgs: ['--help'] }, ['target/local/app', '--help'])
  assert.equal(resolveSdkCommand(profileOf('rust'), 'build', { source: 'main.rs' }).field, 'output')
})

test('c:标准与警告开关输出常量片段,缺省为单参数空格路径', () => {
  expectArgs('c', 'version', {}, ['gcc', '--version'])
  expectArgs('c', 'build', { source: 'src/main c.c', output: 'out/app', std: 'c17', warn: true, buildArgs: ['-O2', '-lm'] }, ['gcc', '-std=c17', '-Wall', '-Wextra', '-O2', '-lm', '-o', 'out/app', 'src/main c.c'])
  const bare = resolveSdkCommand(profileOf('c'), 'build', { source: 'main.c', output: 'app' })
  assert.deepEqual(bare, { ok: true, command: 'gcc', args: ['-o', 'app', 'main.c'] })
  expectArgs('c', 'run', { output: 'out/app', programArgs: ['input.txt'] }, ['out/app', 'input.txt'])
  assert.equal(resolveSdkCommand(profileOf('c'), 'build', { output: 'app' }).field, 'source')
})

test('cpp:枚举与开关常量片段按模板位置输出', () => {
  expectArgs('cpp', 'version', {}, ['g++', '--version'])
  expectArgs('cpp', 'build', { source: 'main.cpp', output: 'app', std: 'c++20', warn: true }, ['g++', '-std=c++20', '-Wall', '-Wextra', '-o', 'app', 'main.cpp'])
  expectArgs('cpp', 'run', { output: 'app' }, ['app'])
  const badStd = resolveSdkCommand(profileOf('cpp'), 'build', { source: 'm.cpp', output: 'a', std: 'c++99' })
  assert.equal(badStd.ok, false)
  assert.equal(badStd.field, 'std')
})

test('csharp:dotnet build / dotnet run --project,程序参数经 -- 分隔', () => {
  expectArgs('csharp', 'version', {}, ['dotnet', '--version'])
  expectArgs('csharp', 'build', { project: 'src/App my.csproj', buildArgs: ['-c', 'Release'] }, ['dotnet', 'build', 'src/App my.csproj', '-c', 'Release'])
  expectArgs('csharp', 'run', { project: 'src/App my.csproj', programArgs: ['--fast'] }, ['dotnet', 'run', '--project', 'src/App my.csproj', '--', '--fast'])
  assert.equal(resolveSdkCommand(profileOf('csharp'), 'run', {}).field, 'project')
})

test('fsharp:dotnet fsi 解释脚本', () => {
  expectArgs('fsharp', 'version', {}, ['dotnet', '--version'])
  expectArgs('fsharp', 'run', { entry: 'script fs.fsx', interpreterArgs: ['--use:fsi'], programArgs: ['q'] }, ['dotnet', 'fsi', '--use:fsi', 'script fs.fsx', 'q'])
  assert.equal(resolveSdkCommand(profileOf('fsharp'), 'run', {}).field, 'entry')
})

test('ruby / php / perl:解释型三联,argv 逐项核对', () => {
  expectArgs('ruby', 'version', {}, ['ruby', '--version'])
  expectArgs('ruby', 'run', { entry: 'app my.rb', interpreterArgs: ['-w'], programArgs: ['start'] }, ['ruby', '-w', 'app my.rb', 'start'])
  expectArgs('php', 'version', {}, ['php', '--version'])
  expectArgs('php', 'run', { entry: 'index my.php', interpreterArgs: ['-d', 'memory_limit=512M'], programArgs: [] }, ['php', '-d', 'memory_limit=512M', 'index my.php'])
  expectArgs('perl', 'version', {}, ['perl', '--version'])
  expectArgs('perl', 'run', { entry: 'tool my.pl', interpreterArgs: ['-w'], programArgs: ['run'] }, ['perl', '-w', 'tool my.pl', 'run'])
  for (const id of ['ruby', 'php', 'perl']) assert.equal(resolveSdkCommand(profileOf(id), 'run', {}).field, 'entry')
})

test('lua / r / julia:解释型,版本探针各异', () => {
  expectArgs('lua', 'version', {}, ['lua', '-v'])
  expectArgs('lua', 'run', { entry: 'my game.lua', programArgs: ['--headless'] }, ['lua', 'my game.lua', '--headless'])
  expectArgs('r', 'version', {}, ['Rscript', '--version'])
  expectArgs('r', 'run', { entry: 'report my.R', interpreterArgs: ['--vanilla'], programArgs: ['q'] }, ['Rscript', '--vanilla', 'report my.R', 'q'])
  expectArgs('julia', 'version', {}, ['julia', '--version'])
  expectArgs('julia', 'run', { entry: 'sim my.jl', interpreterArgs: ['-t', '4'], programArgs: [] }, ['julia', '-t', '4', 'sim my.jl'])
  for (const id of ['lua', 'r', 'julia']) assert.equal(resolveSdkCommand(profileOf(id), 'run', {}).field, 'entry')
})

test('swift:swiftc 编译后运行产物', () => {
  expectArgs('swift', 'version', {}, ['swift', '--version'])
  expectArgs('swift', 'build', { source: 'main swift.swift', output: 'bin/app', buildArgs: ['-O'] }, ['swiftc', '-O', '-o', 'bin/app', 'main swift.swift'])
  expectArgs('swift', 'run', { output: 'bin/app', programArgs: ['greet', 'world'] }, ['bin/app', 'greet', 'world'])
  assert.equal(resolveSdkCommand(profileOf('swift'), 'build', { output: 'bin/app' }).field, 'source')
})

test('dart:compile exe 产物直接运行', () => {
  expectArgs('dart', 'version', {}, ['dart', '--version'])
  expectArgs('dart', 'build', { entry: 'bin/my app.dart', output: 'dist/app', buildArgs: ['--platform', 'linux-x64'] }, ['dart', 'compile', 'exe', '--platform', 'linux-x64', 'bin/my app.dart', '-o', 'dist/app'])
  expectArgs('dart', 'run', { output: 'dist/app', programArgs: ['--serve'] }, ['dist/app', '--serve'])
  assert.equal(resolveSdkCommand(profileOf('dart'), 'build', { entry: 'bin/main.dart' }).field, 'output')
})

test('bash:解释型,程序参数逐个成参', () => {
  expectArgs('bash', 'version', {}, ['bash', '--version'])
  expectArgs('bash', 'run', { entry: 'scripts/deploy my.sh', interpreterArgs: ['-eu', '-o', 'pipefail'], programArgs: ['staging', '--dry-run'] }, ['bash', '-eu', '-o', 'pipefail', 'scripts/deploy my.sh', 'staging', '--dry-run'])
  assert.equal(resolveSdkCommand(profileOf('bash'), 'run', {}).field, 'entry')
})

test('powershell:解释器参数在安全开关之前,-File 固定顺序', () => {
  expectArgs('powershell', 'version', {}, ['pwsh', '--version'])
  expectArgs('powershell', 'run', { entry: 'scripts/task my.ps1', interpreterArgs: ['-NoLogo'], programArgs: ['-Verbose'] }, ['pwsh', '-NoLogo', '-NoProfile', '-File', 'scripts/task my.ps1', '-Verbose'])
  const bare = resolveSdkCommand(profileOf('powershell'), 'run', { entry: 'a.ps1' })
  assert.deepEqual(bare, { ok: true, command: 'pwsh', args: ['-NoProfile', '-File', 'a.ps1'] })
  assert.equal(resolveSdkCommand(profileOf('powershell'), 'run', {}).field, 'entry')
})

test('elixir:解释型', () => {
  expectArgs('elixir', 'version', {}, ['elixir', '--version'])
  expectArgs('elixir', 'run', { entry: 'lib/seed my.exs', programArgs: ['--up'] }, ['elixir', 'lib/seed my.exs', '--up'])
  assert.equal(resolveSdkCommand(profileOf('elixir'), 'run', {}).field, 'entry')
})

test('haskell:ghc 编译,产物直接运行', () => {
  expectArgs('haskell', 'version', {}, ['ghc', '--version'])
  expectArgs('haskell', 'build', { source: 'Main.hs', output: 'bin/app', buildArgs: ['-O1'] }, ['ghc', '-O1', '-o', 'bin/app', 'Main.hs'])
  expectArgs('haskell', 'run', { output: 'bin/app' }, ['bin/app'])
  assert.equal(resolveSdkCommand(profileOf('haskell'), 'build', { source: 'Main.hs' }).field, 'output')
})

test('erlang:escript 运行,版本探针为 erl 求值表达式', () => {
  expectArgs('erlang', 'version', {}, ['erl', '-noshell', '-eval', 'io:format("~s~n", [erlang:system_info(otp_release)]), halt().'])
  expectArgs('erlang', 'run', { entry: 'bin/tool my.escript', interpreterArgs: ['+sbt', 'lu'], programArgs: ['job'] }, ['escript', '+sbt', 'lu', 'bin/tool my.escript', 'job'])
  assert.equal(resolveSdkCommand(profileOf('erlang'), 'run', {}).field, 'entry')
})

test('zig:build-exe 编译,产物路径由用户填写并直接运行', () => {
  expectArgs('zig', 'version', {}, ['zig', 'version'])
  expectArgs('zig', 'build', { source: 'src/main.zig', buildArgs: ['-O', 'ReleaseSafe'] }, ['zig', 'build-exe', '-O', 'ReleaseSafe', 'src/main.zig'])
  expectArgs('zig', 'run', { output: './main', programArgs: ['--x'] }, ['./main', '--x'])
  assert.equal(resolveSdkCommand(profileOf('zig'), 'run', {}).field, 'output')
})

test('nim:nim c 编译,产物路径由用户填写并直接运行', () => {
  expectArgs('nim', 'version', {}, ['nim', '--version'])
  expectArgs('nim', 'build', { source: 'src/app my.nim', buildArgs: ['-d:release'] }, ['nim', 'c', '-d:release', 'src/app my.nim'])
  expectArgs('nim', 'run', { output: 'src/app my' }, ['src/app my'])
  assert.equal(resolveSdkCommand(profileOf('nim'), 'run', {}).field, 'output')
})

test('clojure:-M 形式运行脚本', () => {
  expectArgs('clojure', 'version', {}, ['clojure', '--version'])
  expectArgs('clojure', 'run', { entry: 'script/my task.clj', interpreterArgs: ['--aliases', 'dev'], programArgs: ['migrate'] }, ['clojure', '-M', '--aliases', 'dev', 'script/my task.clj', 'migrate'])
  assert.equal(resolveSdkCommand(profileOf('clojure'), 'run', {}).field, 'entry')
})

test('fortran / ocaml:编译型,产物直接运行', () => {
  expectArgs('fortran', 'version', {}, ['gfortran', '--version'])
  expectArgs('fortran', 'build', { source: 'main f90.f90', output: 'bin/app', buildArgs: ['-O2'] }, ['gfortran', '-O2', '-o', 'bin/app', 'main f90.f90'])
  expectArgs('fortran', 'run', { output: 'bin/app' }, ['bin/app'])
  expectArgs('ocaml', 'version', {}, ['ocaml', '--version'])
  expectArgs('ocaml', 'build', { source: 'main ml.ml', output: 'bin/app', buildArgs: ['-O3'] }, ['ocamlopt', '-O3', '-o', 'bin/app', 'main ml.ml'])
  expectArgs('ocaml', 'run', { output: 'bin/app', programArgs: [] }, ['bin/app'])
  assert.equal(resolveSdkCommand(profileOf('fortran'), 'build', { output: 'bin/app' }).field, 'source')
  assert.equal(resolveSdkCommand(profileOf('ocaml'), 'build', { source: 'main.ml' }).field, 'output')
})

test('横切:所有程序参数传含空格字符串仍是一个参数且原序保留', () => {
  const cases = [
    ['node', 'node', 'src/a b.js', 'x y', ['node', 'src/a b.js', 'x y']],
    ['python', 'python', 'a b.py', 'x y', ['python', 'a b.py', 'x y']],
    ['elixir', 'elixir', 'a b.exs', 'x y', ['elixir', 'a b.exs', 'x y']],
  ]
  for (const [id, command, entry, extra, expected] of cases) {
    const result = resolveSdkCommand(profileOf(id), 'run', { entry, programArgs: [extra] })
    assert.deepEqual(result, { ok: true, command, args: expected.slice(1) }, id)
  }
})

test('横切:可选参数数组缺省与空数组都不产生参数', () => {
  const empty = resolveSdkCommand(profileOf('node'), 'run', { entry: 'a.js', interpreterArgs: [], programArgs: [] })
  assert.deepEqual(empty, { ok: true, command: 'node', args: ['a.js'] })
  const absent = resolveSdkCommand(profileOf('python'), 'run', { entry: 'a.py' })
  assert.deepEqual(absent, { ok: true, command: 'python', args: ['a.py'] })
})

test('横切:全部内置定义的每个必填字段,单独缺失即定位该字段', () => {
  // 解析按模板顺序只报第一个缺失字段,故给其余必填字段合法占位,只留目标字段缺失
  const stubOf = (field) => (field.type === 'enum' ? field.options[0].value : 'x')
  for (const profile of BUILTIN_SDK_PROFILES) {
    for (const stage of ['run', 'build', 'version']) {
      if (profile[stage] === undefined) continue
      const required = (profile.fields ?? []).filter((field) => (field.requiredFor ?? []).includes(stage))
      for (const field of required) {
        const values = {}
        for (const other of required) values[other.id] = other.id === field.id ? undefined : stubOf(other)
        // 可执行文件字段取更具体的原因
        const expectedReason = profile[stage].executable?.field === field.id ? '缺少可执行文件值' : '缺少必填字段值'
        assert.deepEqual(resolveSdkCommand(profile, stage, values), { ok: false, field: field.id, reason: expectedReason }, `${profile.id} ${stage} 缺 ${field.id}`)
      }
    }
  }
})

test('横切:version 阶段均不受字段值影响', () => {
  for (const profile of BUILTIN_SDK_PROFILES) {
    if (profile.version === undefined) continue
    const result = resolveSdkCommand(profile, 'version', {})
    assert.equal(result.ok, true, profile.id)
    assert.equal(result.command, profile.version.executable, profile.id)
    assert.deepEqual(result.args, profile.version.args, profile.id)
  }
})
