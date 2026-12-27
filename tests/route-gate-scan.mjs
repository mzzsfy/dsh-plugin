// 路由闸门 per-handler 扫描:把"每一条 webServer.register 的 handler 是否被闸门包装"
// 变成可断言的静态事实,替掉"文件里出现两次闸门名字就算接线"的假绿口径。
//
// 口径:
//   - 注释与字符串内容先被抹成空白,只在真实代码上结构匹配(注释/空文件不可能变绿)
//   - 只认形如 `NAME({ ...handler... })` 的注册对象(含 spread 的包装器也算)
//   - 包装判定两级:注册调用本身是闸门别名(如 gatedRegister/route),或 handler 表达式
//     以闸门/闸门别名开头(含三元选择 (cond ? withRouteGate : withHostGate))
//   - 只认直接包装调用，或同文件中唯一、单表达式的包装函数；不信任裸处理器名。
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const GATE = /^(?:withRouteGate|withHostGate)$/
const UPGRADE_CALLEE = 'registerUpgrade'
const SOURCE_EXT = /\.(?:mjs|js)$/
const SERVER_REGISTRATION = /\b(?:webServer|server)\s*\.\s*(registerUpgrade|register)\s*\(/g

// 注释、字符串、模板、正则内容抹为空白(保留换行以维持行号);结构匹配只依赖代码骨架
export function stripLiterals(source) {
  const blank = (text) => text.replace(/[^\n]/g, ' ')
  let out = ''
  let i = 0
  let previous = ''
  while (i < source.length) {
    const char = source[i]
    const next = source[i + 1]
    if (char === '/' && next === '/') {
      const end = source.indexOf('\n', i)
      const stop = end === -1 ? source.length : end
      out += blank(source.slice(i, stop))
      i = stop
      continue
    }
    if (char === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2)
      const stop = end === -1 ? source.length : end + 2
      out += blank(source.slice(i, stop))
      i = stop
      continue
    }
    // 正则字面量:仅在"表达式位置"出现(上一个有效字符是运算符/分隔符)时按正则吞掉,
    // 否则按除号处理;两者都只影响结构切分,不影响 denial 判定
    if (char === '/' && (previous === '' || /[=(,:[!&|?{};+\-*%~^<>]/.test(previous))) {
      let j = i + 1
      let closed = false
      while (j < source.length) {
        if (source[j] === '\\') { j += 2; continue }
        if (source[j] === '\n') break
        if (source[j] === '/') { closed = true; j += 1; break }
        j += 1
      }
      if (closed) {
        while (j < source.length && /[a-z]/i.test(source[j])) j += 1
        out += blank(source.slice(i, j))
        previous = '/'
        i = j
        continue
      }
    }
    if (char === '\'' || char === '"' || char === '`') {
      let j = i + 1
      while (j < source.length) {
        if (source[j] === '\\') { j += 2; continue }
        if (source[j] === char) { j += 1; break }
        j += 1
      }
      const literal = source.slice(i, j)
      // 只保留升级所需的确切传输常量，长度不变，不能在字面量中伪造调用。
      out += literal === "'upgrade'" || literal === '"upgrade"' ? literal : blank(literal)
      previous = char
      i = j
      continue
    }
    if (!/\s/.test(char)) previous = char
    out += char
    i += 1
  }
  return out
}

// 从 open 位置的左括号开始找配对的右括号,返回其下标(找不到返回 -1)
function matchingBracket(code, open) {
  const pairs = { '(': ')', '[': ']', '{': '}' }
  const stack = []
  for (let i = open; i < code.length; i++) {
    const char = code[i]
    if (pairs[char] !== undefined) stack.push(pairs[char])
    else if (char === ')' || char === ']' || char === '}') {
      if (stack.pop() !== char) return -1
      if (stack.length === 0) return i
    }
  }
  return -1
}

// 顶层属性切分:按顶层逗号切开对象字面量,保留 key→value 文本
function objectEntries(body) {
  const entries = []
  let depth = 0
  let start = 0
  const push = (end) => {
    const raw = body.slice(start, end).trim()
    if (raw !== '') entries.push(raw)
    start = end + 1
  }
  for (let i = 0; i < body.length; i++) {
    const char = body[i]
    if ('([{'.includes(char)) depth += 1
    else if (')]}'.includes(char)) depth -= 1
    else if (char === ',' && depth === 0) push(i)
  }
  push(body.length)
  return entries
}

function propertyOf(entry) {
  const match = entry.match(/^(?:\.\.\.|([A-Za-z_$][\w$]*)\s*:)/)
  if (!match) {
    if (['handler', 'kind', 'path'].includes(entry)) return { key: entry, value: entry }
    // 方法简写 handler(req, socket) {...}(upgrade 注册的常见形态)
    const method = entry.match(/^([A-Za-z_$][\w$]*)\s*\(/)
    return method === null ? null : { key: method[1], value: entry.slice(method[0].length - 1) }
  }
  if (entry.startsWith('...')) return { key: '...', value: entry.slice(3).trim() }
  return { key: match[1], value: entry.slice(match[0].length).trim() }
}

function isGatedExpression(text, aliases) {
  const call = text.match(/^([\w$]+|\([\w$.]+\s*\?\s*(?:withRouteGate|withHostGate)\s*:\s*(?:withRouteGate|withHostGate)\))\s*\(/)
  if (!call || matchingBracket(text, call[0].length - 1) !== text.length - 1) return false
  return call[1].startsWith('(') || GATE.test(call[1]) || aliases.has(call[1])
}

// 只解析仓库使用的两类包装函数，不用“函数体中提到过闸门”给整个函数授信。
function gateAliasesOf(code) {
  const aliases = new Set(), handlerAliases = new Set()
  for (const match of code.matchAll(/\bconst\s+(\w+)\s*=\s*\([\w, ]*\)\s*=>\s*([^;\n]+)/g)) {
    const [, name, body] = match
    if (!/\b(?:withRouteGate|withHostGate)\s*\(/.test(body)) continue
    // 除定义外只允许以调用形式使用，出现参数遮蔽或重名声明一律不推断。
    const uses = [...code.matchAll(new RegExp(`\\bfunction\\s*\\*?\\s*\\b${name}\\b|\\b${name}\\b(?!\\s*\\()`, 'g'))]
    if (uses.length !== 1) continue
    if (isGatedExpression(body.trim(), new Set())) handlerAliases.add(name)
    const registration = body.match(/^register\(\{\s*\.\.\.\w+\s*,\s*handler:\s*(.+)\s*\}\)$/)
    if (registration && isGatedExpression(registration[1].trim(), new Set())) aliases.add(name)
  }
  return { aliases, handlerAliases }
}

// 升级前必须检查同一次回问所得的状态码并中止拒绝的请求。
function isGatedHandlerBody(expression) {
  return /^\([^)]*\)\s*\{\s*const\s+(\w+)\s*=\s*hostRejection\(\s*ctx\s*,\s*req\s*,\s*['"]upgrade['"]\s*\)\s*;?\s*if\s*\(\s*\1\s*!==\s*undefined\s*\)\s*\{[^{}]*\breturn\b/.test(expression)
}

function lineOf(text, index) {
  let line = 1
  for (let i = 0; i < index && i < text.length; i++) if (text[i] === '\n') line += 1
  return line
}

function sourceFiles(dir) {
  const found = []
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const path = join(current, name)
      const stats = statSync(path)
      if (stats.isDirectory()) walk(path)
      else if (SOURCE_EXT.test(name)) found.push(path)
    }
  }
  if (statSafe(dir)) walk(dir)
  return found
}

function statSafe(path) {
  try { return statSync(path).isDirectory() } catch { return false }
}

// 注册点提取:NAME({...}) 且对象含 handler(附 kind/path/spread 之一,排除槽注册等)
export function registrationsIn(code) {
  const found = []
  for (const match of code.matchAll(/([A-Za-z_$][\w$]*)\s*\(\s*\{/g)) {
    const openBrace = match.index + match[0].length - 1
    const closeBrace = matchingBracket(code, openBrace)
    if (closeBrace === -1) continue
    const entries = objectEntries(code.slice(openBrace + 1, closeBrace))
    const properties = entries.map(propertyOf).filter((property) => property !== null)
    const handler = properties.find((property) => property.key === 'handler')
    if (handler === undefined) continue
    const routeLike = properties.some((property) => ['kind', 'path', '...'].includes(property.key))
    if (!routeLike) continue
    const path = properties.find((property) => property.key === 'path')?.value ?? ''
    found.push({
      callee: match[1],
      handler: handler.value,
      path,
      index: openBrace,
    })
  }
  return found
}

// 包级扫描:注册点带行号与文件。unrecognized 记录"有 webServer.register/
// registerUpgrade 调用但没有识别出注册对象"的位置(变量形态注册),避免扫描器被绕过后假绿。
export function scanPackage(packageDir) {
  const files = [...new Set([...sourceFiles(join(packageDir, 'src')), ...sourceFiles(join(packageDir, 'lib'))])]
  const codes = files.map((file) => ({ file, code: stripLiterals(readFileSync(file, 'utf8')) }))
  const registrations = []
  const unrecognized = []
  for (const { file, code } of codes) {
    if (file.endsWith('route-gate.mjs')) continue
    const { aliases, handlerAliases } = gateAliasesOf(code)
    const detected = new Set()
    for (const registration of registrationsIn(code)) {
      const kind = registration.callee === UPGRADE_CALLEE ? 'upgrade' : 'route'
      const entry = {
        file,
        line: lineOf(code, registration.index),
        callee: registration.callee,
        kind,
        handler: registration.handler,
        path: registration.path,
        gatedByCallee: kind === 'route' && aliases.has(registration.callee),
        gatedByHandler: kind === 'upgrade' ? isGatedHandlerBody(registration.handler) : isGatedExpression(registration.handler, handlerAliases),
      }
      entry.gated = entry.gatedByCallee || entry.gatedByHandler
      registrations.push(entry)
      detected.add(registration.index)
    }
    for (const call of code.matchAll(SERVER_REGISTRATION)) {
      const start = call.index + call[0].length
      const index = start + code.slice(start).search(/\S/)
      if (!detected.has(index)) unrecognized.push({ file, callee: call[1], line: lineOf(code, call.index) })
    }
  }
  return { registrations, unrecognized }
}

// 不以是否已经带副本作为唯一扫描依据。
export function scanPackages(packagesRoot) {
  const result = new Map()
  for (const name of readdirSync(packagesRoot).sort()) {
    const dir = join(packagesRoot, name)
    if (!statSafe(dir)) continue
    const hasCopy = ['src', 'lib'].some((sub) => existsFile(join(dir, sub, 'route-gate.mjs')))
    if (!hasCopy && !hasRegistrationSurface(dir)) continue
    result.set(name, { ...scanPackage(dir), hasRouteGateCopy: hasCopy })
  }
  return result
}

function hasRegistrationSurface(packageDir) {
  for (const sub of ['src', 'lib']) {
    for (const file of sourceFiles(join(packageDir, sub))) {
      let text = ''
      try { text = readFileSync(file, 'utf8') } catch { continue }
      if (stripLiterals(text).search(SERVER_REGISTRATION) !== -1) return true
    }
  }
  return false
}

function existsFile(path) {
  try { return statSync(path).isFile() } catch { return false }
}
