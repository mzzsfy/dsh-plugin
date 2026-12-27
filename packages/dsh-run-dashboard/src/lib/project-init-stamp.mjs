// Windows 本机准备步骤：读取本轮临时脚本中的元数据，校验依赖目录并记下成功状态。
import { createHash } from 'node:crypto'
import { lstat, open, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const INSTALL_REQUIRED = 42

async function inspect(path) {
  return lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })
}

async function watchedDigest(path) {
  let current = '.'
  for (const segment of path.split('/').slice(0, -1)) {
    current = join(current, segment)
    const info = await inspect(current)
    if (!info) return '-'
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('监听目录不能是链接或普通文件。')
  }
  const before = await inspect(path)
  if (!before) return '-'
  if (!before.isFile() || before.nlink !== 1) throw new Error('监听项必须是普通文件且不是链接。')
  const file = await open(path, 'r')
  try {
    const opened = await file.stat()
    if (opened.dev !== before.dev || opened.ino !== before.ino) throw new Error('监听文件已变化，请重试。')
    const hash = createHash('sha256')
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk)
    return hash.digest('hex')
  } finally { await file.close() }
}

async function run(batch, stage) {
  if (!['check', 'save'].includes(stage)) throw new Error('无效的初始化操作。')
  const script = await readFile(batch, 'utf8')
  const { watch, seed, cacheKey, auto, kind, python } = JSON.parse(Buffer.from(script.match(/^rem RD_INIT (.+)$/m)[1], 'base64'))
  const directory = python ? '.venv' : kind === 'node' ? 'node_modules' : '.'
  const dir = await inspect(directory)
  if (dir && (!dir.isDirectory() || dir.isSymbolicLink())) throw new Error('依赖目录不能是链接或普通文件。')
  const stamp = join(directory, '.dsh-rd-init')
  const previous = await inspect(stamp)
  if (previous && (!previous.isFile() || previous.nlink !== 1 || previous.size > 256)) throw new Error('初始化标记异常。')
  const hash = createHash('sha256').update(seed)
  for (const path of watch) hash.update(await watchedDigest(path))
  const value = `${cacheKey}:${hash.digest('hex')}`
  if (stage === 'check' && auto && previous && await readFile(stamp, 'utf8') === value && (!python || (await inspect('.venv/Scripts/python.exe'))?.isFile())) return 0
  if (previous) await unlink(stamp)
  if (stage === 'save') {
    if (dir) await writeFile(stamp, value, { flag: 'wx' })
    return 0
  }
  return INSTALL_REQUIRED
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  run(process.argv[2], process.argv[3]).then(
    code => { process.exitCode = code },
    error => { console.error(error.message); process.exitCode = 2 },
  )
}
