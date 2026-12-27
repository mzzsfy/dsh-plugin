// 思考自动展开 Client 半区:纯前端 DOM 插件,流式思考自动展开最新一条。
// 以 DSH client-modules 自注册格式发布:__ModuleLoader__.load({id, factory})。
// 纯逻辑段在 LOGIC 标记之间,与 src/logic.mjs 保持同源,由 parity 测试(含逐函数
// 源码文本对比)保证;容器观察器句柄挂 window 代际槽,HMR 重评估先拆上一代。

// 导航图标声明:交给 dsh-settings-nav-icons 统一渲染;键 = 市场短名(发现页
// 收录显示形态);该插件未就绪时入队,由其启动时排空
if (typeof window !== 'undefined') {
  const NAV_ICON = { 'dsh-think-expand': 'spark' }
  if (window.__navicIcons !== undefined) window.__navicIcons.register(NAV_ICON)
  else if (Array.isArray(window.__navicIconQueue)) window.__navicIconQueue.push(NAV_ICON)
  else window.__navicIconQueue = [NAV_ICON]
}

window.__ModuleLoader__.load({
  id: '@mzzsfy/dsh-think-expand',
  factory(require) {
    const React = require('react')
    const { useState, useCallback } = React

    // ---- 官方 DOM 字面量标识(快照源码核实,不随 CSS Modules 哈希化) ----

    const SELECTOR_SCROLL = '[data-conversation-scroll]'
    const SELECTOR_CONVERSATION = '[data-conversation-content]'
    const ATTR_SESSION = 'data-conversation-session'
    const SELECTOR_SIDEBAR_CHAT = '[data-sidebar-chat]'

    function mainScroll() {
      return Array.from(document.querySelectorAll(SELECTOR_SCROLL)).find(el => !el.closest(SELECTOR_SIDEBAR_CHAT)) ?? null
    }

    const sessionOf = container => container?.closest(SELECTOR_CONVERSATION)?.getAttribute(ATTR_SESSION) ?? null
    const SELECTOR_ROW = '[data-variant="think"]'
    // 工具机行根:flowItem 全集(控制器排除思考行根);tool-call 节点内再按调用行细分
    const SELECTOR_ANY_ROW = '[data-chat-node-key]'
    const SELECTOR_HEAD = '[data-disclosure-row]'
    const SELECTOR_CALL = '[data-chat-call-id]'
    const SELECTOR_TOGGLE = '[role="button"][aria-expanded], button[aria-expanded]'
    const SELECTOR_BODY = '[class*="thinkBody"]'
    const SELECTOR_TOOL_BODY = '[class*="bodyWrap"]'
    // 回合过程组按钮:折叠完成回合后过程组内容置 hidden,工具行随内容不可见
    const SELECTOR_PROCESS = '[data-turn-process]'
    const SELECTOR_STEP_PROCESS = '[data-step-process]'
    const SELECTOR_STEP_HEAD = ':scope > :not([data-step-process-body]) > button[aria-expanded="false"]'
    const ATTR_STATE = 'data-state'
    const ATTR_EXPANDED = 'aria-expanded'
    const ATTR_VARIANT = 'data-variant'
    const ATTR_TURN = 'data-chat-turn'
    const ATTR_PROCESS = 'data-turn-process'
    const ATTR_FLOW_KIND = 'data-chat-flow-kind'
    const ATTR_STEP_PROCESS = 'data-step-process'
    const ATTR_STEP_BODY = 'data-step-process-body'
    const VARIANT_THINK = 'think'
    const FLOW_KIND_TOOL_CALL = 'tool-call'

    // ---- 配置常量 ----

    const OBSERVER_OPTIONS = {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [ATTR_EXPANDED, ATTR_STATE, 'hidden'],
      attributeOldValue: true,
    }
    // 同一滚动节点也可能换会话；哨兵只观察结构和会话身份。
    const SENTINEL_OPTIONS = { childList: true, subtree: true, attributeFilter: [ATTR_SESSION] }
    const SCAN_INTERVAL_MS = 50
    // 首扫延迟:首屏水合完成前行头点击会被宿主忽略,过早扫描会白点一次并留下
    // 假闩锁;等首屏交互就绪后再执行
    const INITIAL_SCAN_DELAY_MS = 800
    // 过程组点击意图定格延迟:官方 disclosure 同步翻 aria,留一拍让宿主提交后再读最终态
    const TURN_INTENT_SETTLE_MS = 50
    // 行头点击未提交(宿主重渲染/挂载瞬态)时的重试间隔与次数:覆盖首屏会话渲染窗口
    const CLICK_RETRY_DELAY_MS = 150
    const CLICK_RETRY_LIMIT = 20

    // ---- 模式开关:仅思考(默认) / 跟随最新工具行;值持久在 localStorage ----

    const STORAGE_KEY = 'dsh-think-expand:expandAll'
    const STORAGE_ON = 'on'

    function readExpandAll() {
      try {
        return window.localStorage.getItem(STORAGE_KEY) === STORAGE_ON
      } catch {
        return false
      }
    }

    function writeExpandAll(value) {
      try {
        window.localStorage.setItem(STORAGE_KEY, value ? STORAGE_ON : 'off')
        return true
      } catch {
        return false
      }
    }

    let expandAll = readExpandAll()
    let stored = true

    /* LOGIC-BEGIN */
    // 纯逻辑层:与 src/logic.mjs 同源实现,禁止只改其一。

    // 已见文本 Map 容量上限,超出按插入序裁剪最旧条目(手动/已读标记增长有界)。
    const SEEN_MAP_CAP = 10 * 20

    // 插件展开行 uid 记录上限(用户收起意图识别用),超出整体清空(防御性有界)。
    const EXPANDED_CAP = 64

    function capMap(map, cap = SEEN_MAP_CAP) {
      while (map.size > cap) {
        const oldest = map.keys().next()
        if (oldest.done) break
        map.delete(oldest.value)
      }
      return map
    }

    // 观察器重挂判定:已观察节点为空或与当前容器不一致(容器被重建)即需重挂,
    // 旧观察器 disconnect,避免 detached 节点泄漏与观察永久失效。
    function needsReattach(observed, current) {
      return observed === null || observed !== current
    }

    // 行状态字面量,与官方 ReasoningRow 的 data-state 一致。
    const STATE_RUNNING = 'running'
    const STATE_OK = 'ok'

    // 前缀匹配:空串 seen 会命中任意行,视为无匹配。
    function prefixOf(seen, text) {
      return seen.length > 0 && text.length >= seen.length && text.startsWith(seen)
    }

    // 标记命中:双侧行身份在场时 uid 优先(流式短前缀快照在不同行同名开头时前缀会错配),
    // 任一侧无 uid 退化为纯前缀匹配。
    function matchMark(entry, uid, text) {
      if (entry.uid !== undefined && uid !== undefined && entry.uid !== uid) return false
      return prefixOf(entry.seen, text)
    }

    function findSeenKey(map, uid, text) {
      for (const [key, entry] of map) {
        if (matchMark(entry, uid, text)) return key
      }
      return null
    }

    function isCurrent(registry, uid, text) {
      return registry.current !== null && matchMark(registry.current, uid, text)
    }

    // 同文不同行的意图互不覆盖；无行身份时才按文本登记。
    function putSeen(map, uid, seen) {
      map.set(uid ?? seen, { uid, seen })
      capMap(map)
    }

    // uid 记录容量裁剪:超出整体清空(记录仅服务收起意图识别,清空只损失一轮记忆)。
    function capSet(set, cap = EXPANDED_CAP) {
      if (set.size > cap) set.clear()
      return set
    }

    function createRegistry() {
      return { marks: new Map(), manual: new Map(), read: new Map(), current: null, expanded: new Set() }
    }

    // 当前插件行定位:uid 优先(行序上 current 必然靠后,findLastIndex 消解同开头
    // 历史行的前缀错配),无 uid 退化为前缀匹配。
    function findRow(registry, rows) {
      const current = registry.current
      if (current.uid !== undefined) {
        for (let index = rows.length - 1; index >= 0; index -= 1) {
          if (rows[index].uid === current.uid) return index
        }
        return -1
      }
      for (let index = rows.length - 1; index >= 0; index -= 1) {
        if (rows[index].headable && prefixOf(current.seen, rows[index].bodyText)) return index
      }
      return -1
    }

    // 首扫/打开会话守卫:存在非末条展开行(归属未知,可能为用户手动或上一代插件)
    // 时不自动展开末行,首帧不制造第二条展开。rows 为任意行形态,headable 判定可识别行。
    function hasForeignExpandedRow(rows, headable) {
      let last = -1
      rows.forEach((row, index) => { if (headable(row)) last = index })
      return rows.some((row, index) => index !== last && headable(row) && row.expanded)
    }

    // 打开会话/刷新:展开最后一条可识别思考行,其余保持收起。
    // 仅依据内建字段(data-state / aria-expanded)判定,不依赖正文挂载;
    // 存在运行行(流式接管)或其他展开行(用户手动意图)时不干预。
    function planFinal(rows) {
      const actions = []
      if (rows.some((row) => row.headable && row.state === STATE_RUNNING)) return { actions }
      if (hasForeignExpandedRow(rows, (row) => row.headable)) return { actions }
      let last = -1
      for (let index = rows.length - 1; index >= 0; index -= 1) {
        if (rows[index].headable) {
          last = index
          break
        }
      }
      if (last < 0) return { actions }
      if (!rows[last].expanded) actions.push({ index: last, kind: 'expand' })
      return { actions }
    }

    // 行结构:{ uid, headable, state, bodyText, expanded, plugged }。headable=false 表示识别失败,永不干预;
    // uid 为控制器侧行身份(元素稳定标识),标记命中按 uid 优先、前缀兜底;
    // plugged 为插件动作的闩锁标记(展开记入,收起解除),用于区分手动展开。
    // options.suppressManual 为真时跳过手动识别(容器重挂后首扫,既存展开行视为中性,
    // 防止把上一代插件展开误登记为手动意图)。
    // 返回 { actions: [{ index, kind: 'expand' | 'collapse' }] },registry 原位更新。
    function plan(registry, rows, options = {}) {
      const actions = []

      // 手动行识别:已展开但无插件动作闩锁且非当前行 → 手动集合,此后永不干预;
      // 手动意图出现即收起当前插件行(至多一条展开)。
      // running 行同样识别:插件展开带 plugged 闩锁,无闩锁的展开即用户手动意图;
      // 正文未挂载时不识别,空串 seen 会污染全部前缀匹配。
      if (options.suppressManual !== true) {
        for (const [index, row] of rows.entries()) {
          if (!row.headable || !row.expanded || row.bodyText === '' || row.plugged) continue
          if (findSeenKey(registry.marks, row.uid, row.bodyText) !== null) continue
          if (isCurrent(registry, row.uid, row.bodyText)) continue
          // 回合收尾宿主重建行(uid 变)后,已读标记按纯前缀兜底命中:保持用户收起意图,
          // 不再把该行登记为手动展开(手动集合会永久免干预,收起意图就此丢失)。
          // 同元素重展开例外:插件曾展开过该行(expanded 记录)且 uid 匹配,收起后用户
          // 再次手动展开是新的手动意图,清除已读命中键后落入手动登记;重建行 uid 失配
          // 不命中 expanded,保持收起语义不变。已知权衡:宽松已读(uid 缺失)跨行前缀
          // 命中时,重展开他行会连带清除待重建行的收起保护(同文本前缀 + 双行 + 特定
          // 时序才触发,与宽松已读既有权衡同族)。
          const readKey = findSeenKey(registry.read, row.uid, row.bodyText)
          if (readKey !== null) {
            if (row.uid !== undefined && registry.expanded.has(row.uid)) registry.read.delete(readKey)
            else {
              actions.push({ index, kind: 'collapse' })
              continue
            }
          }
          if (findSeenKey(registry.manual, row.uid, row.bodyText) === null) {
            putSeen(registry.manual, row.uid, row.bodyText)
            if (registry.current !== null) {
              const currentIndex = findRow(registry, rows)
              const currentRow = currentIndex >= 0 ? rows[currentIndex] : null
              if (currentRow !== null && currentRow.expanded) actions.push({ index: currentIndex, kind: 'collapse' })
              registry.marks.delete(registry.current.uid ?? registry.current.seen)
              registry.current = null
            }
          }
        }
      }

      // 插件展开的行变为收起 → 手动收起,视为已读。同元素折叠写 uid 限定已读
      // (不拦同开头新回合行);元素定位丢失(宿主回合收尾重建行,uid 失配)时
      // 改写宽松已读(纯前缀命中),否则收起意图随 uid 失配永久丢失(FIND-RC2-2)。
      // 闩锁仍在的收起不是用户操作(宿主重置折叠/点击未生效),保留 current 待重展开。
      if (registry.current !== null) {
        const index = findRow(registry, rows)
        const currentRow = index >= 0 ? rows[index] : null
        if (index < 0 || (currentRow !== null && !currentRow.expanded && !currentRow.plugged)) {
          putSeen(registry.read, index < 0 ? undefined : registry.current.uid, registry.current.seen)
          registry.marks.delete(registry.current.uid ?? registry.current.seen)
          registry.current = null
        }
      }

      // 流式目标行:优先唯一 running 尾块;running 缺失(宿主形态变更,兜底)时退化为
      // 最后一条可识别行;多行 running 仍视为历史批量/异常,
      // 不干预。收起态宿主不渲染正文,正文未挂载的行同样入选:展开后正文挂载,
      // 下一轮在此补登记。
      const running = []
      rows.forEach((row, index) => {
        if (row.headable && row.state === STATE_RUNNING) running.push(index)
      })
      let targetIndex = -1
      if (running.length === 1) targetIndex = running[0]
      else if (running.length === 0) {
        for (let index = rows.length - 1; index >= 0; index -= 1) {
          if (rows[index].headable) {
            targetIndex = index
            break
          }
        }
      }
      if (targetIndex < 0) return { actions }
      const target = rows[targetIndex]

      if (findSeenKey(registry.manual, target.uid, target.bodyText) !== null) return { actions }
      if (findSeenKey(registry.read, target.uid, target.bodyText) !== null) return { actions }
      if (isCurrent(registry, target.uid, target.bodyText)) {
        // 闩锁仍在而收起(宿主重置折叠):当前末行重展开;用户收起已清闩锁
        if (!target.expanded && target.plugged) actions.push({ index: targetIndex, kind: 'expand' })
        return { actions }
      }

      // 用户对插件已展开 running 行的收起:登记宽松已读(纯前缀,跨 uid 重渲染稳定),
      // 不再周期性强制重展开(FIND-RC2-3);正文未挂载时保留展开记录,正文到位后
      // 下一轮在此补写已读。uid 记录仅服务控制器行(控制器恒派 uid),无 uid 行
      // (测试桩/异常形态)不记录,保持原语义。已知权衡:宽松已读按登记时文本快照
      // 前缀命中,后续回合以该全文为前缀的展开行会被压制自动展开(概率低,cap
      // 裁剪有界),换取收起意图跨重建存活。
      if (!target.expanded && target.uid !== undefined && registry.expanded.has(target.uid) && !target.plugged) {
        if (target.bodyText !== '') putSeen(registry.read, undefined, target.bodyText)
        return { actions }
      }

      // 新思考行出现:收起旧的插件行(手动行除外),展开新行。
      if (registry.current !== null) {
        const oldIndex = findRow(registry, rows)
        const oldIsManual = findSeenKey(registry.manual, registry.current.uid, registry.current.seen) !== null
        const old = oldIndex >= 0 ? rows[oldIndex] : null
        if (!oldIsManual && old !== null && old.expanded) actions.push({ index: oldIndex, kind: 'collapse' })
        registry.marks.delete(registry.current.uid ?? registry.current.seen)
        registry.current = null
      } else {
        // 正文未挂载时刚展开的行来不及登记 current,新行就已出现:按展开记录接管
        for (let index = 0; index < rows.length; index += 1) {
          if (index === targetIndex) continue
          if (isTakeoverRow(registry, rows[index])) actions.push({ index, kind: 'collapse' })
        }
      }

      if (!target.expanded) {
        actions.push({ index: targetIndex, kind: 'expand' })
        if (target.uid !== undefined) capSet(registry.expanded.add(target.uid))
      }
      // 正文未挂载时仅展开不登记,空串 seen 会污染全部前缀匹配;正文挂载后下轮补登记。
      // suppressManual 首扫遇既存展开行(无插件闩锁)时不登记:该行属中性既存形态,
      // 登记会把下一拍的常规扫描挡在 isCurrent,手动意图识别永久失效
      if (target.bodyText !== '' && !(target.expanded && options.suppressManual === true)) {
        registerCurrent(registry, target.uid, target.bodyText)
      }
      return { actions }
    }

    // 接管判定:插件展开过(展开记录在)、仍展开、闩锁在(非用户收起)、非手动行。
    function isTakeoverRow(registry, row) {
      if (!row.expanded || row.uid === undefined) return false
      if (!registry.expanded.has(row.uid)) return false
      if (row.plugged === false) return false
      return findSeenKey(registry.manual, row.uid, row.bodyText) === null
    }

    // 当前插件行登记:current 与 marks 的单点写入口,状态形态单点拥有。
    function registerCurrent(registry, uid, seen) {
      registry.current = { uid, seen }
      putSeen(registry.marks, uid, seen)
      if (uid !== undefined) capSet(registry.expanded.add(uid))
    }

    // ---- 工具机:与思考机独立的第二状态机(跟随最新工具行) ----

    // 行结构:{ uid, expandable, expanded, plugged, bodyText, manuallyCollapsed }。
    // 独立 registry/current/manual/read,与思考机互不读写;共享 seen 存取助手与
    // 容量上限。目标行 = 文档序最后一个可展开行(工具流 state 形态多样,不按
    // state 选行;preparing 行无官方 expandable 标记天然落选);至多一条工具行展开。
    function createToolsRegistry() {
      return { current: null, marks: new Map(), manual: new Map(), read: new Map(), expanded: new Set() }
    }

    function planTools(registry, rows, options = {}) {
      const actions = []

      // 工具行标记命中:uid 双侧在场即按身份命中(工具行正文会被宿主在展开后改写,
      // 文本前缀不可靠);任一侧无 uid 退化为前缀匹配。思考机仍走文本前缀(思考正文
      // 只追加不改写),两机匹配语义分治。
      const seenKey = (map, uid, text) => {
        for (const [key, entry] of map) {
          if (uid !== undefined && entry.uid !== undefined) {
            if (entry.uid === uid) return key
            continue
          }
          if (prefixOf(entry.seen, text)) return key
        }
        return null
      }
      const isCurrentRow = (uid, text) => {
        if (registry.current === null) return false
        if (uid !== undefined && registry.current.uid !== undefined) return registry.current.uid === uid
        return prefixOf(registry.current.seen, text)
      }

      // 手动识别:已展开且无插件闩锁 → manual(永不干预);正文未挂载不识别。
      // 常规扫描不依赖 current 是否在场:用户手动行先于 current 判定登记,避免被
      // 末行目标收编后收起;首扫由 suppressManual 保持既存展开行中性。
      for (const [index, row] of rows.entries()) {
        if (row.manuallyCollapsed) {
          if (row.expandable && row.expanded) actions.push({ index, kind: 'collapse' })
          continue
        }
        if (options.suppressManual !== true) {
          // 无 current 时缺 uid 的行无法与同文本目标区分,不登记为手动,避免误挡目标
          if (registry.current === null && row.uid === undefined) continue
          if (!row.expandable || !row.expanded || row.bodyText === '' || row.plugged) continue
          if (seenKey(registry.marks, row.uid, row.bodyText) !== null) continue
          if (isCurrentRow(row.uid, row.bodyText)) continue
          const readKey = seenKey(registry.read, row.uid, row.bodyText)
          if (readKey !== null) {
            if (row.uid !== undefined && registry.expanded.has(row.uid)) registry.read.delete(readKey)
            else {
              actions.push({ index, kind: 'collapse' })
              continue
            }
          }
          if (seenKey(registry.manual, row.uid, row.bodyText) === null) {
            putSeen(registry.manual, row.uid, row.bodyText)
            if (registry.current !== null) {
              const currentIndex = findRow(registry, rows)
              const currentRow = currentIndex >= 0 ? rows[currentIndex] : null
              if (currentRow !== null && currentRow.expanded) actions.push({ index: currentIndex, kind: 'collapse' })
              registry.marks.delete(registry.current.uid ?? registry.current.seen)
              registry.current = null
            }
          }
        }
      }

      // 插件展开行被收起 → 已读(该工具行不再展开);闩锁仍在的收起是宿主重置,保留 current
      if (registry.current !== null) {
        const index = findRow(registry, rows)
        if (index < 0 || !rows[index].expandable || (!rows[index].expanded && !rows[index].plugged)) {
          putSeen(registry.read, registry.current.uid, registry.current.seen)
          registry.marks.delete(registry.current.uid ?? registry.current.seen)
          registry.current = null
        }
      }

      // 目标行:文档序最后一个可展开行;无则不干预
      let targetIndex = -1
      for (let index = rows.length - 1; index >= 0; index -= 1) {
        if (rows[index].expandable) { targetIndex = index; break }
      }
      if (targetIndex < 0) return { actions }
      const target = rows[targetIndex]

      if (target.manuallyCollapsed) return { actions }
      if (seenKey(registry.manual, target.uid, target.bodyText) !== null) return { actions }
      if (seenKey(registry.read, target.uid, target.bodyText) !== null) return { actions }
      if (isCurrentRow(target.uid, target.bodyText)) {
        // 闩锁仍在而收起(宿主重置折叠):当前末行重展开;用户收起已清闩锁
        if (!target.expanded && target.plugged) actions.push({ index: targetIndex, kind: 'expand' })
        return { actions }
      }

      // 工具行只按身份登记收起，避免不同调用的相同标题互相遮挡。
      // 闩锁仍在说明宿主重置而非用户收起,继续走下方重展开
      if (!target.expanded && target.uid !== undefined && registry.expanded.has(target.uid) && !target.plugged) {
        putSeen(registry.read, target.uid, target.bodyText)
        return { actions }
      }

      // 新目标行:收起旧插件行(手动行除外),展开目标行
      if (registry.current !== null) {
        const oldIndex = findRow(registry, rows)
        const oldIsManual = seenKey(registry.manual, registry.current.uid, registry.current.seen) !== null
        const old = oldIndex >= 0 ? rows[oldIndex] : null
        if (!oldIsManual && old !== null && old.expanded) actions.push({ index: oldIndex, kind: 'collapse' })
        registry.marks.delete(registry.current.uid ?? registry.current.seen)
        registry.current = null
      } else {
        // 正文未挂载时刚展开的行来不及登记 current,新行就已出现:按展开记录接管
        for (let index = 0; index < rows.length; index += 1) {
          if (index === targetIndex) continue
          if (isTakeoverRow(registry, rows[index])) actions.push({ index, kind: 'collapse' })
        }
      }

      if (!target.expanded) {
        actions.push({ index: targetIndex, kind: 'expand' })
        if (target.uid !== undefined) capSet(registry.expanded.add(target.uid))
      }
      // 与思考机同一首扫守卫:既存展开行(suppressManual)属中性,不得登记为插件
      // current/expanded,否则下一拍常规扫描被 isCurrent 挡住,手动意图识别永久失效
      if (target.bodyText !== '' && !(target.expanded && options.suppressManual === true)) {
        registerCurrent(registry, target.uid, target.bodyText)
      }
      return { actions }
    }
    /* LOGIC-END */

    // ---- DOM 控制器:识别行、执行展开/收起、MutationObserver 接线 ----

    let registry = createRegistry()
    // 工具机登记表:与思考机独立,开启工具跟随时运行
    let toolsRegistry = createToolsRegistry()
    // 只有用户明确收起的意图可随调用跨元素存活；展开记录、闩锁和 current 只认元素。
    const foldedToolKeys = new Map()
    let containerObserver = null
    let bodySentinel = null
    let observedContainer = null
    let observedSession = null
    let attachment = 0
    // 插件动作闩锁:展开记入、收起解除,语义为"自上次收起以来的插件动作",
    // 保证用户收起后再手动展开同一条能被识别为手动意图(至多一条展开契约)
    let pluginExpandedEls = new WeakSet()
    // 首扫时既有展开行视为中性:后续常规扫描不得把它们当作新出现的外来展开行,
    // 否则既有的"手动行与新末行并存"会被守卫误伤
    let neutralExpandedEls = new WeakSet()
    // 用户点击展开的行(首扫后):意图在宿主提交前即成立,守卫不得把它当外来行拦截,
    // 否则行集合不变时手动登记永远等不到下一拍,后续自动展开被永久卡住
    let userExpandedEls = new WeakSet()
    let applyingAction = false
    // 用户手动折叠过程组的回合(回合号):该回合过程组不再由插件展开
    let manualTurns = new Set()
    // 已自动展开过程组的回合(回合号):只记录点击成功,防同一回合重复点击
    let openedTurns = new Set()
    // 过程组点击重试:宿主吞掉点击后按行头同款间隔重试,期间扫描暂停行决策
    let pendingProcessClick = null
    // 每类只等待自己的点击确认；同一次交接的收起与展开各自重试。
    const thinkClicks = new Map()
    const toolClicks = new Map()
    const clicksFor = row => row.headable === undefined ? toolClicks : thinkClicks
    let failedClicks = new WeakMap()
    const lateToolOpens = new Set()
    // 行身份:元素稳定 uid(WeakMap 计数器),行重排/文本增长不影响标记命中
    const rowUidMap = new WeakMap()
    let rowUidSeq = 0
    function rowUid(el) {
      let uid = rowUidMap.get(el)
      if (uid === undefined) {
        rowUidSeq += 1
        uid = rowUidSeq
        rowUidMap.set(el, uid)
      }
      return uid
    }

    // final 握手状态单点:pending(容器就绪待执行)→ awaitRegister(已展开待登记),
    // el 为待登记/待登记中的行元素(登记完成即清引用,不延长 detached 子树寿命);
    // 思考机与工具机各持一套(finalState / toolsFinalState),登记按所属机分流
    const finalState = { pending: false, awaitRegister: false, el: null }
    const toolsFinalState = { pending: false, awaitRegister: false, el: null }

    function describeRow(el) {
      const head = el.querySelector(SELECTOR_HEAD)
      const state = el.getAttribute(ATTR_STATE)
      const headable = head !== null && (state === STATE_RUNNING || state === STATE_OK)
      const body = headable ? el.querySelector(SELECTOR_BODY) : null
      return {
        el,
        head,
        uid: rowUid(el),
        turn: el.closest('[' + ATTR_TURN + ']')?.getAttribute(ATTR_TURN) ?? null,
        headable,
        state,
        bodyText: body !== null ? body.textContent || '' : '',
        expanded: head !== null && head.getAttribute(ATTR_EXPANDED) === 'true',
        plugged: pluginExpandedEls.has(el),
      }
    }

    // 工具行折叠头:官方 DisclosureRow(行本身或行内前导按钮)或自定义 toolview 的
    // [role=button]/button[aria-expanded];嵌套调用只认归属本调用的控件。
    function findToolToggle(scope) {
      if (scope.hasAttribute?.('data-chat-call-id') !== true) {
        const row = scope.querySelector(SELECTOR_HEAD)
        if (row === null) return null
        return row.getAttribute(ATTR_EXPANDED) !== null ? row : row.querySelector?.('[aria-expanded]') ?? null
      }
      for (const row of scope.querySelectorAll(SELECTOR_HEAD)) {
        if (row.closest(SELECTOR_CALL) !== scope) continue
        const toggle = row.getAttribute(ATTR_EXPANDED) !== null ? row : row.querySelector?.('[aria-expanded]') ?? null
        if (toggle !== null) return toggle
      }
      for (const toggle of scope.querySelectorAll(SELECTOR_TOGGLE)) {
        if (toggle.closest(SELECTOR_CALL) !== scope || toggle.closest(SELECTOR_HEAD) !== null) continue
        return toggle
      }
      return null
    }

    // 同一回合内按调用区分；只有单行节点可用流节点键代替调用标识。缺证据只认本元素。
    function toolKeyOf(el, turn) {
      const call = el.getAttribute('data-chat-call-id')
      const node = el.getAttribute('data-chat-node-key')
      if (observedSession?.trim() && turn?.trim()) {
        if (call?.trim()) return JSON.stringify([observedSession, turn, 'call', call])
        if (node?.trim() && !el.hasAttribute?.('data-chat-call-id')) return JSON.stringify([observedSession, turn, 'node', node])
      }
      return null
    }

    function describeToolRow(el) {
      const head = findToolToggle(el)
      const turn = el.closest('[' + ATTR_TURN + ']')?.getAttribute(ATTR_TURN) ?? el.getAttribute(ATTR_TURN)
      const toolKey = toolKeyOf(el, turn)
      const body = head !== null ? el.querySelector(SELECTOR_TOOL_BODY) : null
      const bodyText = body !== null
        ? body.textContent || ''
        : head !== null && !head.hasAttribute('data-disclosure-row') ? head.textContent || '' : ''
      return {
        el,
        head,
        uid: rowUid(el),
        toolKey,
        manuallyCollapsed: foldedToolKeys.has(toolKey),
        turn,
        expandable: head !== null,
        bodyText,
        expanded: head !== null && head.getAttribute(ATTR_EXPANDED) === 'true',
        plugged: pluginExpandedEls.has(el),
      }
    }

    // 剥离 el 等控制器字段,保持 plan()/planTools() 纯度(单点定义防行结构加字段时漏改)
    const toLogicRows = (described) => described.map(({ uid, headable, state, bodyText, expanded, plugged }) =>
      ({ uid, headable, state, bodyText, expanded, plugged }))
    const toToolLogicRows = (described) => described.map(({ uid, expandable, bodyText, expanded, plugged, manuallyCollapsed }) =>
      ({ uid, expandable, bodyText, expanded, plugged, manuallyCollapsed }))

    // 行集分发:思考机恒认思考行;工具机行根 = flowItem 全集 − 思考行根。
    // tool-call 节点按 [data-chat-call-id] 逐调用取行,覆盖工具树嵌套子调用与
    // 插件自定义 toolview;其余节点整行取首个官方 DisclosureRow。
    const collectRows = (container) => Array.from(container.querySelectorAll(SELECTOR_ROW), describeRow)
    const collectToolRows = (container) => {
      const rows = []
      for (const flow of container.querySelectorAll(SELECTOR_ANY_ROW)) {
        if (flow.getAttribute(ATTR_VARIANT) === VARIANT_THINK || flow.querySelector(SELECTOR_ROW) !== null) continue
        if (flow.getAttribute(ATTR_FLOW_KIND) === FLOW_KIND_TOOL_CALL) {
          const calls = flow.querySelectorAll(SELECTOR_CALL)
          if (calls.length > 0) {
            for (const call of calls) rows.push(describeToolRow(call))
            continue
          }
        }
        rows.push(describeToolRow(flow))
      }
      return rows
    }

    // 隐藏祖先的官方展开入口:步骤组主体由组头按钮展开,整个回合过程组由该回合
    // 过程按钮展开。只点击宿主折叠控件,不派发 beforematch——宿主把 beforematch
    // 当阅读手势,会取消待定跟随并打断原生动画,折叠动画期间留下残余置底空间。
    function turnProcessToggle(scope) {
      const turn = scope?.getAttribute(ATTR_TURN)
      if (turn === null || turn === undefined) return null
      for (const button of observedContainer?.querySelectorAll(SELECTOR_PROCESS) ?? []) {
        if (button.getAttribute(ATTR_PROCESS) === turn && button.getAttribute(ATTR_EXPANDED) === 'false') return button
      }
      return null
    }

    function revealToggle(ancestor) {
      if (ancestor.hasAttribute(ATTR_STEP_BODY)) {
        const group = ancestor.closest(SELECTOR_STEP_PROCESS)
        return group?.querySelector(SELECTOR_STEP_HEAD) ?? turnProcessToggle(group)
      }
      if (ancestor.hasAttribute(ATTR_STEP_PROCESS)) return turnProcessToggle(ancestor)
      return null
    }

    // 隐藏祖先的宿主折叠入口按由外到内收集并同任务点击
    function revealAncestors(el) {
      const toggles = []
      for (let ancestor = el; ancestor !== null; ancestor = ancestor.parentElement) {
        if (!ancestor.hasAttribute('hidden')) continue
        const toggle = revealToggle(ancestor)
        if (toggle !== null && !toggles.includes(toggle)) toggles.push(toggle)
      }
      // 由外到内点开宿主折叠入口,同一任务内提交,避免折叠保护先记下高度差
      for (let index = toggles.length - 1; index >= 0; index -= 1) clickHead(toggles[index])
      return { clicked: toggles.length > 0, visible: !hasHiddenAncestor(el) }
    }

    // 最新回合号:DOM 序最后一个过程组按钮的回合;无回合时 null
    function latestTurnId(container) {
      const buttons = container.querySelectorAll(SELECTOR_PROCESS)
      const last = buttons[buttons.length - 1]
      return last === undefined ? null : last.getAttribute(ATTR_PROCESS)
    }

    // 宿主折叠完成回合时过程组内容置 hidden(工具行随内容不可见),最新回合的行
    // 因此不可见也不可决策;展开最新回合过程组让行重新可见。用户手动折叠过的
    // 回合不展开,已展开过的回合不重复点击。
    function ensureLatestTurnOpen(container) {
      if (pendingProcessClick !== null) return false
      const buttons = container.querySelectorAll(SELECTOR_PROCESS)
      const last = buttons[buttons.length - 1]
      if (last === undefined) return false
      const turn = last.getAttribute(ATTR_PROCESS)
      // 宿主把过程组收起/展开多次时,点击成功后清掉记录,回合完成折叠后仍可再展开;
      // 记录只用于抑制"点了没生效"的重复点击
      if (last.getAttribute(ATTR_EXPANDED) !== 'false') {
        if (turn !== null) openedTurns.delete(turn)
        return false
      }
      if (turn === null || manualTurns.has(turn) || openedTurns.has(turn)) return false
      applyingAction = true
      try { last.click() } finally { applyingAction = false }
      // 点击被宿主吞掉时不在 openedTurns 留下成功记录,按固定间隔重试同一按钮;
      // 重试期间 ensure 不再点击,行决策可继续按当前行集进行
      if (last.getAttribute(ATTR_EXPANDED) !== 'true') {
        pendingProcessClick = { el: last, turn, tries: 0, timer: null }
        pendingProcessClick.timer = setTimeout(settleProcessClick, CLICK_RETRY_DELAY_MS)
      } else {
        openedTurns.add(turn)
      }
      return true
    }

    // 用户手动收起不经 applyAction(闩锁解除只发生在插件 collapse 分支):
    // 已经切换到更新回合的旧 current 行被收起时视为已读,不再恢复;仍属最新回合
    // 的 current 收起则可能是宿主重置 aria,保留闩锁交由 plan 重展开。
    function releaseLatchIfCollapsed(described, latestTurn) {
      if (registry.current === null) return
      const row = described.find((item) => item.uid === registry.current.uid)
      if (row === undefined || row.expanded || hasHiddenAncestor(row.el)) return
      // 进行中的回合不渲染过程组按钮时,latestTurn 仍是上一回合:当前行回合号更大
      // 即无切换证据,按宿主重置保留闩锁。无过程组(latestTurn null)同理。
      if (latestTurn === null || row.turn === latestTurn) return
      const latestNumber = toTurnNumber(latestTurn)
      const rowNumber = toTurnNumber(row.turn)
      if (latestNumber !== null && rowNumber !== null && rowNumber > latestNumber) return
      pluginExpandedEls.delete(row.el)
      row.plugged = false
    }

    // 工具开关切换前,把已由宿主提交收起的 current 行按用户意图落账;常规扫描不调用,
    // 避免把宿主重置 aria 误判成用户已读。
    function releaseToolLatchIfCollapsed(described) {
      if (toolsRegistry.current === null) return
      const row = described.find((item) => item.uid === toolsRegistry.current.uid)
      if (row !== undefined && !row.expanded && !hasHiddenAncestor(row.el)) {
        pluginExpandedEls.delete(row.el)
        row.plugged = false
      }
    }

    function ownedLatestRow(state, rows, latestTurn) {
      const row = rows.find(row => row.uid === state.current?.uid)
      if (!row?.plugged || row.turn !== latestTurn) return null
      if (manualTurns.has(String(row.turn))) return null
      if (rows.filter(row => row.headable || row.expandable).at(-1) !== row) return null
      return row
    }

    // 宿主隐藏或重置已完成过程的折叠后,只恢复仍由插件负责的最新回合末行;
    // 用户手动收起(行头或过程组)已在捕获阶段登记 manual,不恢复
    function restoreHiddenCurrent(container, state, rows, latestTurn) {
      const row = ownedLatestRow(state, rows, latestTurn)
      if (!row || row.expanded) return
      // 祖先隐藏时同任务完成宿主揭示与行头展开,让宿主随后量到展开后的真实高度
      if (hasHiddenAncestor(row.el)) {
        const reveal = revealAncestors(row.el)
        const head = row.head
        const headClicked = head !== null && head.getAttribute(ATTR_EXPANDED) !== 'true'
        if (headClicked) clickHead(head)
        if (reveal.clicked || headClicked) scheduleScan()
        return reveal.clicked || headClicked
      }
      const clicked = applyAction([row], { index: 0, kind: 'expand' })
      if (clicked !== null) scheduleScan()
      return clicked !== null
    }

    // 最新回合里仍由插件负责且被宿主隐藏的末行
    function hiddenOwnedRows(container) {
      const latestTurn = latestTurnId(container)
      if (latestTurn === null) return []
      const described = collectRows(container)
      const candidates = [ownedLatestRow(registry, described, latestTurn)]
      if (expandAll) candidates.push(ownedLatestRow(toolsRegistry, collectToolRows(container), latestTurn))
      return candidates.filter((row) => row !== null && hasHiddenAncestor(row.el))
    }

    // 同一任务内展开宿主隐藏的步骤组与插件末行,避免宿主先量到折叠高度
    function revealHiddenRowsNow(container, rows = hiddenOwnedRows(container)) {
      if (rows.length === 0) return false
      const toggles = []
      for (const row of rows) {
        for (let ancestor = row.el; ancestor !== null; ancestor = ancestor.parentElement) {
          if (!ancestor.hasAttribute('hidden')) continue
          const toggle = revealToggle(ancestor)
          // 过程按钮由 ensureLatestTurnOpen 处理,这里只点步骤组入口
          if (toggle === null || toggle.hasAttribute?.(ATTR_PROCESS)) continue
          if (!toggles.includes(toggle)) toggles.push(toggle)
        }
      }
      for (const toggle of toggles) clickHead(toggle)
      for (const row of rows) {
        const head = row.head
        if (head !== null && head.getAttribute(ATTR_EXPANDED) !== 'true') clickHead(head)
      }
      return true
    }

    // 宿主完成态折叠会在同一帧量取收缩高度并写入底部预留空间;插件若等到下次定时扫描,
    // 预留空间已经形成。观察器发现 hidden 新增时抢占下一帧动画,把外层过程组、步骤组和
    // 插件末行在同一任务内一起展开,让宿主随后量到的是展开后的高度。
    function revealLatestNow() {
      if (applyingAction) return
      const container = observedContainer
      if (!isScanTarget(container)) return
      const rows = hiddenOwnedRows(container)
      if (rows.length === 0) return
      if (pendingProcessClick === null) ensureLatestTurnOpen(container)
      revealHiddenRowsNow(container, rows)
      scheduleScan()
    }

    // 行是否被宿主隐藏(过程组收起时整段内容置 hidden="until-found")
    function hasHiddenAncestor(el) {
      for (let node = el; node !== null; node = node.parentElement) {
        if (node.hasAttribute?.('hidden')) return true
      }
      return false
    }

    // 回合号数字形态(宿主 data-chat-turn 为递增序号);非数字返回 null 走保守路径
    const toTurnNumber = (value) => /^\d+$/.test(value ?? '') ? Number(value) : null

    // 行决策是否整体不可见:最新已关闭回合的过程组收起,且没有可见的同期/更新行。
    // 进行中的回合也可能渲染收起的按钮(或点击未生效),此时该回合的行仍可见,
    // 必须继续决策;只有整段内容被隐藏(或仅剩更旧回合的可见行)才跳过。
    function rowDecisionsBlocked(container, described) {
      const buttons = container.querySelectorAll(SELECTOR_PROCESS)
      const last = buttons[buttons.length - 1]
      if (last === undefined || last.getAttribute(ATTR_EXPANDED) !== 'false') return false
      const visible = described.filter((row) => (row.headable || row.expandable) && !hasHiddenAncestor(row.el))
      if (visible.length === 0) return true
      const lastTurn = toTurnNumber(last.getAttribute(ATTR_PROCESS))
      if (lastTurn === null) return false
      return !visible.some((row) => {
        const turn = toTurnNumber(row.turn)
        return turn === null || turn >= lastTurn
      })
    }

    // 过程组头部按点击后的最终折叠态登记用户意图:收起=该回合不再自动展开,
    // 展开=撤回收起意图(用户重新想看该回合内容)。内部行闩锁不动——过程组折叠
    // 会隐藏行,但不改变行归属;清闩锁会让插件把宿主折叠误判成用户收起行。
    function trackTurnIntent(head) {
      const turn = head.getAttribute(ATTR_PROCESS)
      if (turn === null) return
      const owner = slot
      const attachedAt = attachment
      const wasOpen = head.getAttribute(ATTR_EXPANDED) === 'true'
      const wasManual = manualTurns.has(turn)
      // 点击即按预期方向落地,不依赖 50ms 后宿主是否提交;settle 只做校正
      if (wasOpen) manualTurns.add(turn)
      else manualTurns.delete(turn)
      setTimeout(() => {
        // 代际与容器校验:切换会话(attach 重置 manualTurns)后旧回合号不得写入新会话
        if (!isActive(owner) || attachedAt !== attachment || !isCurrentContainer(observedContainer)) return
        const open = head.isConnected ? head.getAttribute(ATTR_EXPANDED) === 'true' : wasOpen
        if (open === wasOpen) {
          // 点击未生效或按钮被替换:回滚到点击前意图
          if (wasManual) manualTurns.add(turn)
          else manualTurns.delete(turn)
          return
        }
        if (open) {
          manualTurns.delete(turn)
          scheduleScan()
        } else {
          manualTurns.add(turn)
        }
      }, TURN_INTENT_SETTLE_MS)
    }

    function observeDisclosureIntents(container, active) {
      if (container === null) return
      const method = active ? 'addEventListener' : 'removeEventListener'
      container[method]('click', onDisclosureIntent, true)
      container[method]('keydown', onDisclosureIntent, true)
    }

    function onDisclosureIntent(event) {
      if (applyingAction || !isCurrentContainer(observedContainer)) return
      const byKeyboard = event.type === 'keydown'
      if (byKeyboard && event.key !== 'Enter' && event.key !== ' ') return
      // 最近折叠头优先:行头命中即只按行处理,不再向上找过程组头(过程组内容若包在
      // 按钮内,点击行头不得被记成收起过程组)。行头只在收到收起动作时让渡所有权。
      // 官方行自身可点时以行为头;前导按钮/自定义 toolview 以实际 aria-expanded 控件为头。
      const disclosure = event.target.closest?.(SELECTOR_HEAD) ?? null
      const rowHead = disclosure !== null && disclosure.getAttribute(ATTR_EXPANDED) !== null
        ? disclosure
        : event.target.closest?.(SELECTOR_TOGGLE) ?? null
      if (rowHead) {
        if (byKeyboard && rowHead.getAttribute('role') !== 'button') return
        const rows = [...collectRows(observedContainer), ...collectToolRows(observedContainer)]
        const row = rows.find((item) => (item.head ?? item.el.querySelector(SELECTOR_HEAD)) === rowHead)
        if (row !== undefined) {
          const clicks = clicksFor(row)
          const pending = clicks.get(row.el)
          if (clicks === toolClicks && row.toolKey !== null) {
            if (row.expanded) capMap(foldedToolKeys.set(row.toolKey, true))
            else {
              foldedToolKeys.delete(row.toolKey)
              toolsRegistry.read.delete(row.uid)
            }
          }
          if (rowHead.getAttribute(ATTR_EXPANDED) === 'false') userExpandedEls.add(row.el)
          else userExpandedEls.delete(row.el)
          lateToolOpens.delete(row.el)
          cancelClick(clicks, row.el)
          failedClicks.delete(rowHead)
          if (pending?.desired === 'true' || rowHead.getAttribute(ATTR_EXPANDED) === 'true') pluginExpandedEls.delete(row.el)
          scheduleScan()
          return
        }
      }
      if (byKeyboard) return
      const processHead = event.target.closest?.(SELECTOR_PROCESS)
      if (processHead) {
        if (pendingProcessClick?.el === processHead) {
          clearTimeout(pendingProcessClick.timer)
          pendingProcessClick = null
        }
        trackTurnIntent(processHead)
        return
      }
      // 步骤组头是用户对组内行的收起:让渡该组行所有权(与回合过程组折叠区分)
      const groupHead = event.target.closest?.('[data-step-process] [aria-expanded="true"]')
      if (groupHead) {
        const group = groupHead.closest('[data-step-process]')
        for (const item of [...collectRows(observedContainer), ...collectToolRows(observedContainer)]) {
          if (item.el.closest('[data-step-process]') !== group) continue
          cancelClick(clicksFor(item), item.el)
          pluginExpandedEls.delete(item.el)
        }
      }
    }

    // 执行动作并返回被点击的行元素(未触发点击返回 null)。
    // 只点击折叠头,不写滚动位置:高度变化交给宿主滚动跟随按自己的 follow 状态处理,
    // 插件写 scrollTop 会打断宿主原生跟随动画,使其判定 off-target 后放弃跟随。
    const clickState = (el, head) => head.closest('[data-state]')?.getAttribute(ATTR_STATE) ?? el.getAttribute(ATTR_STATE)

    // 嵌套子调用只在父行展开时挂载:收起祖先会让刚展开的目标消失并在下一拍来回切换。
    // 目标新行位于旧行内部时保留祖先展开,其余旧行照常交接收起。
    function applyToolActions(rows, actions) {
      const clicked = []
      let target = -1
      for (let index = rows.length - 1; index >= 0; index -= 1) {
        if (rows[index].expandable) { target = index; break }
      }
      const targetRow = target >= 0 ? rows[target] : undefined
      const queue = [...actions]
      const collapsed = new Set(queue.filter((action) => action.kind === 'collapse').map((action) => action.index))
      for (let step = 0; step < queue.length; step += 1) {
        const action = queue[step]
        if (action.kind === 'collapse' && targetRow !== undefined && action.index !== target
          && rows[action.index]?.el.contains?.(targetRow.el) === true) continue
        const row = applyAction(rows, action)
        if (row !== null) clicked.push(row)
        if (action.kind !== 'collapse' || row === null) continue
        for (let index = 0; index < rows.length; index += 1) {
          const candidate = rows[index]
          if (collapsed.has(index) || index === target || !candidate.expandable
            || !candidate.expanded || !candidate.plugged) continue
          if (candidate.el.contains?.(row) !== true) continue
          if (targetRow !== undefined && candidate.el.contains?.(targetRow.el) === true) continue
          collapsed.add(index)
          queue.push({ index, kind: 'collapse' })
        }
      }
      return clicked
    }

    function applyAction(described, action) {
      const row = described[action.index]
      if (!row || (row.headable === false && row.expandable === false)) return null
      const head = row.head ?? row.el.querySelector(SELECTOR_HEAD)
      const clicks = clicksFor(row)
      const desired = String(action.kind === 'expand')
      if (head === null) return null
      const failed = failedClicks.get(head)
      const state = clickState(row.el, head)
      if (failed?.desired === desired && failed.state === state && head.getAttribute(ATTR_EXPANDED) !== desired) return null
      failedClicks.delete(head)
      const pending = clicks.get(row.el)
      if (pending?.head === head && pending.desired === desired) return null
      cancelClick(clicks, row.el)
      if (head.getAttribute(ATTR_EXPANDED) !== desired) {
        if (action.kind === 'expand') {
          if (!revealAncestors(row.el).visible) return null
          pluginExpandedEls.add(row.el)
        } else pluginExpandedEls.delete(row.el)
        clickHead(head)
        if (head.getAttribute(ATTR_EXPANDED) !== desired) retryClick(clicks, row.el, head, desired)
        return row.el
      }
      return null
    }

    function clickHead(head) {
      applyingAction = true
      try { head.click() } finally { applyingAction = false }
    }

    function cancelClick(clicks, el) {
      const pending = clicks.get(el)
      if (pending === undefined) return
      clearTimeout(pending.timer)
      clicks.delete(el)
    }

    function clearClicks(clicks) {
      for (const el of clicks.keys()) cancelClick(clicks, el)
    }

    function retryClick(clicks, el, head, desired) {
      const pending = { head, desired, tries: 0, timer: null }
      clicks.set(el, pending)
      const settle = () => {
        if (clicks.get(el) !== pending) return
        const attached = isCurrentContainer(observedContainer) && observedContainer.contains(el)
          && el.isConnected && head.isConnected !== false
        const current = head.getAttribute(ATTR_EXPANDED)
        const turn = el.closest('[' + ATTR_TURN + ']')?.getAttribute(ATTR_TURN) ?? el.getAttribute(ATTR_TURN)
        const blocked = desired === 'true' && (manualTurns.has(turn) || hasHiddenAncestor(el))
        const exhausted = pending.tries >= CLICK_RETRY_LIMIT
        if (!attached || current === desired || blocked || exhausted) {
          if (attached && !blocked && current !== desired) failedClicks.set(head, { desired, state: clickState(el, head) })
          cancelClick(clicks, el)
          scheduleScan()
          return
        }
        pending.tries++
        clickHead(head)
        pending.timer = setTimeout(settle, CLICK_RETRY_DELAY_MS)
      }
      pending.timer = setTimeout(settle, CLICK_RETRY_DELAY_MS)
    }

    // 过程组按钮与行头同款点击重试:元素失联/用户介入/达上限即结束,成功才记 openedTurns
    function settleProcessClick() {
      const pending = pendingProcessClick
      if (pending === null) return
      const latest = isScanTarget(observedContainer)
        ? Array.from(observedContainer.querySelectorAll(SELECTOR_PROCESS)).at(-1) : null
      if (latest !== pending.el || !pending.el.isConnected || manualTurns.has(pending.turn)) {
        pendingProcessClick = null
        scheduleScan()
        return
      }
      if (pending.el.getAttribute(ATTR_EXPANDED) === 'true') {
        openedTurns.add(pending.turn)
        pendingProcessClick = null
        scheduleScan()
        return
      }
      if (pending.tries >= CLICK_RETRY_LIMIT) {
        pendingProcessClick = null
        return
      }
      pending.tries += 1
      applyingAction = true
      try { pending.el.click() } finally { applyingAction = false }
      if (pending.el.getAttribute(ATTR_EXPANDED) === 'true') {
        openedTurns.add(pending.turn)
        pendingProcessClick = null
        scheduleScan()
        return
      }
      pending.timer = setTimeout(settleProcessClick, CLICK_RETRY_DELAY_MS)
    }

    const isCurrentContainer = container => container !== null && container === observedContainer && sessionOf(container) === observedSession
    // 扫描入口守卫:容器缺失时无任何可决策的行集,缺一即扫
    const isScanTarget = container => container !== null && isCurrentContainer(container)

    function scan() {
      const container = mainScroll()
      // 容器身份守卫:容器替换至哨兵回调之间,旧观察器投递的扫描不对新容器用旧 registry 决策
      if (!isScanTarget(container)) return 0
      // 最新回合过程组折叠时行整批不可见(宿主把过程组内容置 hidden):先展开过程组,
      // 本拍不作行决策,重挂后下一拍按新行集扫描
      if (ensureLatestTurnOpen(container)) {
        revealHiddenRowsNow(container)
        scheduleScan()
        return 0
      }
      // 最新已关闭回合过程组收起且没有更新的可见行:宿主隐藏整段内容,行集不可见。
      // 此时的收起不表达用户对行的意图,做行决策会把插件展开的末行误判成用户已读
      // 并永久压制(实测:过程组收起后行 aria 归 false,再展开过程组也不恢复)。
      const described = collectRows(container)
      const latestTurn = latestTurnId(container)
      // 用户手动收起过程组的回合:该回合行不参与决策(与工具机同规则)。
      // 最新行属于 manual 时整机跳过:过滤后 target 会回退到更旧行并把它展开。
      const latestThink = described.at(-1)
      const thinkRows = latestThink !== undefined && manualTurns.has(String(latestThink.turn ?? ''))
        ? []
        : described.filter((row) => !manualTurns.has(String(row.turn ?? '')))
      // 常规扫描同样沿用首扫守卫:新出现的外来展开行(非首扫中性行、非本机 current)
      // 存在时不展开末行,避免实时扫描绕过 800ms 首扫保护制造第二条展开
      const thinkForeign = thinkRows.filter((row) => !neutralExpandedEls.has(row.el) && !userExpandedEls.has(row.el)
        && !(registry.current !== null && registry.current.uid === row.uid)
        && !(row.uid !== undefined && registry.expanded.has(row.uid))
        && findSeenKey(registry.manual, row.uid, row.bodyText) === null)
      const thinkBlocked = hasForeignExpandedRow(thinkForeign, (row) => row.headable)

      if (thinkClicks.size === 0 && !rowDecisionsBlocked(container, thinkRows)
        && !restoreHiddenCurrent(container, registry, described, latestTurn)) {
        releaseLatchIfCollapsed(described, latestTurn)
        if (thinkRows.length > 0 && !thinkBlocked) {
          for (const action of plan(registry, toLogicRows(thinkRows)).actions) applyAction(thinkRows, action)
        }
      }
      // 行决策已覆盖当前行集:消费首扫兜底,避免同一拍对同一行二次点击(切换抵消)
      if (described.some((row) => row.headable)) finalState.pending = false
      // 工具机与思考机并行(独立 registry/独立目标行),仅开启工具跟随时运行
      if (expandAll) {
        const tools = collectToolRows(container)
        // 用户手动收起过程组的回合:工具行不参与决策;最新工具行属于 manual 时整机跳过,
        // 避免 target 回退到更旧的非手动工具行
        const latestTool = tools.at(-1)
        const usableTools = latestTool !== undefined && manualTurns.has(String(latestTool.turn ?? ''))
          ? []
          : tools.filter((row) => !manualTurns.has(String(row.turn ?? '')))
        const toolForeign = usableTools.filter((row) => !row.manuallyCollapsed && !row.plugged && !neutralExpandedEls.has(row.el) && !userExpandedEls.has(row.el)
          && !(toolsRegistry.current !== null && toolsRegistry.current.uid === row.uid)
          && !(row.uid !== undefined && toolsRegistry.expanded.has(row.uid))
          && findSeenKey(toolsRegistry.manual, row.uid, row.bodyText) === null)
        const toolsBlocked = hasForeignExpandedRow(toolForeign, (row) => row.expandable)
        if (toolClicks.size === 0 && !rowDecisionsBlocked(container, usableTools)
          && !restoreHiddenCurrent(container, toolsRegistry, tools, latestTurn)) {
          if (usableTools.length > 0 && !toolsBlocked) {
          applyToolActions(usableTools, planTools(toolsRegistry, toToolLogicRows(usableTools)).actions)
          }
        }
        if (usableTools.some((row) => row.expandable)) toolsFinalState.pending = false
      } else {
        for (const el of lateToolOpens) {
          if (!container.contains(el)) lateToolOpens.delete(el)
          else {
            const row = describeToolRow(el)
            if (!row.expanded) continue
            lateToolOpens.delete(el)
            applyAction([row], { index: 0, kind: 'collapse' })
          }
        }
      }
      return described.length
    }

    // 用户手动收起不经 applyAction(闩锁解除只发生在插件 collapse 分支):
    // 捕获阶段点击已删除 pluginExpandedEls;这里不再按 aria 折叠臆测用户意图,
    // 否则宿主重置 aria 会被当成已读,插件展开的末行永久不再恢复。

    // 展开动作落定后登记当前行,使 plan()/planTools() 识别为插件展开而非手动意图;
    // 行已收起(用户抢先)则放弃登记。machine='think'|'tools' 决定登记目标机
    function registerFinal() {
      if (!finalState.awaitRegister && !toolsFinalState.awaitRegister) return
      if (finalState.awaitRegister) registerFinalInto(finalState, 'think')
      if (toolsFinalState.awaitRegister) registerFinalInto(toolsFinalState, 'tools')
    }

    function registerFinalInto(state, machine) {
      const el = state.el
      const clicks = machine === 'think' ? thinkClicks : toolClicks
      if (clicks.has(el)) return
      state.awaitRegister = false
      state.el = null
      if (el === null || !el.isConnected || !pluginExpandedEls.has(el)) return
      const described = machine === 'think' ? describeRow(el) : describeToolRow(el)
      if (!described.expanded) {
        pluginExpandedEls.delete(el)
        return
      }
      if (described.bodyText === '') {
        state.el = el
        state.awaitRegister = true
        return
      }
      if (machine === 'think') registerCurrent(registry, described.uid, described.bodyText)
      else registerCurrent(toolsRegistry, described.uid, described.bodyText)
    }

    // 容器就绪/重建后执行一次:展开最后一条;
    // 行集为空或全部识别失败(渲染/水合瞬态)则保持挂起,等待后续变更重试
    function tryPlanFinal() {
      const container = mainScroll()
      if (!isScanTarget(container)) return
      // 过程组折叠时最新回合的行不可见:先展开过程组,行可见后的下一拍再决策
      if (ensureLatestTurnOpen(container)) return
      const described = collectRows(container)
      const latestThink = described.at(-1)
      const thinkManual = latestThink !== undefined && manualTurns.has(String(latestThink.turn ?? ''))
      if (finalState.pending && thinkClicks.size === 0 && !rowDecisionsBlocked(container, described)
        && !thinkManual && described.some((row) => row.headable)) {
        finalState.pending = false
        for (const action of planFinal(toLogicRows(described)).actions) {
          const clicked = applyAction(described, action)
          if (clicked !== null) {
            finalState.el = clicked
            finalState.awaitRegister = true
          }
        }
      }
      // 工具机 final:仅开启工具跟随时参与,目标为最后一个可展开工具行
      if (expandAll && toolsFinalState.pending) {
        const tools = collectToolRows(container)
        const latestTool = tools.at(-1)
        const usableTools = latestTool !== undefined && manualTurns.has(String(latestTool.turn ?? ''))
          ? []
          : tools.filter((row) => !manualTurns.has(String(row.turn ?? '')))
        if (toolClicks.size === 0 && !rowDecisionsBlocked(container, usableTools)
          && usableTools.some((row) => row.expandable)) {
          toolsFinalState.pending = false
          const clicked = applyToolActions(usableTools, planTools(toolsRegistry, toToolLogicRows(usableTools)).actions)
          if (clicked.length > 0) {
            toolsFinalState.el = clicked.at(-1)
            toolsFinalState.awaitRegister = true
          }
        }
      }
    }

    // 计时单点挂 slot(代际槽):旧代残余回调(disconnect 不取消已入队微任务)
    // 经槽身份校验作废,防上一代决策机与新代同扫并发点击
    function scheduleScan(owner = slot) {
      if (!isActive(owner)) return
      if (owner.debounceTimer !== null) return
      owner.debounceTimer = setTimeout(() => {
        owner.debounceTimer = null
        if (!isActive(owner)) return
        registerFinal()
        // pending 只由 attach/首扫置位:跳过行决策的扫描(过程组展开、待提交点击)
        // 不得重新武装 planFinal,否则会把用户已收起的行重新展开
        if (scan() > 0 && (finalState.pending || (expandAll && toolsFinalState.pending))) tryPlanFinal()
      }, SCAN_INTERVAL_MS)
    }

    // hidden 新增表示宿主正在折叠内容;等到下一帧动画时宿主还没量布局,
    // 这时补开过程组不会触发折叠保护预留底部空间
    function scheduleEarlyReveal(owner, attachedAt) {
      if (!isActive(owner) || owner.revealFrame !== null) return
      owner.revealFrame = requestAnimationFrame(() => {
        owner.revealFrame = null
        if (!isActive(owner) || attachment !== attachedAt || !isCurrentContainer(observedContainer)) return
        revealLatestNow()
      })
    }

    // 容器身份变化(会话切换节点替换)由 body 哨兵捕获:容器自身被移除不在
    // 容器观察器的子树范围内,哨兵是唯一能发现替换的入口。
    // 容器缺失时只撤销挂载,不进入 attach:null 容器会武装首扫计时,
    // 而缺失期间没有可决策的行集,回来后由本入口重新挂载
    function ensureAttached(owner = slot) {
      if (!isActive(owner)) return
      const container = mainScroll()
      if (container === null) {
        if (observedContainer !== null) attach(null)
        return
      }
      if (needsReattach(observedContainer, container) || !isCurrentContainer(container)) attach(container)
    }

    // 从 body 等待观察切换为容器子树观察,并记录已观察节点。
    // 会话切换不继承标记,双机 registry 重建;首扫抑制手动识别:
    // 既存展开行视为中性(可能是上一代插件的展开),由 planFinal/流式流程接管
    function attach(container) {
      observeDisclosureIntents(observedContainer, false)
      if (containerObserver !== null) containerObserver.disconnect()
      observeDisclosureIntents(container, true)
      const owner = slot
      attachment++
      clearTimeout(owner.debounceTimer)
      clearTimeout(owner.initialTimer)
      if (owner.revealFrame !== null) { cancelAnimationFrame(owner.revealFrame); owner.revealFrame = null }
      owner.debounceTimer = owner.initialTimer = null
      const attachedAt = attachment
      containerObserver = container === null ? null : new MutationObserver((records) => {
        if (attachment !== attachedAt) return
        if (records?.some((record) => record.type === 'attributes' && record.attributeName === 'hidden'
          && record.oldValue === null && record.target?.hasAttribute?.('hidden') === true) === true) {
          scheduleEarlyReveal(owner, attachedAt)
        }
        scheduleScan(owner)
      })
      containerObserver?.observe(container, OBSERVER_OPTIONS)
      owner.containerObserver = containerObserver
      observedContainer = container
      observedSession = sessionOf(container)
      registry = createRegistry()
      toolsRegistry = createToolsRegistry()
      pluginExpandedEls = new WeakSet()
      neutralExpandedEls = new WeakSet()
      userExpandedEls = new WeakSet()
      manualTurns = new Set()
      openedTurns = new Set()
      clearClicks(thinkClicks)
      clearClicks(toolClicks)
      lateToolOpens.clear()
      failedClicks = new WeakMap()
      if (pendingProcessClick !== null) { clearTimeout(pendingProcessClick.timer); pendingProcessClick = null }
      finalState.el = null
      finalState.awaitRegister = false
      finalState.pending = true
      toolsFinalState.el = null
      toolsFinalState.awaitRegister = false
      toolsFinalState.pending = true
      // 首扫移入宏任务:哨兵回调的同步栈落在 React 提交窗口内,此栈中的点击
      // 会被随后的官方重渲染冲掉(aria 翻转即被回写);宏任务点击不受影响
      scheduleInitialScan(container)
    }

    function scanSuppressManual() {
      const container = observedContainer
      if (container === null) return 0
      const described = collectRows(container)
      for (const row of described) {
        if (row.expanded) neutralExpandedEls.add(row.el)
      }
      // 首扫窗口内用户已收起最新回合过程组:该回合行不参与首扫决策
      const latestThink = described.at(-1)
      const thinkManual = latestThink !== undefined && manualTurns.has(String(latestThink.turn ?? ''))
      const thinkBlocked = hasForeignExpandedRow(described, (row) => row.headable)
      const actions = thinkManual || thinkBlocked || thinkClicks.size > 0 || rowDecisionsBlocked(container, described)
        ? [] : plan(registry, toLogicRows(described), { suppressManual: true }).actions
      for (const action of actions) applyAction(described, action)
      if (described.some((row) => row.headable)) finalState.pending = false
      // 工具机首扫同抑制(仅开启工具跟随时)
      if (expandAll) {
        const tools = collectToolRows(container)
        for (const row of tools) {
          if (row.expanded) neutralExpandedEls.add(row.el)
        }
        const latestTool = tools.at(-1)
        const usableTools = latestTool !== undefined && manualTurns.has(String(latestTool.turn ?? ''))
          ? []
          : tools.filter((row) => !manualTurns.has(String(row.turn ?? '')))
        const toolsBlocked = hasForeignExpandedRow(usableTools, (row) => row.expandable && !row.manuallyCollapsed)
        const toolActions = toolsBlocked || toolClicks.size > 0 || rowDecisionsBlocked(container, usableTools)
          ? [] : planTools(toolsRegistry, toToolLogicRows(usableTools), { suppressManual: true }).actions
        applyToolActions(usableTools, toolActions)
        if (usableTools.some((row) => row.expandable)) toolsFinalState.pending = false
      }
      return described.length
    }

    // 工具开关不重置思考机;关闭只撤回插件展开的工具,保留两机手动/已读意图。
    function setMode(value) {
      if (!isActive(slot) || expandAll === value) return
      expandAll = value
      stored = writeExpandAll(value)
      const container = observedContainer
      if (container === null || !container.isConnected) return
      for (const [el, pending] of toolClicks) {
        if (pending.desired !== 'true') continue
        if (!value) lateToolOpens.add(el)
        cancelClick(toolClicks, el)
      }
      const tools = collectToolRows(container)
      releaseToolLatchIfCollapsed(tools)
      if (value) {
        lateToolOpens.clear()
        for (const row of tools) {
          if (row.expanded && !row.plugged && row.bodyText !== '') putSeen(toolsRegistry.manual, row.uid, row.bodyText)
        }
      } else {
        const current = toolsRegistry.current
        const row = current === null ? null : tools.find(row => row.uid === current.uid)
        if (row && !row.expanded) putSeen(toolsRegistry.read, row.uid, current.seen)
        for (const row of tools) {
          if (!row.plugged) continue
          applyAction([row], { index: 0, kind: 'collapse' })
          pluginExpandedEls.delete(row.el)
          toolsRegistry.expanded.delete(row.uid)
        }
        if (current !== null) toolsRegistry.marks.delete(current.uid ?? current.seen)
        toolsRegistry.current = null
        toolsFinalState.pending = false
        toolsFinalState.awaitRegister = false
        toolsFinalState.el = null
      }
      scheduleScan()
    }

    // body 哨兵常驻,监视容器出现与身份变化;发现容器即挂载子树观察。
    // 代际槽:HMR 同页重评估时先拆上一代观察器与挂起计时,防多套决策机并行同扫
    const SLOT_KEY = Symbol.for('@mzzsfy/dsh-think-expand')
    let slot = null
    const isActive = owner => owner?.active === true && window[SLOT_KEY] === owner
    function scheduleInitialScan(container) {
      const owner = slot
      if (!isActive(owner)) return
      if (owner.initialTimer !== null) clearTimeout(owner.initialTimer)
      owner.initialTimer = setTimeout(() => {
        owner.initialTimer = null
        if (!isActive(owner) || !isScanTarget(container)) return
        // 过程组折叠时首扫行集残缺:先展开过程组,行渲染后的扫描再决策
        if (ensureLatestTurnOpen(container)) { scheduleScan(owner); return }
        scanSuppressManual()
        if (finalState.pending || (expandAll && toolsFinalState.pending)) tryPlanFinal()
      }, INITIAL_SCAN_DELAY_MS)
    }
    function stop(owner) {
      if (!owner?.active) return
      owner.active = false
      owner.bodySentinel?.disconnect()
      owner.containerObserver?.disconnect()
      clearTimeout(owner.debounceTimer)
      clearTimeout(owner.initialTimer)
      if (owner.revealFrame !== null) { cancelAnimationFrame(owner.revealFrame); owner.revealFrame = null }
      clearClicks(thinkClicks)
      clearClicks(toolClicks)
      lateToolOpens.clear()
      failedClicks = new WeakMap()
      userExpandedEls = new WeakSet()
      if (pendingProcessClick !== null) { clearTimeout(pendingProcessClick.timer); pendingProcessClick = null }
      if (window[SLOT_KEY] === owner) delete window[SLOT_KEY]
      if (slot !== owner) return
      bodySentinel = null
      containerObserver = null
      observeDisclosureIntents(observedContainer, false)
      observedContainer = null
      foldedToolKeys.clear()
      finalState.el = null
      toolsFinalState.el = null
    }
    function start() {
      if (isActive(slot)) { slot.users++; return slot }
      window[SLOT_KEY]?.stop?.()
      const owner = { active: true, users: 1, bodySentinel: null, containerObserver: null, debounceTimer: null, initialTimer: null, revealFrame: null }
      owner.stop = () => stop(owner)
      slot = owner
      window[SLOT_KEY] = owner
      bodySentinel = new MutationObserver(() => ensureAttached(owner))
      owner.bodySentinel = bodySentinel
      bodySentinel.observe(document.body, SENTINEL_OPTIONS)
      ensureAttached(owner)
      return owner
    }

    // ---- 设置卡片:「插件」设置页折叠卡 + 工具跟随开关 ----

    // 包局部视觉 token(plugin-ui-design L1):值只引用宿主语义别名,不写字面 fallback
    const CARD_CSS = [
      '.te-card {',
      '  --te-accent:var(--dsw-alias-brand-primary); --te-accent-deep:var(--dsw-alias-button-primary-hover);',
      '  --te-accent-wash:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);',
      '  --te-ok:var(--dsw-alias-state-success-primary); --te-warn:var(--dsw-alias-state-warn-primary);',
      '  --te-danger:var(--dsw-alias-state-error-primary);',
      '  --te-danger-wash:color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);',
      '  --te-bg:var(--dsw-alias-bg-layer-1); --te-bg-sub:var(--dsw-alias-bg-layer-2);',
      '  --te-bg-muted:var(--dsw-alias-bg-module-platform);',
      '  --te-card:var(--dsw-alias-bg-layer-1); --te-card-border:var(--dsw-alias-border-l2);',
      '  --te-border:var(--dsw-alias-border-l2); --te-border-strong:var(--dsw-alias-border-l3);',
      '  --te-text:var(--dsw-alias-label-primary); --te-text-sub:var(--dsw-alias-label-secondary);',
      '  --te-text-dim:var(--dsw-alias-label-tertiary);',
      '  --te-hover:var(--dsw-alias-interactive-bg-hover); --te-hover-danger:var(--dsw-alias-interactive-bg-hover-danger);',
      '  --te-skeleton:var(--dsw-alias-bg-skeleton); --te-switch-thumb:var(--dsw-alias-switch-thumb);',
      '  --te-radius-sm:var(--dsw-radius-sm); --te-radius-md:var(--dsw-radius-md); --te-radius-lg:var(--dsw-radius-lg);',
      '  width:100%; box-sizing:border-box; padding:14px 16px; border:.5px solid var(--te-card-border);',
      '  border-radius:var(--te-radius-md); background:var(--te-card); color:var(--te-text);',
      '  font-size:14px; line-height:22px; transition:border-color .16s; }',
      '.te-card:hover { border-color:var(--te-border-strong); }',
      '.te-card__header { appearance:none; display:flex; align-items:flex-start; gap:12px; width:100%;',
      '  padding:0; border:0; border-radius:var(--te-radius-sm); background:none; font:inherit; color:inherit;',
      '  text-align:left; cursor:pointer; }',
      '.te-card__header:focus-visible { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:2px; }',
      '.te-card__head-text { display:flex; flex-direction:column; flex:1 1 auto; gap:2px; min-width:0; }',
      '.te-card__name { color:var(--te-text); font-size:16px; font-weight:500; line-height:24px; }',
      '.te-card__description { color:var(--te-text-sub); font-size:13px; line-height:20px; }',
      '.te-card__chevron { color:var(--te-text-dim); flex:none; margin-top:4px; display:inline-flex; transition:transform .16s; }',
      '.te-card--open .te-card__chevron { transform:rotate(180deg); }',
      '.te-card__body { display:flex; flex-direction:column; gap:8px; margin-top:12px; padding-top:12px;',
      '  border-top:.5px solid var(--te-border); align-items:self-start; }',
      '.te-card__row { display:flex; align-items:center; justify-content:space-between; gap:12px;',
      '  width:100%; min-height:36px; }',
      '.te-card__row-label { color:var(--te-text-sub); font-size:13px; line-height:20px; }',
      '.te-card__hint { margin:0; color:var(--te-text-dim); font-size:12px; line-height:18px; }',
      // 开关行(plugin-client-conventions 规约形态):track 胶囊 + thumb 圆点,状态选择器锚定 checkbox
      '.te-switch { display:inline-flex; align-items:center; gap:8px; min-height:28px; cursor:pointer;',
      '  flex:none; color:var(--te-text); font-size:14px; line-height:22px; }',
      '.te-switch:hover .te-switch__track { border-color:var(--te-accent); }',
      '.te-switch input[type="checkbox"] { position:absolute; width:1px; height:1px; margin:-1px; opacity:0; }',
      '.te-switch__track { position:relative; flex:none; box-sizing:border-box; width:34px; height:19px;',
      '  border:1px solid var(--te-border); border-radius:999px;',
      '  background:var(--te-bg-muted); transition:background .15s ease, border-color .15s ease; }',
      '.te-switch__thumb { position:absolute; left:2px; top:2px; width:13px; height:13px; border-radius:50%;',
      '  background:var(--te-switch-thumb); transition:left .15s ease; }',
      '.te-switch input[type="checkbox"]:checked + .te-switch__track { background:var(--te-accent); border-color:var(--te-accent); }',
      '.te-switch input[type="checkbox"]:checked + .te-switch__track .te-switch__thumb { left:17px; }',
      '.te-switch input[type="checkbox"]:focus-visible + .te-switch__track { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:2px; }',
      '.te-card :is(button, input):disabled { opacity:.5; cursor:not-allowed; }',
      '@media (prefers-reduced-motion: reduce) { .te-switch__track, .te-switch__thumb, .te-card__chevron { transition:none; } }',
    ].join('\n')

    const CHEVRON_PATH = 'M3.5 5.25L7 8.75L10.5 5.25'

    function ExpandAllPanel() {
      const [open, setOpen] = useState(false)
      const [checked, setChecked] = useState(() => expandAll)
      const onToggle = useCallback((event) => {
        setChecked(event.target.checked)
        setMode(event.target.checked)
      }, [])
      return React.createElement('div', { className: 'te-card' + (open ? ' te-card--open' : '') },
        React.createElement('button', {
          type: 'button', className: 'te-card__header', 'aria-expanded': open,
          onClick: () => setOpen(!open),
        },
        React.createElement('span', { className: 'te-card__head-text' },
          React.createElement('span', { className: 'te-card__name' }, '思考自动展开'),
          React.createElement('span', { className: 'te-card__description' }, '自动展开最新思考，可同时跟随最新工具行。')),
        React.createElement('span', { className: 'te-card__chevron', 'aria-hidden': 'true' },
          React.createElement('svg', { width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none' },
            React.createElement('path', {
              d: CHEVRON_PATH, stroke: 'currentColor', strokeWidth: '1.2',
              strokeLinecap: 'round', strokeLinejoin: 'round',
            })))),
        open && React.createElement('div', { className: 'te-card__body' },
          React.createElement('div', { className: 'te-card__row' },
            React.createElement('span', { className: 'te-card__row-label' }, '跟随最新工具行'),
            React.createElement('label', { className: 'te-switch' },
              React.createElement('input', { type: 'checkbox', 'aria-label': '跟随最新工具行', checked, onChange: onToggle }),
              React.createElement('span', { className: 'te-switch__track' },
                React.createElement('span', { className: 'te-switch__thumb' })),
              React.createElement('span', { className: 'te-switch__label' }, '启用'))),
          React.createElement('p', { className: 'te-card__hint' }, '只跟随最后一条可展开的工具行，不收起你手动展开的行。关闭后仍自动展开思考。'),
          !stored && React.createElement('p', { className: 'te-card__hint', role: 'status' }, '浏览器未能保存设置，本次更改仅在当前页面生效。'),
        ))
    }

    return {
      // slots 仅服务设置卡片;缺失(声明生命周期门控)时卡片缺席,决策机不受影响
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => {
          const owner = start()
          return () => { if (--owner.users === 0) stop(owner) }
        }, 'think-expand controller')
        const slots = ctx.slots
        if (!slots || typeof slots.inject !== 'function') return
        // 样式挂文档级:设置页未打开时面板不存在,样式随面板注入会裸渲染
        ctx.effect(() => {
          const style = document.createElement('style')
          // 自带 data-plugin:缺失时宿主 claimStyles 会把它归属给后续材质化插件,其 HMR 重建即误删
          style.setAttribute('data-plugin', '@mzzsfy/dsh-think-expand')
          style.textContent = CARD_CSS
          document.head.appendChild(style)
          return () => style.remove()
        }, 'think-expand styles')
        // 设置卡片两代槽位并存注册(context-manager 同构):0.1.6- 为设置页
        // 插件条目槽,0.1.7+ 槽被宿主移除,卡片注册进插件管理页包详情配置槽;
        // 错误世代宿主永不声明该槽,inject 回调挂起不执行,零成本
        slots.inject('settings.plugin.item', () =>
          slots.register(
            { name: 'settings.plugin.item', id: 'think-expand', key: 'think-expand' },
            () => React.createElement(ExpandAllPanel),
          ))
        slots.inject('plugins.bundle.config', () =>
          slots.register(
            { name: 'plugins.bundle.config', key: '@mzzsfy/dsh-think-expand' },
            () => React.createElement(ExpandAllPanel),
          ))
      },
    }
  },
})
