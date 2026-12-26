import { join } from 'node:path'

// 聚合测试重定向了 HOME。只给浏览器进程恢复系统路径，保留隔离的 DSH_HOME 和临时浏览器配置。
export async function launchBrowser() {
  const home = process.env.DSH_REAL_HOME
  if (home && !process.env.PLAYWRIGHT_BROWSERS_PATH) {
    const cache = process.platform === 'win32' ? process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
      : process.platform === 'darwin' ? join(home, 'Library', 'Caches') : process.env.XDG_CACHE_HOME || join(home, '.cache')
    process.env.PLAYWRIGHT_BROWSERS_PATH = join(cache, 'ms-playwright')
  }
  const { chromium } = await import('playwright')
  const env = home ? { ...process.env, HOME: home, USERPROFILE: home } : process.env
  const attempts = [{}, { channel: 'chrome' }, { channel: 'msedge' }]
  const errors = []
  for (const options of attempts) {
    try {
      return await chromium.launch({ headless: true, env, ...options })
    } catch (error) {
      errors.push(String(error.message).split('\n')[0])
    }
  }
  throw new Error(`chromium 启动失败(已尝试 内置/chrome/msedge):\n${errors.join('\n')}`)
}
