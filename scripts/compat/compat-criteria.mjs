// 兼容性判定链的匹配常量:run.mjs / browser-probe.mjs 同源引用,
// tests/compat-judges.test.mjs 断言其非平凡性(串漂移/恒真变异的秒级自检)。
export const WORKSPACE_TEXT = /工作区|Workspace/
export const FAIL_BANNER = 'Failed to load plugins'
export const IMPORT_FAIL_RE = /failed to import|did not activate/
export const TOKEN_RE = /token=([A-Za-z0-9_-]{8,})/g
export const UPSTREAM_PATHS = ['/chat/completions', '/messages']
export const PLATFORM_GATED_BUNDLES = ['@mzzsfy/dsh-shell-select']
export function expectedBundles(bundleNames, platform = process.platform) {
  return platform === 'win32' ? bundleNames : bundleNames.filter(name => !PLATFORM_GATED_BUNDLES.includes(name))
}
// 0.4.0-alpha.1 起后台任务(如会话标题生成)完成时弹系统 toast,其 innerText 命中
// roundtrip 探针的 error 选择器([role="alert"]),把对话回合误判为带错。toast 是
// 宿主任务通知而非对话回合错误:以「任务完成 + 耗时 + tokens」三元组合为结构签名
// 豁免(s 标志:条目内换行不阻断;真实回合错误不带该组合;任务失败 toast 不含
// 「任务完成」仍判红)
export const BENIGN_TOAST_RE = /任务完成.*?耗时.*?tokens/s
// Fixture 用户消息供 DOM roundtrip 判定；simulator 在 echo-enabled隔离 profile 中回显。
export const COMPAT_CHAT_MESSAGE = '回复:ok'
export const COMPAT_ANTHROPIC_MESSAGE = '回复:anth'
