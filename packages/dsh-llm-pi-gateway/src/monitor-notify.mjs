import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const executeFile = promisify(execFile)
const NOTIFY_TIMEOUT_MS = 10 * 1000
const title = '模型指纹匹配变更'

// 脚本固定，供应商与模型名仅作为数据传递。
const windowsToast = `
$ErrorActionPreference = 'Stop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
$manager = [Windows.UI.Notifications.ToastNotificationManager]
$xml = $manager::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$lines = $xml.GetElementsByTagName('text')
$lines.Item(0).AppendChild($xml.CreateTextNode($env:DSH_FP_TITLE)) | Out-Null
$lines.Item(1).AppendChild($xml.CreateTextNode($env:DSH_FP_BODY)) | Out-Null
$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
$manager::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($xml))`

export async function notifyChange({ provider, model, at, from, to }, {
  publish, warn = console.warn, platform = process.platform, execute = executeFile,
}) {
  const label = item => from.name === to.name ? item.id : item.name
  const body = `${provider}/${model}：${label(from)} → ${label(to)}`.replace(/[\r\n\0]/g, ' ')
  try { publish({ type: 'change', title, body, provider, model, at }) } catch { warn('指纹变更推送失败') }
  const options = { timeout: NOTIFY_TIMEOUT_MS, windowsHide: true }
  try {
    if (platform === 'win32') {
      await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsToast], {
        ...options, env: { ...process.env, DSH_FP_TITLE: title, DSH_FP_BODY: body },
      })
    } else if (platform === 'linux') {
      await execute('notify-send', ['--', title, body], options)
    } else if (platform === 'darwin') {
      await execute('osascript', ['-e', 'on run argv\n display notification (item 2 of argv) with title (item 1 of argv)\nend run', '--', title, body], options)
    } else warn('宿主平台不支持桌面通知')
  } catch { warn('指纹变更桌面通知失败，请检查宿主桌面环境与通知权限') }
}
