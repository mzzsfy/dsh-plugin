import { launchBrowser } from '../scripts/compat/probe-browser.mjs'

// 只在缺少浏览器时跳过；已安装但无法启动属于测试环境错误。
async function browserSkipReason() {
  let browser
  try {
    browser = await launchBrowser()
  } catch (error) {
    const errors = error.message.split('\n').slice(1)
    if (errors.length && errors.every(line => /doesn't exist|not found|not installed/i.test(line))) return '未安装可用的 Chromium、Chrome 或 Edge'
    throw error
  }
  await browser.close()
  return false
}

export const browserSkip = { skip: await browserSkipReason() }
