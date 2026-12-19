// client 半区契约:slot 注册键、操作行动作行注入、请求路由与 nav-icons 声明。
// 无打包无 React 运行时,只做源码文本断言。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

test('不向文档注入 <style>,样式走组件内联 style', () => {
  assert.equal((source.match(/createElement\('style'\)/g) ?? []).length, 0)
  assert.doesNotMatch(source, /appendChild\(style\)/)
})

test('颜色只引用宿主语义别名,无 var() 字面 fallback', () => {
  assert.doesNotMatch(source, /var\(--dsw-[a-z0-9-]+,\s*(#|rgb)/)
})

test('编辑卡操作行注入检测按钮,幂等标记 + MutationObserver 补插与卸载清理', () => {
  assert.match(source, /BUTTON_ATTR = 'data-dsh-llm-pi-gateway-fingerprint'/)
  assert.match(source, /new MutationObserver\(/)
  assert.match(source, /querySelectorAll\(`\[\$\{BUTTON_ATTR\}\]`\)/)
  assert.match(source, /\.remove\(\)/)
})

test('检测按钮只挂在「取消」「保存」共同容器内', () => {
  assert.match(source, /ACTION_BUTTON_LABELS = \['取消', '保存'\]/)
  assert.match(source, /insertBefore\(button, container\.firstElementChild\)/)
})

test('浮层仍由 provider-card slot 承载,按钮不再渲染在槽位里', () => {
  assert.match(source, /SLOT_KEY = 'llm-pi-ai'/)
  assert.match(source, /slots\.inject\('settings\.models\.provider-card'/)
  assert.match(source, /name: 'settings\.models\.provider-card'/)
  assert.doesNotMatch(source, /h\('button', \{ type: 'button', style: UI\.btn, onClick: \(\) => setOpen\(true\) \}/)
})

test('已移除检测探针,只保留识别', () => {
  assert.doesNotMatch(source, /fingerprint\/probe/)
  assert.doesNotMatch(source, /'检测'/)
  assert.match(source, /\/api\/dsh-llm-pi-gateway\/fingerprint/)
})

test('识别走 SSE:挑战框提示词 + 实时输出 + 多选并发', () => {
  assert.match(source, /IDENTIFY_PATH = '\/api\/dsh-llm-pi-gateway\/fingerprint\/identify'/)
  assert.match(source, /REFRESH_PATH = '\/api\/dsh-llm-pi-gateway\/fingerprint\/refresh'/)
  assert.match(source, /CHALLENGE_COUNT = 3/)
  assert.match(source, /event === 'challenge'/)
  assert.match(source, /event === 'request'/)
  assert.match(source, /event === 'delta'/)
  assert.match(source, /event === 'reasoning'/)
  assert.match(source, /event === 'result'/)
  assert.match(source, /type: 'checkbox'/)
  assert.match(source, /识别所选/)
})

test('每模型单独 SSE POST:body 为 {provider,model,stream,reasoningEffort},不再有 targets', () => {
  assert.doesNotMatch(source, /targets/)
  assert.match(source, /body: JSON\.stringify\(\{ provider, model, stream: true, reasoningEffort \}\)/)
})

test('runId 隔离与批次生命周期:登记互斥、重测替换、全部终态后下次点击清旧卡', () => {
  assert.match(source, /runSeq \+= 1/)
  assert.match(source, /item\.runId === runId/)
  assert.match(source, /running\.includes\(key\)/)
  assert.match(source, /prev\.running\.length > 0/)
  assert.match(source, /event === 'stream-end' || event === 'stream-error'/)
  assert.match(source, /识别流提前结束/)
  assert.doesNotMatch(source, /Math\.random\(\)\.toString\(36\)/)
})

test('浮层只列当前 provider 的模型', () => {
  assert.match(source, /providerId: provider\.provider/)
  assert.match(source, /entry\.provider === providerId/)
})

test('识别历史走宿主后端持久化,不使用浏览器 localStorage', () => {
  assert.doesNotMatch(source, /localStorage/)
  assert.match(source, /HISTORY_PATH = '\/api\/dsh-llm-pi-gateway\/fingerprint\/history'/)
  assert.match(source, /writeHistory\(/)
  assert.match(source, /history: historyOfProvider\(body\.history, provider\.provider\)/)
})

test('模型列表搜索:按 id 子串过滤,不截断模型数量', () => {
  assert.doesNotMatch(source, /MAX_MODELS/)
  assert.match(source, /type: 'search'/)
  assert.match(source, /'aria-label': '搜索模型'/)
  assert.match(source, /toLowerCase\(\)\.includes\(needle\)/)
  assert.match(source, /没有匹配「/)
})

test('多段模型名:行键只在第一个斜杠拆分,不用 split("/")', () => {
  assert.doesNotMatch(source, /key\.split\('\/'\)/)
  assert.match(source, /parseModelKey = \(key\) =>/)
  assert.match(source, /key\.indexOf\('\/'\)/)
  assert.match(source, /key\.slice\(slash \+ 1\)/)
})

test('保留 nav-icons 图标声明样板', () => {
  assert.match(source, /__navicIcons\.register\(NAV_ICON\)/)
  assert.match(source, /__navicIconQueue\.push\(NAV_ICON\)/)
})
