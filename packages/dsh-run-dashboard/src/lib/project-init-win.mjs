import { fileURLToPath } from 'node:url'
import { cmdQuote } from './targets.mjs'
import { INSTALL_REQUIRED } from './project-init-stamp.mjs'

// 参数随受管的批处理文件传递，不让 cmd 展开监听路径或把它们拼进命令。
export function windowsInit({ command, watch, seed, cacheKey, auto, kind, python }) {
  const meta = Buffer.from(JSON.stringify({ watch, seed, cacheKey, auto, kind, python })).toString('base64')
  const invoke = `${cmdQuote(process.execPath)} ${cmdQuote(fileURLToPath(new URL('./project-init-stamp.mjs', import.meta.url)))} "%~f0"`
  return [
    'setlocal DisableDelayedExpansion', 'set "ERRORLEVEL="', 'if "%~1"=="init" goto rd_init',
    `${invoke} check`, 'if "%errorlevel%"=="0" exit /b 0', `if not "%errorlevel%"=="${INSTALL_REQUIRED}" exit /b 1`,
    'cmd /d /s /c ""%~f0" init"', 'if not "%errorlevel%"=="0" exit /b %errorlevel%',
    `${invoke} save`, 'exit /b %errorlevel%', `rem RD_INIT ${meta}`, ':rd_init', command,
  ].join('\r\n')
}
