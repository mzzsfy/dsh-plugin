// 显式运行本机已安装的工具链，不安装软件、不下载依赖。版本、编译与运行均从产品定义解析。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { resolveSdkCommand, sdkProfileOf } from '../src/model/sdk-profile.js'

const execute = promisify(execFile)
const marker = 'dashboard SDK ok'
const javaSource = 'public class Example { public static void main(String[] args) { System.out.println(args[0]); } }'
const samples = {
  node: ['js', 'console.log(process.argv[2])'],
  python: ['py', 'import sys\nprint(sys.argv[1])'],
  perl: ['pl', 'print "$ARGV[0]\\n";'],
  bash: ['sh', 'printf "%s\\n" "$1"'],
  go: ['go', 'package main\nimport ("os"; "fmt")\nfunc main() { fmt.Println(os.Args[1]) }'],
  c: ['c', '#include <stdio.h>\nint main(int n, char** a) { puts(a[1]); return 0; }'],
  cpp: ['cpp', '#include <iostream>\nint main(int, char** a) { std::cout << a[1]; }'],
  java: ['java', javaSource],
  'java-jar': ['java', javaSource],
  csharp: ['cs', 'System.Console.WriteLine(args[0]);'],
  fsharp: ['fsx', 'printfn "%s" fsi.CommandLineArgs.[1]'],
  zig: ['zig', 'const std = @import("std"); pub fn main() !void { const a = try std.process.argsAlloc(std.heap.page_allocator); std.debug.print("{s}\\n", .{a[1]}); }'],
}

for (const [id, [extension, text]] of Object.entries(samples)) {
  test(`本机工具链 ${id}：版本、构建与带空格参数运行`, async t => {
    const cwd = await mkdtemp(join(tmpdir(), 'dashboard sdk '))
    t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5 }))
    const profile = sdkProfileOf({}, id)
    const env = { ...process.env, GOPROXY: 'off', GOTOOLCHAIN: 'local', GOENV: 'off', GOWORK: 'off',
      DOTNET_CLI_HOME: cwd, DOTNET_NOLOGO: '1', DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE: '1',
      NUGET_PACKAGES: join(cwd, 'packages'), ZIG_GLOBAL_CACHE_DIR: join(cwd, 'cache') }
    const invoke = async (command, args) => execute(command, args, { cwd, env, timeout: 90_000, windowsHide: true })
    const entry = id.startsWith('java') ? 'Example.java' : `sample data.${extension}`
    const values = { entry, source: entry, programArgs: [marker], mainClass: 'Example', outDir: 'compiled classes',
      classpath: 'compiled classes', jar: 'example file.jar', project: 'example.csproj',
      output: join(cwd, process.platform === 'win32' ? 'sample app.exe' : 'sample app') }
    const runStage = async (stage, definition = profile) => {
      const result = resolveSdkCommand(definition, stage, values)
      assert.ok(result.ok, `${stage}: ${result.field} ${result.reason}`)
      return invoke(result.command, result.args)
    }
    let version
    try { version = await runStage('version') } catch (error) {
      if (error.code === 'ENOENT') return t.skip(`未安装 ${profile.version.executable}`)
      throw error
    }
    const label = (version.stdout || version.stderr).trim().split(/\r?\n/)[0]
    assert.match(label, /\d/)
    t.diagnostic(label)
    if (id === 'csharp') {
      const major = Number.parseInt(label)
      await writeFile(join(cwd, values.project), `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net${major}.0</TargetFramework></PropertyGroup></Project>`)
      await writeFile(join(cwd, 'NuGet.Config'), '<configuration><packageSources><clear /></packageSources></configuration>')
    }
    if (id === 'zig') values.buildArgs = [`-femit-bin=${values.output}`]
    if (id.startsWith('java')) await mkdir(join(cwd, values.outDir))
    await writeFile(join(cwd, entry), text)
    if (id === 'java-jar') {
      await runStage('build', sdkProfileOf({}, 'java'))
      await invoke('jar', ['cfe', values.jar, values.mainClass, '-C', values.outDir, '.'])
    }
    if (profile.build) await runStage('build')
    const { stdout, stderr } = await runStage('run')
    assert.ok([stdout, stderr].some(stream => stream.trim().split(/\r?\n/).includes(marker)), '程序未收到完整参数')
  })
}
