// 仅处理参数边界，不展开变量或执行 shell。反斜线只在双引号前有转义含义。
export function parseArguments(text) {
  const args = []
  let word = ''
  let started = false
  let quote = -1
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (quote < 0 && /\s/.test(char)) {
      if (started) args.push(word)
      started = false
      word = ''
      continue
    }
    started = true
    if (char === '"') {
      quote = quote < 0 ? word.length : -1
    } else if (char === '\\') {
      const start = i
      while (text[i + 1] === '\\') i++
      const count = i - start + 1
      if (text[i + 1] !== '"') word += '\\'.repeat(count)
      else {
        word += '\\'.repeat(Math.floor(count / 2))
        if (count % 2) word += text[++i]
      }
    } else word += char
  }
  if (quote >= 0) word = word.slice(0, quote) + '"' + word.slice(quote)
  if (started) args.push(word)
  return args
}

export function formatArguments(args) {
  return args.map(arg => {
    if (arg && !/[\s"]/.test(arg)) return arg
    const escaped = arg.replace(/\\*(?="|$)/g, slashes => slashes + slashes).replaceAll('"', '\\"')
    return `"${escaped}"`
  }).join(' ')
}
