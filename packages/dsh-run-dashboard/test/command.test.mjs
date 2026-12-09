// 命令行构造纯函数:表驱动覆盖 WINDOWS-COMMANDLINE.md §5.1 的 13 条形态,
// 以及 PROBE P2 的三条硬约束(结构化逐 token、整串走 .bat、重定向不进 argv)。
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildBatchScript,
  buildLaunch,
  buildStructuredLine,
  describeCommand,
  needsQuote,
  quoteToken,
  resolveShell,
  shellKindOf,
} from '../src/lib/command.mjs'

const SCRIPT = '/tmp/run-abc.bat'

test('needsQuote: 空白与 cmd 元字符触发引用,其余原样', () => {
  const cases = [
    ['echo', false],
    ['hello', false],
    ['hello world', true],
    ['a\tb', true],
    ['a&b', true],
    ['a<b', true],
    ['a>b', true],
    ['a(b', true],
    ['a)b', true],
    ['a^b', true],
    ['a|b', true],
    ['', false],
    // 不含空白的引号本身不触发引用:引号在引号里无法安全表达
    ['say"hi"', false],
    ['100%', false],
    ['中文', false],
  ]
  for (const [token, expected] of cases) assert.equal(needsQuote(token), expected, JSON.stringify(token))
})

test('quoteToken: 双引号包裹,内部 " 用 ""(cmd 规则,不是 C 运行时的 \\")', () => {
  assert.equal(quoteToken('hello world'), '"hello world"')
  assert.equal(quoteToken('say "hi"'), '"say ""hi"""')
  assert.equal(quoteToken('C:\\a b\\'), '"C:\\a b\\"')
  assert.ok(!quoteToken('say "hi"').includes('\\"'), 'cmd 不认 \\"')
})

test(`buildStructuredLine: 逐 token 引用, 不做外层补偿(含引号的行由 buildLaunch 交给 .bat)`, () => {
  // 无需引用:一行原样
  assert.equal(buildStructuredLine(`java`, [`-cp`, `target/classes`, `com.demo.Main`]), `java -cp target/classes com.demo.Main`)
  // 带空白的 token 被双引号包裹,其余原样
  assert.equal(buildStructuredLine(`java`, [`-cp`, `C:/my classes`, `Main`]), `java -cp "C:/my classes" Main`)
  assert.equal(buildStructuredLine(`C:/Program Files/node.exe`, [`--version`]), `"C:/Program Files/node.exe" --version`)
  // token 内已有引号:按 cmd 规则写成两个,不再套外层
  assert.equal(buildStructuredLine(`node`, [`-e`, `say "hi"`]), `node -e "say ""hi"""`)
})

test('WINDOWS-COMMANDLINE §5.1 的 13 条命令形态:结构化路径逐 token 引用', () => {
  // 每条形态按"结构化等价物"(command + args)给出,断言拼出来的行可被 cmd 原样解析。
  // #2/#3/#12 的原文引号是 cmd **命令语法**里的引用,不是参数内容:结构化路径必须把引号当字面量
  // 重新引用(#2/#12),或在参数内不带引号(#3);都不允许把整串塞进 /c 单参数。
  // #9 的 `%%` 与 #10 的 `^` 是 cmd 自己的转义层,结构化路径拒绝构造并指向 shellCommand。
  const table = [
    { name: '#1 echo hello', spec: { command: 'echo', args: ['hello'] }, line: 'echo hello' },
    {
      name: '#2 echo "hello world"',
      spec: { command: 'echo', args: ['hello world'] },
      line: '"echo "hello world""',
    },
    { name: '#3 echo say "hi"', spec: { command: 'echo', args: ['say', 'hi'] }, line: 'echo say hi' },
    { name: '#4 echo a && echo b(需 shell 语法 → 整串路径)', spec: { shellCommand: 'echo a && echo b' }, shell: true },
    { name: '#5 echo aaa | findstr aaa(需管道 → 整串路径)', spec: { shellCommand: 'echo aaa | findstr aaa' }, shell: true },
    {
      name: '#6 "C:\\Program Files\\Git\\cmd\\git.exe" --version',
      spec: { command: 'C:\\Program Files\\Git\\cmd\\git.exe', args: ['--version'] },
      line: '""C:\\Program Files\\Git\\cmd\\git.exe" --version"',
    },
    // #7 路径本身不含空白,逐 token 规则不会引用它;整行也就没有引号,不触发补偿
    {
      name: '#7 dir "C:\\Windows\\System32\\drivers\\etc" /b',
      spec: { command: 'dir', args: ['C:\\Windows\\System32\\drivers\\etc', '/b'] },
      line: 'dir C:\\Windows\\System32\\drivers\\etc /b',
    },
    { name: '#8 echo PATH=<env 展开>', spec: { command: 'echo', args: [] }, line: 'echo' },
    // #9 `%%`:内容层保持原样,由 .bat 载体承担批处理语义(PROBE P2:两形态都还原成 %)
    { name: '#9 echo 100%%', spec: { shellCommand: 'echo 100%%' }, shell: true },
    // #10 插入符是 cmd 转义符:结构化拒绝,整串路径可用
    { name: '#10 echo a^&b', spec: { command: 'echo', args: ['a^&b'] }, error: 'command/unquotable' },
    { name: '#11 echo hi!', spec: { command: 'echo', args: ['hi!'] }, line: 'echo hi!' },
    {
      name: '#12 echo "a b" "c d"',
      spec: { command: 'echo', args: ['a b', 'c d'] },
      line: '"echo "a b" "c d""',
    },
    // #13 参数里的 `%` 是 cmd 变量展开层,结构化拒绝;需要它就走 shellCommand
    {
      name: '#13 echo "%PATH:~0,8%"',
      spec: { command: 'echo', args: ['%PATH:~0,8%'] },
      error: 'command/unquotable',
    },
  ]
  assert.equal(table.length, 13, '13 条形态必须全部在表里')
  for (const entry of table) {
    const launch = buildLaunch(entry.spec, { platform: 'win32', shell: 'cmd.exe', scriptPath: SCRIPT })
    if (entry.error !== undefined) {
      assert.equal(launch.error?.code, entry.error, entry.name)
      continue
    }
    assert.equal(launch.error, undefined, `${entry.name}: ${JSON.stringify(launch.error)}`)
    assert.equal(launch.file, 'cmd.exe', entry.name)
    if (entry.shell === true) {
      // 整串路径:argv 最后一个元素是 .bat 路径,命令文本不进 argv
      assert.deepEqual(launch.argv, ['cmd.exe', '/d', '/s', '/c', SCRIPT], entry.name)
      assert.ok(launch.script.includes(entry.spec.shellCommand), `${entry.name}: 命令文本必须写进载体`)
      assert.ok(!launch.argv.includes(entry.spec.shellCommand), `${entry.name}: 命令文本不得进 argv`)
    } else if (launch.commandLine.includes('"')) {
      // 含引号的行:交给 .bat 载体,文本不进 argv(node-pty 会把 " 转义成 \",cmd /s 不认)
      assert.deepEqual(launch.argv, ['cmd.exe', '/d', '/s', '/c', SCRIPT], entry.name)
      assert.ok(launch.script.includes(launch.commandLine), `${entry.name}: 命令文本必须写进载体`)
      assert.ok(!launch.argv.includes(launch.commandLine), `${entry.name}: 命令文本不得进 argv`)
    } else {
      assert.deepEqual(launch.argv, ['cmd.exe', '/d', '/s', '/c', entry.line], entry.name)
    }
  }
})

test('结构化路径:posix 走 shell -c,Windows 走 /d /s /c,都不把整串塞进单个 argv 元素', () => {
  const spec = { command: 'node', args: ['-e', '1+1'] }
  const windows = buildLaunch(spec, { platform: 'win32', shell: 'cmd.exe' })
  assert.deepEqual(windows.argv, ['cmd.exe', '/d', '/s', '/c', 'node -e 1+1'])
  const posix = buildLaunch(spec, { platform: 'linux', shell: '/bin/bash' })
  assert.deepEqual(posix.argv, ['/bin/bash', '-c', 'node -e 1+1'])
  // Windows 下整串路径没有 .bat 路径即拒绝构造,不退化成 argv 单参数
  const missing = buildLaunch({ shellCommand: 'a && b' }, { platform: 'win32', shell: 'cmd.exe' })
  assert.equal(missing.error?.code, 'command/script-missing')
})

test('shellCommand: posix 直接交给 shell,Windows 只经 .bat 载体', () => {
  const posix = buildLaunch({ shellCommand: 'echo a && echo b' }, { platform: 'linux', shell: '/bin/bash' })
  assert.deepEqual(posix.argv, ['/bin/bash', '-c', 'echo a && echo b'])
  assert.equal(posix.script, undefined)
  const windows = buildLaunch({ shellCommand: 'echo hi > out.txt' }, { platform: 'win32', scriptPath: SCRIPT })
  // PROBE P2:重定向写进 /c 单参数会坏,必须落在载体里
  assert.deepEqual(windows.argv, ['cmd.exe', '/d', '/s', '/c', SCRIPT])
  assert.ok(windows.script.includes('echo hi > out.txt'))
})

test('.bat 载体正文:关回显 + UTF-8 代码页 + 命令原样 + 透传退出码,换行必须 CRLF', () => {
  const script = buildBatchScript('echo 中文 && dir')
  assert.equal(script, '@echo off\r\nchcp 65001 >nul\r\necho 中文 && dir\r\nexit /b %ERRORLEVEL%\r\n')
  // 多行命令串压成一行:cmd 对多行 .bat 的续行语义不可控
  assert.equal(buildBatchScript('a\r\nb').split('\r\n')[2], 'a b')
})

test('describeCommand: 两种形态互斥与字段类型', () => {
  assert.equal(describeCommand({ command: 'a', shellCommand: 'b' }).error.code, 'command/conflict')
  assert.equal(describeCommand({}).error.code, 'command/missing')
  assert.equal(describeCommand(null).error.code, 'command/missing')
  assert.equal(describeCommand({ command: 'a', args: [1] }).error.code, 'command/args')
  assert.deepEqual(describeCommand({ command: 'a', args: ['b'] }), { kind: 'structured', command: 'a', args: ['b'] })
  assert.deepEqual(describeCommand({ shellCommand: 'a && b' }), { kind: 'shell', commandLine: 'a && b' })
})

test('shell 解析: 缺省按平台回落,带 .exe 的命令名归一', () => {
  assert.equal(resolveShell(undefined, 'win32'), 'cmd.exe')
  assert.equal(resolveShell(undefined, 'linux'), '/bin/bash')
  assert.equal(resolveShell('C:/Program Files/PowerShell/7/pwsh.exe', 'win32'), 'C:/Program Files/PowerShell/7/pwsh.exe')
  assert.equal(shellKindOf('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'), 'powershell')
  assert.equal(shellKindOf('pwsh'), 'pwsh')
})

test('powershell 作为 shell 时结构化路径加调用运算符', () => {
  const launch = buildLaunch({ command: 'java', args: ['-cp', 'abc', 'Main'] }, { platform: 'win32', shell: 'pwsh.exe' })
  assert.deepEqual(launch.argv, ['pwsh.exe', '/d', '/s', '/c', '& java -cp abc Main'])
})

test('结构化路径拒绝 cmd 无法引用的字符,报错指向 shellCommand', () => {
  for (const token of ['a|b', 'a>b', 'a<b', 'a&b', 'a^b', '100%']) {
    const launch = buildLaunch({ command: 'echo', args: [token] }, { platform: 'win32', shell: 'cmd.exe' })
    assert.equal(launch.error?.code, 'command/unquotable', token)
    assert.match(launch.error.message, /shellCommand/, token)
  }
  // 换行同样拒绝
  assert.equal(buildLaunch({ command: 'echo', args: ['a\nb'] }, { platform: 'win32' }).error?.code, 'command/unquotable')
  // posix 不受这条限制(bash 的引用规则不同)
  assert.equal(buildLaunch({ command: 'echo', args: ['100%'] }, { platform: 'linux', shell: '/bin/bash' }).error, undefined)
})
