import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  CHANGE_TITLE, NOTIFY_TIMEOUT_MS, buildChangePayload, changeBody, defaultNotify,
  normalizeNotify, redactUrlUserinfo, sendWebhook,
} from './notify.mjs'

const executeFile = promisify(execFile)
const title = CHANGE_TITLE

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

export async function notifyChange(change, {
  publish, warn = console.warn, platform = process.platform, execute = executeFile,
  notifyConfig = defaultNotify(), dshIm, sendWebhookImpl = sendWebhook, fetchImpl,
}) {
  const { provider, model, at } = change
  const body = changeBody(change)
  try { publish({ type: 'change', title, body, provider, model, at }) } catch { warn('指纹变更推送失败') }
  // 外部推送不依赖浏览器在线:webhook 与 dsh-im 逐目标 fire-and-forget,失败只告警。
  const config = normalizeNotify(notifyConfig)
  if (config.webhookUrl.length > 0) {
    void Promise.resolve()
      .then(() => sendWebhookImpl({ url: config.webhookUrl, payload: buildChangePayload(change), fetchImpl }))
      .then(result => {
        if (result?.ok === false) warn(`指纹变更 webhook 推送失败：${redactUrlUserinfo(result.detail ?? '未知原因')}`)
      })
      .catch(() => { warn('指纹变更 webhook 推送失败') })
  }
  if (dshIm !== undefined && config.imTargets.length > 0) {
    const text = `${title}：${body}`
    for (const { botId, targetId } of config.imTargets) {
      void Promise.resolve()
        .then(() => dshIm.send(botId, targetId, text, { signal: AbortSignal.timeout(NOTIFY_TIMEOUT_MS) }))
        .catch(() => { warn('指纹变更 IM 推送失败') })
    }
  }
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
