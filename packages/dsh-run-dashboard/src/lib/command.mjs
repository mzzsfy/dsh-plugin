// 命令行构造(纯函数)。两条互斥路径:
//   结构化 { command, args[] } —— 逐 token 引用后拼一行,交给 shell 的 -c 参数;
//                                 Windows cmd 另按 VS Code 同款规则补外层引号。
//   整串   { shellCommand }    —— Windows 落临时 .bat 载体,argv 只挂脚本路径;
//                                 posix 直接把整串交给 shell 的 -c。
// 依据 WINDOWS-COMMANDLINE.md 与 PROBE P2:失败面是"把含空格/重定向的整串命令塞进 cmd /c 的单个
// argv 元素",所以结构化路径逐 token 引用、整串路径永远走 .bat,两者都不把整串塞进 /c。
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'

export const WIN32 = 'win32'
export const DEFAULT_WINDOWS_SHELL = 'cmd.exe'
export const DEFAULT_POSIX_SHELL = '/bin/bash'

// cmd 视为需要引用的元字符:空白之外还要挡这些,否则 & | < > 会把一行拆成多条命令
const CMD_METACHARACTERS = /[\s&<>()^|]/
// 双引号包裹后内容仍会被 cmd 改义或无法安全表达的字符:重定向/分隔符/管道,以及 cmd 的转义符 ^
// 与变量展开符 %(% 在 .bat 载体里还会被还原)。这些字符没有可用的引用写法,只能拒绝构造。
const CMD_UNQUOTABLE = /[&<>|^%]/

export const needsQuote = (token) => CMD_METACHARACTERS.test(String(token))

// cmd 双引号内用 "" 表达一个字面引号(cmd 不认 \",\"是 C 运行时的规则)。
// 逐字符处理而不是 replaceAll:后者在末尾的 '"' 处会重叠匹配,结果随位置变化。
const doubleQuotes = (text) => [...String(text)].map((char) => (char === '"' ? '""' : char)).join('')

export const quoteToken = (token) => `"${doubleQuotes(token)}"`

const isQuotedLine = (line) => line.length >= 2 && line.startsWith('"') && line.endsWith('"')

// 逐 token 引用并拼一行。
//
// **不要把结果塞进 cmd 的 /c 单参数**:node-pty 的 argsToCommandLine 会按 MSDN 规则把每个
// argv 元素里的 " 转义成 \",而 `cmd /s` 不认 \"。实测同一命令的两种形态:
//   引用后不加外层 → `node -e \"process.exit(7)\"`  → /s 剥掉引号,退出码静默变 0
//   再补一层外层   → `\"node -e \"process.exit(7)\"\"` → 命令在空格处被切断,报找不到路径
// 都坏。所以 Windows 上只要拼出来的行含 " 或某个 token 需要引用,就交由 .bat 载体执行
// (见 buildLaunch):文本落进脚本文件,不经过 node-pty 的转义层。
// 不含 " 的行交给 /c 单参数是安全的,退出码正确透传。
export function buildStructuredLine(command, args = []) {
  const tokens = [needsQuote(command) ? quoteToken(command) : command]
  for (const arg of args) {
    tokens.push(needsQuote(arg) ? quoteToken(arg) : arg)
  }
  return tokens.join(' ')
}

// Window 上能否把这一行直接交给 cmd 的 /c 单参数:只有既不需要引用、也不含引号时才安全。
export const safeForCmdSingleArg = (line) => !String(line).includes('"')

// 结构化路径里出现 cmd 无法安全引用的字符:报错并指向 shellCommand 路径
function assertStructuredQuotable(command, args) {
  for (const token of args) {
    const text = String(token)
    const hit = CMD_UNQUOTABLE.exec(text)
    if (hit !== null) {
      return `args 含 cmd 无法引用字符(${hit[0]}): ${JSON.stringify(text)}, 结构化路径拒绝构造; 需要 shell 语法时用 shellCommand`
    }
    if (text.includes('\n') || text.includes('\r')) {
      return `args 含换行: ${JSON.stringify(text)}, 结构化路径拒绝构造; 需要 shell 语法时用 shellCommand`
    }
  }
  return null
}

export const shellKindOf = (file) => {
  const base = String(file).replace(/\\/g, '/').split('/').pop() ?? ''
  return base.toLowerCase().replace(/\.exe$/u, '')
}

export const resolveShell = (shell, platform) => {
  if (typeof shell === 'string' && shell.trim() !== '') return shell
  return platform === WIN32 ? DEFAULT_WINDOWS_SHELL : DEFAULT_POSIX_SHELL
}

// .bat 载体:首行关回显,紧跟切 UTF-8 代码页(ASCII 段,任何代码页下都能读),
// 命令原样一行,末尾透传退出码。必须 CRLF——cmd 对只有 LF 的 .bat 会把整个文件当一行。
export const buildBatchScript = (commandLine) =>
  `@echo off\r\nchcp 65001 >nul\r\n${String(commandLine).replace(/[\r\n]+/gu, ' ')}\r\nexit /b %ERRORLEVEL%\r\n`

/**
 * 命令描述解析:收敛出 run / build 两个描述符的共同形状。
 * @returns {{ kind: 'structured', command: string, args: string[] } | { kind: 'shell', commandLine: string } | { kind: 'invalid', error: { code: string, message: string } }}
 */
export function describeCommand(spec) {
  if (spec === null || typeof spec !== 'object') {
    return { kind: 'invalid', error: { code: 'command/missing', message: '缺少命令' } }
  }
  const structured = typeof spec.command === 'string' && spec.command !== ''
  const shelled = typeof spec.shellCommand === 'string' && spec.shellCommand !== ''
  if (structured && shelled) {
    return { kind: 'invalid', error: { code: 'command/conflict', message: 'command 与 shellCommand 互斥, 只能声明一个' } }
  }
  if (shelled) return { kind: 'shell', commandLine: spec.shellCommand }
  if (!structured) {
    return { kind: 'invalid', error: { code: 'command/missing', message: '缺少 command 或 shellCommand' } }
  }
  const args = spec.args ?? []
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    return { kind: 'invalid', error: { code: 'command/args', message: 'args 必须是字符串数组' } }
  }
  return { kind: 'structured', command: spec.command, args: [...args] }
}

/**
 * 构造一条启动描述。不碰磁盘:整串路径只把脚本正文带出去,由 createBatchScript 落到临时目录。
 * @param spec - `{ command, args[] }` 或 `{ shellCommand }`
 * @param options - `{ platform, shell, scriptPath }`;整串路径在 win32 下必须有 scriptPath
 * @returns `{ file, argv, commandLine, script? }` 或 `{ error }`
 */
export function buildLaunch(spec, { platform = process.platform, shell, scriptPath } = {}) {
  const described = describeCommand(spec)
  if (described.kind === 'invalid') return { error: described.error }
  const file = resolveShell(shell, platform)
  const kind = shellKindOf(file)

  if (described.kind === 'shell') {
    const script = buildBatchScript(described.commandLine)
    if (platform !== WIN32) {
      return { file, argv: [file, '-c', described.commandLine], commandLine: described.commandLine }
    }
    // 整串命令只经 .bat 载体:argv 里只有脚本路径,命令文本不进任何 argv 元素
    if (typeof scriptPath !== 'string' || scriptPath === '') {
      return { error: { code: 'command/script-missing', message: 'Windows 整串命令需要临时 .bat 路径' } }
    }
    return { file, argv: [file, '/d', '/s', '/c', scriptPath], commandLine: described.commandLine, script }
  }

  if (kind === 'cmd') {
    const problem = assertStructuredQuotable(described.command, described.args)
    if (problem !== null) return { error: { code: 'command/unquotable', message: problem } }
  }
  const commandLine = buildStructuredLine(described.command, described.args)
  // pwsh/powershell 里带引号的命令按字符串字面量处理,需调用运算符才当命令执行
  const tail = kind === 'powershell' || kind === 'pwsh' ? `& ${commandLine}` : commandLine
  if (platform === WIN32) {
    // cmd 单参数只有整行不含引号时才安全;含引号的一律落 .bat,文本不进 argsToCommandLine 的转义层
    if (safeForCmdSingleArg(tail)) return { file, argv: [file, '/d', '/s', '/c', tail], commandLine: tail }
    if (typeof scriptPath !== 'string' || scriptPath === '') {
      return { error: { code: 'command/script-missing', message: '含引号的 Windows 命令需要临时 .bat 路径' } }
    }
    return {
      file,
      argv: [file, '/d', '/s', '/c', scriptPath],
      commandLine: tail,
      script: buildBatchScript(tail),
    }
  }
  return { file, argv: [file, '-c', tail], commandLine: tail }
}

export function createBatchScriptPath() {
  return join(tmpdir(), 'dsh-run-dashboard', `run-${randomBytes(6).toString('hex')}.bat`)
}

// 落盘载体脚本;UTF-8 写,正文首行已切 65001,中文路径不会按 GBK 解成乱码
export async function writeBatchScript(scriptPath, script) {
  await mkdir(dirname(scriptPath), { recursive: true })
  await writeFile(scriptPath, script, 'utf8')
  return scriptPath
}
