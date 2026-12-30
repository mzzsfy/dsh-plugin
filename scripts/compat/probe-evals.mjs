// 探针谓词与判定值表(纯常量模块,无 CLI 副作用):run.mjs 与
// tests/l3-probe-fixture.test.mjs 同源引用,fixture 自测防选择器/哨兵漂移静默失效
// 宿主 0.2.0 起无可用 provider 时 DeepSeekOnboardingDialog 自动弹出,输入框
// autoFocus 抢占焦点且 appRoot 置 inert:探针的 type 会整段落进 API Key 输入框,
// 中文消息触发「密钥格式错误」字段校验,发话被吞(FIND-020-1 伪影根因)。
// 每轮 type 前先关弹窗,type 后校验 composer 实际持有文本
export const dismissOnboardingEval = `(() => {
  const dialog = [...document.querySelectorAll('[role="dialog"]')].find((d) => (d.getAttribute('aria-label') ?? '').includes('API Key'));
  if (!dialog) {
    // 拆义(轮 3 收敛缺口③):无弹窗必须携带正信号(composer 在场 = 扫描确实活着
    // 且应用可交互);弹窗与 composer 双缺是 infra 异常,不得混入合法清空值
    const composer = document.querySelector('[contenteditable="true"]');
    return composer ? 'dialog-absent' : 'scan-inconclusive';
  }
  const later = [...dialog.querySelectorAll('button')].find((b) => b.textContent.trim() === '稍后配置');
  if (!later) return 'later-not-found';
  later.click();
  return 'dismissed';
})()`
export const verifyTypedEval = `(() => {
  const ce = document.querySelector('[contenteditable="true"]');
  return JSON.stringify({ composerText: ce?.textContent ?? 'missing' });
})()`
// 新建会话:aria-label 与可见文本并集匹配(先拼串后 includes;禁止「串+布尔」恒真形态)
// 点击后等旧会话流从 DOM 清空再视为已切换,避免后续发话仍落回旧会话。
export const newSessionEval = `(async () => {
  const hit = [...document.querySelectorAll('button')].find((b) => ((b.getAttribute('aria-label') ?? '') + ' ' + b.textContent).includes('新建会话'))
  if (!hit) return 'new-session-not-found'
  hit.click()
  const deadline = Date.now() + 15 * 1000
  while (Date.now() < deadline) {
    if (document.querySelectorAll('[data-chat-flow-kind]').length === 0) return 'clicked'
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return 'new-session-not-switched'
})()`
const MODEL_SELECTION_RETRY_BUDGET_MS = 10 * 1000
const MODEL_SELECTION_RETRY_INTERVAL_MS = 250
// 按会话切模型(不写全局默认):0.4.1 起全局默认写事务会翻回被 shell-select 禁用的
// 官方行,协议验证只需本会话下一次请求走目标 provider。返回结构化结果供步骤 expect;
// 会话被 keep-working 等写事务短暂占用时重试。
export function selectSessionModelEval(provider, model) {
  const providerLiteral = JSON.stringify(provider)
  const modelLiteral = JSON.stringify(model)
  return `(async () => {
    const selection = JSON.parse(window.localStorage.getItem('dsh.sessions.current') || '{}')
    if (typeof selection.sessionId !== 'string' || selection.sessionId === '') return { ok: false, error: 'no-current-session', attempts: 0 }
    const deadline = Date.now() + ${MODEL_SELECTION_RETRY_BUDGET_MS}
    let attempts = 0
    let last = { ok: false, error: 'not-attempted', attempts: 0 }
    while (Date.now() < deadline) {
      attempts += 1
      const res = await fetch('/api/session/selectModel', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: 'compat-select-model-' + Date.now() + '-' + attempts,
          method: 'session/selectModel',
          path: '/api/session/selectModel',
          payload: { args: { request: { sessionId: selection.sessionId, provider: ${providerLiteral}, model: ${modelLiteral} } } },
        }),
      })
      let body = null
      try { body = await res.json() } catch {}
      const result = body?.result
      last = {
        ok: res.ok === true && result?.ok === true,
        status: res.status,
        attempts,
        sessionId: selection.sessionId,
        selected: result?.value?.selected ?? null,
        error: result?.error ?? (body === null ? 'response-not-json' : null),
      }
      if (last.ok) return last
      const code = result?.error?.code
      if (code !== 'session/writer-held' && code !== 'session/agent-busy') return last
      await new Promise((resolve) => setTimeout(resolve, ${MODEL_SELECTION_RETRY_INTERVAL_MS}))
    }
    return last
  })()`
}
// 弹窗已清判定值表:dismiss 结果落在表内才允许发话判定继续(FIND-020-1 门);
// scan-inconclusive(双缺)故意不在表内——判定端必须红
export const ONBOARDING_CLEARED_VALUES = ['dialog-absent', 'dismissed']
