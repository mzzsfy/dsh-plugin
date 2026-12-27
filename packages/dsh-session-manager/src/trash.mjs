// 处置:跨平台把文件或目录移入系统回收站;系统回收站不可用的环境(容器无
// gio / dbus 等)降级为插件回收区(rename 搬移,跨设备回退复制),保持可还原。
// 执行器与 fs 可注入以便测试;失败按原样抛出,由调用方按失败矩阵处理。

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { cp, lstat, mkdir, readdir, rename, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'

const TRASH_TIMEOUT_MS = 60 * 1000
const execFilep = promisify(execFile)

/** 回收站目标的传递变量名;宿主半区与脚本共用,改一侧须同步 */
export const TRASH_ENV_NAME = 'DSH_TRASH_PATH'

// Windows 路径经环境变量传入:-Command 会把 argv 以空格重拼接为命令文本再解析,
// 路径走 argv 会在空格处断裂且存在被解析为脚本语句的注入面;环境变量不经
// PowerShell 文本解析,任意路径形态安全。按目标为目录或文件分派
// DeleteDirectory / DeleteFile;UIOption 枚举为 API 必需重载参数,在 -NonInteractive
// 宿主下无对话框,失败经 catch 置非零退出码直达失败矩阵(powershell.exe 对终止错误默认退出 0)。
const WIN_SCRIPT =
  '$ErrorActionPreference=\'Stop\'; Add-Type -AssemblyName Microsoft.VisualBasic; try { '
  + '$p=$env:' + TRASH_ENV_NAME + '; '
  + 'if ((Get-Item -LiteralPath $p).PSIsContainer) { '
  + "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin') } "
  + "else { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin') } "
  + 'exit 0 } catch { $_ | Out-String | Write-Error; exit 1 }'

/** 按平台产出回收站命令;win32 路径经 env 传递,其余平台走 argv 末位。 */
export function trashCommandFor(platform, path) {
  if (platform === 'win32') {
    return { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', WIN_SCRIPT], env: { [TRASH_ENV_NAME]: path } }
  }
  if (platform === 'darwin') {
    return {
      file: 'osascript',
      args: ['-e', 'on run argv', '-e', 'tell application "Finder" to delete POSIX file (item 1 of argv)', '-e', 'end run', path],
    }
  }
  return { file: 'gio', args: ['trash', path] }
}

/**
 * 把一个已存在的文件或目录移入系统回收站。
 * @param options.run - 注入的执行器,默认 promisify(execFile)
 */
export async function trashPath(path, options = {}) {
  const { platform = process.platform, run = execFilep, timeoutMs = TRASH_TIMEOUT_MS } = options
  const command = trashCommandFor(platform, path)
  const env = command.env ? { ...process.env, ...command.env } : undefined
  await run(command.file, command.args, { timeout: timeoutMs, env })
}

// 仅跨盘时枚举。复制期间出现新增、替换或写入，不再删源；不跟随链接。
async function treeRevision(fs, path) {
  const info = await fs.lstat(path)
  if (!info.isFile() && !info.isDirectory()) throw new Error('跨盘搬移不支持链接或特殊文件')
  const revision = [info.dev, info.ino, info.size, info.ctimeMs, info.mtimeMs]
  if (info.isDirectory()) {
    for (const name of (await fs.readdir(path)).sort()) revision.push(name, await treeRevision(fs, join(path, name)))
  }
  return revision
}

async function movePath(from, to, { fs: fsImpl = REAL_FS, check = () => {} }) {
  if (await fsImpl.lstat(to).catch((error) => {
    if (error.code !== 'ENOENT') throw error
  })) throw Object.assign(new Error('目标已存在，拒绝覆盖'), { code: 'EEXIST' })
  check()
  try {
    await fsImpl.rename(from, to)
  } catch (error) {
    if (!error || error.code !== 'EXDEV') throw error
    // 先独占目标目录，避免合并到竞争者创建的目录；失败不删源，也不代删未知目标。
    const before = await treeRevision(fsImpl, from)
    check()
    await fsImpl.mkdir(to)
    for (const name of await fsImpl.readdir(from)) {
      await fsImpl.cp(join(from, name), join(to, name), { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true })
    }
    const after = await treeRevision(fsImpl, from)
    if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('跨盘复制期间源目录变化，请核对两端后重试')
    check()
    await fsImpl.rm(from, { recursive: true })
  }
}

const REAL_FS = { rename, cp, rm, mkdir, lstat, readdir }

export function quarantinePath(path, quarantineDir, now = Date.now) {
  return join(quarantineDir, basename(path) + '-' + now() + '-' + randomUUID())
}

/**
 * 把目录搬入插件回收区，同一时刻的同名目录也分开保存。
 * @param options.fs - 注入的 fs 操作，默认真实实现
 * @param options.now - 注入的时钟,默认 Date.now
 */
export async function moveToQuarantine(path, quarantineDir, options = {}) {
  const { fs: fsImpl = REAL_FS, heldPath = quarantinePath(path, quarantineDir, options.now) } = options
  await fsImpl.mkdir(quarantineDir, { recursive: true })
  await movePath(path, heldPath, options)
  return heldPath
}

/**
 * 把回收区暂存的目录移回原位置;原位置已被占用时失败上抛,由调用方响应。
 * @param options.fs - 注入的 fs 操作(rename/cp/rm/mkdir),默认真实实现
 */
export async function restoreFromQuarantine(heldPath, originalPath, options = {}) {
  await movePath(heldPath, originalPath, options)
}
