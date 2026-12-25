// dsh-context-manager Client 半区:「插件」设置页可配置卡片(八启停开关)
// + 历史输入浮层(Alt+↑ 或输入框工具排按钮唤起,范围导航/搜索/收藏回填)
// + 插话撤回 + 对话 fork
// + 标题栏复制 sessionId(悬停显隐)
// + 克隆仓库打开工作区(官方浏览目录弹窗注入按钮,git clone 后自动打开新工作区)。
// + 提示词扩写(读取输入框草稿、流式展示、原文/结果双区编辑、生成后倒计时自动发送)。
// 历史输入挂官方 conversation.input.dock 插槽(渲染为零高度锚点),回填走宿主公共
// 契约 inputActions.setDraft;插话撤回为投影驱动的自绘撤回行(订阅 inbox face);
// fork 注入消息气泡操作排,分叉到该轮之前并把该轮用户输入回填子会话输入框(重试
// 语义),RPC 走宿主 sessions 服务面(fork+open),锚点经 remote.session.follow
// 开场帧建立轮号→{ 结束 seq, 首问文本 } 映射;回填前经官方 input 快照(useInput)
// 探测输入框占用,已被用户输入则不覆盖(权限高于回填);复制 sessionId 挂官方
// conversation.session.header.actions 插槽。浏览器半区经 webServer 路由
// ('/api/context/*')访问 Host。打包为单文件自包含格式,无法跨文件 require;
// 与 src/core.mjs 镜像的纯函数(filterHistoryInputs/forkFailureText/forkRetryText)
// 修改需两处同步。

window.__ModuleLoader__.load({
  id: '@mzzsfy/dsh-context-manager',
  factory(require) {
    const React = require('react')
    const { useState, useEffect, useRef, useLayoutEffect } = React
    const PKG_ID = '@mzzsfy/dsh-context-manager'
    const useExpandLayoutEffect = typeof window !== 'undefined' && typeof window.document !== 'undefined'
      && typeof useLayoutEffect === 'function' ? useLayoutEffect : useEffect

    // 导航图标声明:交给 dsh-settings-nav-icons 统一渲染;键 = 市场短名(发现页
    // 收录显示形态);该插件未就绪时入队,由其启动时排空
    const NAV_ICON = { 'dsh-context-manager': 'git' }
    if (window.__navicIcons !== undefined) window.__navicIcons.register(NAV_ICON)
    else if (Array.isArray(window.__navicIconQueue)) window.__navicIconQueue.push(NAV_ICON)
    else window.__navicIconQueue = [NAV_ICON]

    // 通知出口:公共依赖 @mzzsfy/dsh-common-tools,硬消费——装载行由本包
    // cordis.patch.yml 自带,模块表缺失即 factory 抛错,由装载层判定失败
    const toast = require('@mzzsfy/dsh-common-tools/client').toast.show

    // 全文档 MutationObserver 统一为单个共享观察器:四个注入面(历史按钮/撤回/fork/
    // 克隆)都在流式输出热路径上,逐观察器按变异条数重跑全量选择器查询会持续卡顿。
    // 回调按动画帧合并,同帧多来源只跑一次扫描;已注入节点由各自 isConnected 短路。
    const mutationScans = new Set()
    let documentObserver = null
    let mutationFrame = null
    function runMutationScans() {
      mutationFrame = null
      const scans = [...mutationScans]
      for (const scan of scans) {
        try {
          scan()
        } catch (error) {
          console.warn('[context-manager] 注入扫描失败', error)
        }
      }
    }
    function scheduleMutationScans() {
      if (mutationFrame !== null) return
      mutationFrame = typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(runMutationScans)
        : setTimeout(runMutationScans, 0)
    }
    function subscribeMutationScan(scan, targetDoc = document) {
      if (typeof MutationObserver === 'undefined' || typeof targetDoc === 'undefined'
        || typeof targetDoc.querySelectorAll !== 'function') return () => {}
      mutationScans.add(scan)
      if (documentObserver === null) {
        documentObserver = new MutationObserver(scheduleMutationScans)
        documentObserver.observe(targetDoc.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['disabled'],
        })
      }
      return () => {
        mutationScans.delete(scan)
        if (mutationScans.size === 0 && documentObserver !== null) {
          documentObserver.disconnect()
          documentObserver = null
        }
      }
    }

const CSS = [
  // 包局部视觉 token(plugin-ui-design 契约):值只引用宿主语义别名,不写字面 fallback。
  // 各 UI 岛(历史浮层/克隆弹窗/设置卡/标题栏按钮/扩写按钮/扩写悬浮窗)各自是根,同一规则挂 token 供内部继承
  '.cx-hist, .cx-clone-overlay, .cx-card, .cx-sid, .cx-expand, .cx-expand-btn {',
  '  --cx-accent:var(--dsw-alias-brand-primary); --cx-accent-deep:var(--dsw-alias-button-primary-hover);',
  '  --cx-accent-wash:color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, transparent);',
  '  --cx-ok:var(--dsw-alias-state-success-primary); --cx-warn:var(--dsw-alias-state-warn-primary);',
  '  --cx-danger:var(--dsw-alias-state-error-primary);',
  '  --cx-danger-wash:color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);',
  '  --cx-bg:var(--dsw-alias-bg-layer-1); --cx-bg-sub:var(--dsw-alias-bg-layer-2);',
  '  --cx-bg-muted:var(--dsw-alias-bg-module-platform);',
  '  --cx-card:var(--dsw-alias-bg-layer-1); --cx-card-border:var(--dsw-alias-border-l2);',
  '  --cx-border:var(--dsw-alias-border-l2); --cx-border-strong:var(--dsw-alias-border-l3);',
  '  --cx-text:var(--dsw-alias-label-primary); --cx-text-sub:var(--dsw-alias-label-secondary);',
  '  --cx-text-dim:var(--dsw-alias-label-tertiary);',
  '  --cx-hover:var(--dsw-alias-interactive-bg-hover); --cx-hover-danger:var(--dsw-alias-interactive-bg-hover-danger);',
  '  --cx-skeleton:var(--dsw-alias-bg-skeleton); --cx-mask:var(--dsw-alias-bg-mask-1);',
  '  --cx-switch-thumb:var(--dsw-alias-switch-thumb); --cx-focus:var(--dsw-alias-state-business-primary);',
  '  --cx-radius-sm:var(--dsw-radius-sm); --cx-radius-md:var(--dsw-radius-md); --cx-radius-lg:var(--dsw-radius-lg);',
  '}',
  // 开关行(plugin-client-conventions 规约形态):track 胶囊 + thumb 圆点,状态选择器锚定 checkbox。
  // 行文本在左、控件在右:row-reverse 只换视觉序,DOM 契约(input 紧跟 track)不变
  '.cx-switch { display:inline-flex; flex-direction:row-reverse; align-items:center; justify-content:space-between;',
  '  gap:12px; width:100%; box-sizing:border-box; min-height:36px; cursor:pointer;',
  '  color:var(--cx-text); font-size:14px; line-height:22px; }',
  '.cx-switch input[type="checkbox"] { position:absolute; width:1px; height:1px; margin:-1px; opacity:0; }',
  '.cx-switch__track { position:relative; flex:none; box-sizing:border-box; width:34px; height:19px; border-radius:999px;',
  '  background:var(--cx-bg-muted); border:1px solid var(--cx-border); transition:background .15s, border-color .15s; }',
  '.cx-switch__thumb { position:absolute; left:2px; top:2px; width:13px; height:13px; border-radius:50%;',
  '  background:var(--cx-switch-thumb); transition:left .15s; }',
  '.cx-switch:hover .cx-switch__track { background:color-mix(in srgb,var(--cx-bg-muted) 88%,var(--cx-text)); }',
  '.cx-switch input[type="checkbox"]:checked + .cx-switch__track { background:var(--cx-accent); border-color:var(--cx-accent); }',
  '.cx-switch input[type="checkbox"]:checked + .cx-switch__track .cx-switch__thumb { left:17px; }',
  '.cx-switch input[type="checkbox"]:focus-visible + .cx-switch__track { outline:2px solid var(--cx-focus); outline-offset:2px; }',
  '.cx-switch:has(input[type="checkbox"]:disabled) { opacity:.5; cursor:not-allowed; }',
  '@media (prefers-reduced-motion: reduce) { .cx-switch__track, .cx-switch__thumb { transition:none; } }',
  // 插件页折叠卡:L1 卡片(card 底 + 0.5px 描边 + radius-md),标题 16/500,说明 13px text-sub
  '.cx-card { box-sizing:border-box; width:100%; border:.5px solid var(--cx-card-border);',
  '  border-radius:var(--cx-radius-md); background:var(--cx-card); color:var(--cx-text);',
  '  font-size:14px; line-height:22px; transition:border-color .16s; }',
  '.cx-card:hover, .cx-card--open { border-color:var(--cx-border-strong); }',
  '.cx-card__header { appearance:none; display:flex; align-items:flex-start; gap:12px; width:100%;',
  '  padding:16px 20px; border:0; border-radius:var(--cx-radius-md); background:none; font:inherit;',
  '  color:inherit; text-align:left; cursor:pointer; }',
  '.cx-card__header:focus-visible { outline:2px solid var(--cx-focus); outline-offset:-2px; }',
  '.cx-card__head-text { display:flex; flex-direction:column; flex:1 1 auto; gap:2px; min-width:0; }',
  '.cx-card__name { color:var(--cx-text); font-size:16px; font-weight:500; line-height:24px; }',
  '.cx-card__description { color:var(--cx-text-sub); font-size:13px; line-height:20px; }',
  '.cx-card__chevron { flex:none; margin-top:4px; color:var(--cx-text-dim); display:inline-flex; transition:transform .16s; }',
  '.cx-card--open .cx-card__chevron { transform:rotate(180deg); }',
  '.cx-card__body { display:flex; flex-direction:column; padding:0 20px 12px; border-top:.5px solid var(--cx-border); }',
  '.cx-panel__hint { margin:12px 0; color:var(--cx-text-sub); font-size:13px; line-height:20px; }',
  '.cx-group { display:flex; flex-direction:column; }',
  '.cx-group + .cx-group { margin-top:8px; padding-top:16px; border-top:.5px solid var(--cx-border); }',
  '.cx-group__title { margin:0; color:var(--cx-text); font-size:14px; font-weight:600; line-height:20px; }',
  '.cx-group__rows { display:flex; flex-direction:column; margin-top:2px; }',
  '.cx-group__rows > .cx-switch { min-height:0; padding:8px 0; }',
  '.cx-group__rows > .cx-switch + .cx-switch { border-top:.5px solid var(--cx-border); }',
  '.cx-group__children { display:flex; flex-direction:column; margin:0 0 8px; padding-left:12px; border-left:2px solid var(--cx-border); }',
  '.cx-group__children > .cx-switch { min-height:0; padding:8px 0; }',
  // 历史输入:零高度锚点容器 + 浮层(Alt+↑ 唤起);浮层与输入框同宽对齐,不透明实底 + 宿主弹层投影
  '.cx-hist { position:relative; height:0; }',
  // z-index 须高于同插槽兄弟浮层(sm-hist 同为 50,DOM 序靠前时会被其盖住)
  '.cx-hist__pop { position:absolute; left:0; right:0; bottom:8px; z-index:' + (50 + 1) + ';',
  '  box-sizing:border-box; max-height:min(420px, 46vh); display:flex; flex-direction:column; overflow:hidden;',
  '  color:var(--cx-text); background:var(--cx-bg); border:.5px solid var(--cx-border);',
  '  border-radius:var(--cx-radius-md); box-shadow:var(--dsw-shadow-lv3); }',
  '.cx-hist__hint { display:flex; flex-wrap:wrap; align-items:center; gap:8px; flex:none; padding:8px 12px;',
  '  border-bottom:.5px solid var(--cx-border); color:var(--cx-text-sub); font-size:12px; line-height:18px; }',
  // 范围 pill 组:bg-muted 容器 + radius-sm,选中 accent-wash 底 + accent 文字
  '.cx-hist__scopebar { display:inline-flex; align-items:center; gap:2px; flex:none; padding:2px;',
  '  border-radius:var(--cx-radius-sm); background:var(--cx-bg-muted); }',
  '.cx-hist__pill { appearance:none; flex:none; border:0; border-radius:var(--cx-radius-sm); cursor:pointer;',
  '  min-height:24px; padding:0 10px; background:transparent; color:var(--cx-text-sub);',
  '  font:inherit; font-size:12px; line-height:18px; }',
  '.cx-hist__pill:hover { background:var(--cx-hover); color:var(--cx-text); }',
  '.cx-hist__pill--on, .cx-hist__pill--on:hover { background:var(--cx-accent-wash); color:var(--cx-accent); font-weight:500; }',
  '.cx-hist__pill:focus-visible { outline:2px solid var(--cx-focus); outline-offset:2px; }',
  '.cx-hist__search { flex:1; min-width:120px; box-sizing:border-box; min-height:28px; padding:0 10px;',
  '  border:1px solid var(--cx-border-strong); border-radius:var(--cx-radius-sm);',
  '  background:var(--cx-bg-sub); color:var(--cx-text); font:inherit; font-size:12px; line-height:18px; }',
  '.cx-hist__search:focus { outline:2px solid var(--cx-focus); outline-offset:-2px; }',
  '.cx-hist__count { flex:none; font-family:var(--ds-font-family-code); font-size:11px; line-height:18px;',
  '  color:var(--cx-text-dim); font-variant-numeric:tabular-nums; }',
  '.cx-hist__keys { color:var(--cx-text-dim); }',
  '.cx-hist__list { overflow-y:auto; padding:4px 8px; }',
  '.cx-hist__row { display:flex; align-items:center; gap:8px; width:100%; box-sizing:border-box;',
  '  min-height:36px; padding:4px 12px; border:0; border-radius:var(--cx-radius-sm);',
  '  background:transparent; color:inherit; font:inherit; font-size:12px; line-height:18px;',
  '  text-align:left; cursor:pointer; }',
  '.cx-hist__row:hover { background:var(--cx-hover); }',
  '.cx-hist__row--on, .cx-hist__row--on:hover { background:var(--cx-accent-wash); }',
  '.cx-hist__row--on .cx-hist__text { color:var(--cx-accent); font-weight:500; }',
  '.cx-hist__row:focus-visible { outline:2px solid var(--cx-focus); outline-offset:-2px; }',
  '.cx-hist__text { flex:1; min-width:0; color:inherit; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }',
  '.cx-hist__attach { flex:none; padding:0 5px; border-radius:var(--cx-radius-sm); background:var(--cx-bg-muted);',
  '  color:var(--cx-text-sub); font-size:11px; line-height:18px; }',
  '.cx-hist__time { flex:none; font-family:var(--ds-font-family-code); font-size:11px; line-height:18px;',
  '  color:var(--cx-text-dim); font-variant-numeric:tabular-nums; }',
  '.cx-hist__star { flex:none; border:0; border-radius:var(--cx-radius-sm); background:transparent; cursor:pointer;',
  '  min-height:24px; padding:0 4px; color:var(--cx-text-dim); font-size:14px; line-height:18px;',
  '  opacity:0; transition:opacity .12s, color .12s; }',
  '.cx-hist__row:hover .cx-hist__star, .cx-hist__star:focus-visible { opacity:1; }',
  '.cx-hist__star--on { opacity:1; color:var(--cx-warn); }',
  '.cx-hist__star:hover { color:var(--cx-warn); }',
  // 触摸设备无悬停:星标常显,否则收藏入口不可发现(已收藏项本已常显)
  '@media (hover: none) { .cx-hist__star { opacity:1; } }',
  '.cx-hist__editbtn { flex:none; border:0; border-radius:var(--cx-radius-sm); cursor:pointer;',
  '  min-height:24px; padding:0 10px; background:transparent; color:var(--cx-text-sub);',
  '  font:inherit; font-size:12px; font-weight:500; line-height:18px; }',
  '.cx-hist__editbtn:hover { background:var(--cx-hover); color:var(--cx-text); }',
  '.cx-hist__editbtn:focus-visible { outline:2px solid var(--cx-focus); outline-offset:2px; }',
  '.cx-hist__editwrap { display:flex; flex-direction:column; flex:1; min-height:0; }',
  '.cx-hist__editwrap .cx-hist__list { flex:1; min-height:0; }',
  '.cx-hist__editrow { display:flex; align-items:center; gap:8px; padding:4px 8px; }',
  '.cx-hist__editinput { flex:1; min-width:0; box-sizing:border-box; min-height:28px; padding:0 10px;',
  '  border:1px solid var(--cx-border-strong); border-radius:var(--cx-radius-sm);',
  '  background:var(--cx-bg-sub); color:var(--cx-text); font:inherit; font-size:12px; line-height:18px; }',
  '.cx-hist__editinput:focus { outline:2px solid var(--cx-focus); outline-offset:-2px; }',
  '.cx-hist__del { flex:none; border:0; border-radius:var(--cx-radius-sm); background:transparent; cursor:pointer;',
  '  min-height:24px; padding:0 8px; color:var(--cx-text-sub); font-size:16px; line-height:18px; }',
  '.cx-hist__del:hover { color:var(--cx-danger); background:var(--cx-hover-danger); }',
  // 常用范围编辑态拖动手柄:hover 显示、触摸常显;touch-action:none 防拖动与滚动
  // 手势打架(触摸设备无它则 pointermove 被滚动吃掉)
  '.cx-hist__grip { flex:none; display:inline-flex; align-items:center; justify-content:center;',
  '  appearance:none; border:0; padding:0; background:transparent;',
  '  width:16px; height:24px; color:var(--cx-text-dim); cursor:grab; opacity:0;',
  '  transition:opacity .12s, color .12s; touch-action:none; }',
  '.cx-hist__editrow:hover .cx-hist__grip, .cx-hist__grip:focus-visible { opacity:1; }',
  '.cx-hist__grip:hover { color:var(--cx-text); }',
  '.cx-hist__grip:active { cursor:grabbing; }',
  '.cx-hist__grip:focus-visible { outline:2px solid var(--cx-focus); outline-offset:2px; border-radius:var(--cx-radius-sm); }',
  '@media (hover: none) { .cx-hist__grip { opacity:1; } }',
  // 拖动视觉:源行淡化,插入位以 2px accent 线标在目标行上/下边
  '.cx-hist__editrow--drag { opacity:.45; }',
  '.cx-hist__editrow--drop-before { box-shadow:inset 0 2px 0 var(--cx-accent); }',
  '.cx-hist__editrow--drop-after { box-shadow:inset 0 -2px 0 var(--cx-accent); }',
  '.cx-hist__addrow { display:flex; gap:8px; flex:none; padding:8px 8px 4px; border-top:.5px solid var(--cx-border); }',
  '.cx-hist__addbtn { flex:none; appearance:none; border:0; border-radius:var(--cx-radius-sm); cursor:pointer;',
  '  min-height:28px; padding:0 12px; background:var(--cx-accent); color:var(--dsw-alias-bg-base);',
  '  font:inherit; font-size:12px; font-weight:500; line-height:18px; }',
  '.cx-hist__addbtn:hover { background:var(--cx-accent-deep); }',
  '.cx-hist__addbtn:focus-visible { outline:2px solid var(--cx-focus); outline-offset:2px; }',
  '.cx-hist__empty { padding:24px 16px; text-align:center; font-size:12px; line-height:18px; color:var(--cx-text-sub); }',
  '.cx-hist__banner { flex:none; padding:8px 12px; text-align:center; font-size:12px; line-height:18px;',
  '  color:var(--cx-text-sub); background:var(--cx-bg-muted); }',
  // 插话撤回 dock:DOM 注入形态(steering 气泡操作排克隆官方按钮类),本体零占位;
  // 按钮样式全部来自克隆的官方 action 类,无自有样式
  '.cx-steer-host { display:none; }',
  '.cx-fork-host { display:none; }',
  // 标题栏复制 sessionId:尺寸对齐官方 header 图标按钮,默认隐藏(opacity 保占位,
  // 隐形盒自身仍可悬停/聚焦),悬停标题栏任一位置或按钮自身/键盘聚焦时显示;
  // 宿主 CSS module 类名带哈希前缀但名称后缀稳定,子串选择器跨构建匹配,
  // :has 不可用时自身悬停兜底
  '.cx-sid { appearance:none; flex:none; display:inline-flex; align-items:center; justify-content:center;',
  '  width:24px; height:24px; padding:0; border:0; border-radius:var(--cx-radius-sm); background:transparent;',
  '  color:var(--cx-text-dim); cursor:pointer;',
  '  opacity:0; transition:opacity .15s, color .15s; }',
  '.cx-sid:hover, .cx-sid:focus-visible { opacity:1; color:var(--cx-text); }',
  '.cx-sid:focus-visible { outline:2px solid var(--cx-focus); outline-offset:2px; }',
  '[class*="_header"]:has(.cx-sid):hover .cx-sid, [class*="_header"]:has(.cx-sid):focus-within .cx-sid { opacity:1; }',
  '@media (prefers-reduced-motion: reduce) { .cx-sid { transition:none; } }',
  // 克隆仓库弹窗:官方浏览目录弹窗之上的自绘覆盖层(L1 表单形态)
  '.cx-clone-overlay { position:fixed; inset:0; z-index:10000; display:flex; align-items:center; justify-content:center;',
  '  background:var(--cx-mask); }',
  '.cx-clone { box-sizing:border-box; width:min(460px, calc(100vw - 32px)); display:flex; flex-direction:column;',
  '  gap:12px; padding:20px; border:.5px solid var(--cx-card-border); border-radius:var(--cx-radius-lg);',
  '  background:var(--cx-bg); color:var(--cx-text); box-shadow:var(--dsw-shadow-lv3);',
  '  font-size:14px; line-height:22px; }',
  '.cx-clone__title { margin:0; font-size:16px; font-weight:500; line-height:24px; }',
  '.cx-clone__field { display:flex; flex-direction:column; gap:4px; color:var(--cx-text-sub);',
  '  font-size:13px; line-height:20px; }',
  '.cx-clone__input { box-sizing:border-box; min-height:36px; padding:0 10px; border:1px solid var(--cx-border-strong);',
  '  border-radius:var(--cx-radius-sm); background:var(--cx-bg-sub); color:var(--cx-text);',
  '  font:inherit; font-size:14px; line-height:22px; }',
  '.cx-clone__input:focus { outline:2px solid var(--cx-focus); outline-offset:-2px; }',
  '.cx-clone__input:disabled { opacity:.5; }',
  '.cx-clone__switch { color:var(--cx-text-sub); font-size:13px; line-height:20px; }',
  '.cx-clone__status { min-height:18px; color:var(--cx-text-sub); font-size:12px; line-height:18px;',
  '  white-space:pre-wrap; word-break:break-all; }',
  '.cx-clone__status--error { color:var(--cx-danger); }',
  '.cx-clone__actions { display:flex; justify-content:flex-end; gap:8px; margin-top:4px; }',
  '.cx-clone__btn { appearance:none; box-sizing:border-box; min-height:36px; padding:0 14px; border:1px solid transparent;',
  '  border-radius:var(--cx-radius-sm); background:var(--cx-accent); color:var(--dsw-alias-bg-base); cursor:pointer;',
  '  font:inherit; font-size:14px; font-weight:500; line-height:22px; }',
  '.cx-clone__btn:hover:not(:disabled) { background:var(--cx-accent-deep); }',
  '.cx-clone__btn:disabled { opacity:.5; cursor:not-allowed; }',
  '.cx-clone__btn--ghost { border-color:var(--cx-border-strong); background:transparent; color:var(--cx-text); }',
  '.cx-clone__btn--ghost:hover:not(:disabled) { background:var(--cx-hover); }',
  '.cx-clone__btn:focus-visible { outline:2px solid var(--cx-focus); outline-offset:2px; }',
  // 提示词扩写:输入区入口与固定悬浮窗
  // 图标按钮沿用宿主动作控件热区,用横向负外边距收紧视觉间距
  '.cx-expand-btn { appearance:none; flex:none; display:inline-flex; align-items:center; justify-content:center;',
  '  box-sizing:border-box; width:32px; height:32px; margin:0 -8px; padding:0; border:0;',
  '  border-radius:999px; background:transparent; color:var(--cx-text-sub); cursor:pointer;',
  '  font:inherit; }',
  '.cx-expand-btn__icon { flex:none; display:inline-flex; align-items:center; justify-content:center; width:16px; height:16px; }',
  '.cx-expand-btn__icon svg { display:block; width:16px; height:16px; }',
  '.cx-expand-btn:hover:not(:disabled) { background:var(--cx-hover); color:var(--cx-text); }',
  '.cx-expand-btn:active:not(:disabled) { background:var(--cx-bg-muted); }',
  '.cx-expand-btn:focus-visible { outline:2px solid var(--cx-focus); outline-offset:2px; }',
  '.cx-expand-btn:disabled { opacity:.5; cursor:not-allowed; }',
  '.cx-expand { position:fixed; z-index:1000; box-sizing:border-box; overflow-x:hidden; overflow-y:auto;',
  '  display:flex; flex-direction:column; padding:16px; gap:12px; border:.5px solid var(--cx-card-border);',
  '  border-radius:var(--cx-radius-lg); background:var(--cx-bg); color:var(--cx-text);',
  '  box-shadow:var(--dsw-shadow-lv3); font-size:13px; line-height:20px; }',
  '.cx-expand__header { display:flex; align-items:flex-start; justify-content:space-between; gap:12px; flex:none; }',
  '.cx-expand__heading { display:flex; flex-direction:column; gap:2px; min-width:0; }',
  '.cx-expand__title { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;',
  '  font-size:14px; font-weight:500; line-height:22px; }',
  '.cx-expand__subtitle { color:var(--cx-text-sub); font-size:12px; line-height:18px; }',
  '.cx-expand__model { display:block; min-width:0; max-width:100%; color:var(--cx-text-sub);',
  '  font-size:12px; line-height:18px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }',
  '.cx-expand__model > span + span { margin-left:6px; }',
  '.cx-expand__model-value { color:var(--cx-text); font-weight:500; }',
  '.cx-expand__close { appearance:none; flex:none; border:0; border-radius:var(--cx-radius-sm); background:transparent;',
  '  cursor:pointer; padding:0 6px; min-height:24px; color:var(--cx-text-sub); font:inherit; font-size:12px; }',
  '.cx-expand__close:hover { background:var(--cx-hover); color:var(--cx-text); }',
  '.cx-expand__close:focus-visible { outline:2px solid var(--cx-focus); outline-offset:2px; }',
  '.cx-expand__body { display:flex; flex-direction:column; gap:12px; min-height:0; overflow-y:auto; padding-right:2px; }',
  '.cx-expand__control-row { display:flex; flex-wrap:wrap; align-items:center; gap:6px 8px; min-width:0; }',
  '.cx-expand__control-label { color:var(--cx-text-sub); font-size:12px; line-height:18px; flex:none; }',
  '.cx-expand__model-select { flex:1 1 220px; min-width:0; max-width:100%; box-sizing:border-box; min-height:28px;',
  '  padding:0 8px; border:1px solid var(--cx-border-strong); border-radius:var(--cx-radius-sm);',
  '  background:var(--cx-bg-sub); color:var(--cx-text); font:inherit; font-size:12px; line-height:18px; }',
  '.cx-expand__model-select:focus { outline:2px solid var(--cx-focus); outline-offset:-2px; }',
  '.cx-expand__model-select:disabled { opacity:.5; cursor:not-allowed; }',
  '.cx-expand__style-options { display:flex; flex-wrap:wrap; gap:6px; padding:2px;',
  '  border-radius:var(--cx-radius-sm); background:var(--cx-bg-muted); }',
  '.cx-expand__pill { appearance:none; box-sizing:border-box; min-height:28px; padding:0 10px;',
  '  border:1px solid var(--cx-border-strong); border-radius:999px;',
  '  background:transparent; color:var(--cx-text-sub); font:inherit; font-size:12px; line-height:18px; cursor:pointer; }',
  '.cx-expand__pill:hover:not(:disabled) { background:var(--cx-hover); color:var(--cx-text); }',
  '.cx-expand__pill--on { border-color:var(--cx-accent); background:var(--cx-accent-wash); color:var(--cx-accent); }',
  '.cx-expand__pill:disabled { opacity:.5; cursor:not-allowed; }',
  '.cx-expand__pill:focus-visible { outline:2px solid var(--cx-focus); outline-offset:2px; }',
  '.cx-expand__section { display:flex; flex-direction:column; gap:6px; min-height:0; }',
  '.cx-expand__label-row { display:flex; align-items:baseline; justify-content:space-between; gap:12px; }',
  '.cx-expand__label { color:var(--cx-text); font-size:12px; font-weight:500; line-height:18px; }',
  '.cx-expand__hint { flex:none; color:var(--cx-text-dim); font-size:11px; line-height:18px; }',
  '.cx-expand__text { box-sizing:border-box; width:100%; min-height:96px; max-height:240px; resize:vertical;',
  '  padding:8px 10px; border:1px solid var(--cx-border-strong); border-radius:var(--cx-radius-sm);',
  '  background:var(--cx-bg-sub); color:var(--cx-text); font:inherit; font-size:13px; line-height:20px; }',
  '.cx-expand__text--result { min-height:160px; }',
  '.cx-expand__text:focus { outline:2px solid var(--cx-focus); outline-offset:-2px; }',
  '.cx-expand__text:disabled, .cx-expand__text[readonly] { opacity:.7; }',
  '.cx-expand__footer { display:flex; flex-direction:column; gap:8px; flex:none; }',
  '.cx-expand__status { display:flex; align-items:center; gap:6px; min-height:18px; color:var(--cx-text-sub);',
  '  font-size:12px; line-height:18px; }',
  '.cx-expand__error { display:flex; align-items:flex-start; flex:none; padding:8px 10px;',
  '  border-left:2px solid var(--cx-danger); border-radius:var(--cx-radius-sm); background:var(--cx-danger-wash);',
  '  color:var(--cx-text); font-size:12px; line-height:18px; white-space:pre-wrap; word-break:break-word; }',
  '.cx-expand__actions { display:flex; flex-wrap:wrap; justify-content:flex-end; align-items:center; gap:8px; flex:none; }',
  '.cx-expand__btn { appearance:none; box-sizing:border-box; min-height:32px; padding:0 12px; border:1px solid transparent;',
  '  border-radius:var(--cx-radius-sm); background:var(--cx-accent); color:var(--dsw-alias-bg-base); cursor:pointer;',
  '  font:inherit; font-size:13px; font-weight:500; line-height:20px; }',
  '.cx-expand__btn:hover:not(:disabled) { background:var(--cx-accent-deep); }',
  '.cx-expand__btn:disabled { opacity:.5; cursor:not-allowed; }',
  '.cx-expand__btn--ghost { border-color:var(--cx-border-strong); background:transparent; color:var(--cx-text); }',
  '.cx-expand__btn--ghost:hover:not(:disabled) { background:var(--cx-hover); }',
  '.cx-expand__btn:focus-visible { outline:2px solid var(--cx-focus); outline-offset:2px; }',
  '.cx-expand__prompt-toggle { appearance:none; box-sizing:border-box; flex:none; min-height:28px; padding:0 8px;',
  '  border:1px solid var(--cx-border-strong); border-radius:var(--cx-radius-sm); background:transparent;',
  '  color:var(--cx-text); cursor:pointer; font:inherit; font-size:12px; line-height:18px; }',
  '.cx-expand__prompt-toggle:hover { background:var(--cx-hover); }',
  '.cx-expand__prompt-toggle:focus-visible { outline:2px solid var(--cx-focus); outline-offset:2px; }',
  '.cx-expand__prompt-panel { gap:8px; }',
  '.cx-expand__prompt-text { min-height:96px; font-size:12px; line-height:18px; }',
  '.cx-expand__prompt-actions { display:flex; justify-content:flex-end; gap:8px; }',
  '.cx-expand__prompt-cancel, .cx-expand__prompt-save { min-height:28px; font-size:12px; line-height:18px; }',
  '.cx-expand__spinner { flex:none; width:12px; height:12px; box-sizing:border-box; border-radius:50%;',
  '  border:2px solid var(--cx-border-strong); border-top-color:var(--cx-accent); animation:cx-expand-spin .8s linear infinite; }',
  '@keyframes cx-expand-spin { to { transform:rotate(360deg); } }',
  '@media (prefers-reduced-motion: reduce) { .cx-expand__spinner { animation:none; } }',
].join('\n')

const INPUTS_URL = '/api/context/inputs'
const PROMPTS_TOGGLE_URL = '/api/context/prompts/toggle'
const PROMPTS_RENAME_URL = '/api/context/prompts/rename'
const PROMPTS_REORDER_URL = '/api/context/prompts/reorder'
const HISTORY_ENABLED_URL = '/api/context/history-enabled'
const HISTORY_BUTTON_ENABLED_URL = '/api/context/history-button-enabled'
const STEER_ENABLED_URL = '/api/context/steer-recall-enabled'
const FORK_ENABLED_URL = '/api/context/fork-enabled'
const FORK_AUTO_RESEND_URL = '/api/context/fork-auto-resend-enabled'
const COPY_SID_ENABLED_URL = '/api/context/copy-sid-enabled'
const CLONE_ENABLED_URL = '/api/context/clone-enabled'
const CLONE_API_URL = '/api/context/git-clone'
const READ_ATTACHMENT_URL = '/api/context/read-attachment'
const EXPAND_CONFIG_URL = '/api/context/expand-config'
const EXPAND_URL = '/api/context/expand'
const EXPAND_MODEL_URL = '/api/context/expand-model'

// 请求默认超时:host 被批量解压等同步任务阻塞时路由会迟滞数秒,
// 无超时则浮层停在「正在读取…」假死;超时按错误抛出,由调用方兜底,
// 轮询链继续,host 恢复后自动跟上
const API_TIMEOUT_MS = 8 * 1000
// 附件字节读取按文件大小放宽:大文件上传/读取本身耗时,默认 8s 会误杀
const ATTACHMENT_READ_TIMEOUT_MS = 60 * 1000

async function api(url, options) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS)
  try {
    const response = await fetch(url, {
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      ...options,
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(payload && payload.error ? payload.error : 'HTTP ' + response.status)
    return payload
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error('响应超时(' + Math.round(API_TIMEOUT_MS / 1000) + 's),宿主繁忙中')
    throw error
  } finally {
    clearTimeout(timer)
  }
}

// 文件附件字节:二进制响应整块读入(浏览器 File 必须有完整 bytes),不走 JSON/base64
async function readFileAttachment(attachment) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ATTACHMENT_READ_TIMEOUT_MS)
  try {
    const response = await fetch(READ_ATTACHMENT_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'file', attachment }),
      signal: controller.signal,
    })
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}))
      throw new Error(payload && payload.error ? payload.error : 'HTTP ' + response.status)
    }
    const bytes = await response.arrayBuffer()
    if (typeof attachment.bytes === 'number' && bytes.byteLength !== attachment.bytes) {
      throw new Error('附件字节数不一致')
    }
    return new File([bytes], attachment.name || 'file', { type: 'application/octet-stream' })
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error('响应超时(' + Math.round(ATTACHMENT_READ_TIMEOUT_MS / 1000) + 's),宿主繁忙中')
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

function h(type, props) {
  const children = Array.prototype.slice.call(arguments, 2)
  return React.createElement.apply(React, [type, props || null].concat(children))
}

function fmtTime(ms) {
  const t = Number(ms)
  if (t !== t || !t) return '—'
  const d = new Date(t)
  const pad = (n) => (n < 10 ? '0' : '') + n
  const date = d.getFullYear() === new Date().getFullYear()
    ? pad(d.getMonth() + 1) + '/' + pad(d.getDate())
    : d.getFullYear() + '/' + pad(d.getMonth() + 1) + '/' + pad(d.getDate())
  return date + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
}

// 历史范围:按 ←/→ 切换序排列(索引 0 为常用提示词个人收藏,1 为当前会话默认落点,
// → 向更大范围,← 返回收藏);与 host core.mjs HISTORY_SCOPES 镜像,parity 测试锁定
const HISTORY_SCOPES = ['prompts', 'session', 'workspace', 'global']
const HISTORY_SCOPE_LABELS = ['常用', '当前会话', '本工作区', '全部工作区']
const HISTORY_SCOPE_DEFAULT = HISTORY_SCOPES.indexOf('session')
// 浮层打开期间固定轮询节奏:host 侧对齐是异步的,数据可能晚于首次响应到达
const HISTORY_REPULL_MS = 3 * 1000
// 拖动排序:指针距列表上下边缘该距离内持续滚动,每帧步进(4px 网格)
const DRAG_EDGE_PX = 24
const DRAG_SCROLL_STEP = 12

// 历史浮层搜索镜像(与 core.mjs filterHistoryInputs 同步维护):
// 查询词去首尾空白后按不区分大小写子串匹配,空查询原样返回全量
function filterHistoryInputs(entries, query) {
  const list = Array.isArray(entries) ? entries : []
  const needle = String(query ?? '').trim().toLowerCase()
  if (needle === '') return list
  return list.filter((entry) => {
    const text = String((entry && entry.text) ?? '')
    if (text.toLowerCase().includes(needle)) return true
    return entry && entry.attachmentCount > 0 && needle === '附件'
  })
}

// ── 常用提示词拖动排序:落位计算与数组移动(纯函数,单文件自包含)──

// 指针纵向位置 → 插入位(0..行数):以每行中点为分界,指针落在该行下半区即插到其后
function resolveDropIndex(rows, clientY) {
  const list = Array.isArray(rows) ? rows : []
  for (let index = 0; index < list.length; index += 1) {
    const middle = (list[index].top + list[index].bottom) / 2
    if (clientY < middle) return index
  }
  return list.length
}

// 按插入位移动:把 from 项移到原列表的插入位 insert,向下移动时补偿自身占位
// (拖到自身原位及其后一位均视为不动,避免"放下即错位一格")
function moveByInsert(entryList, from, insert) {
  const list = Array.isArray(entryList) ? entryList : []
  if (from < 0 || from >= list.length) return list
  const target = insert > from ? insert - 1 : insert
  if (target === from) return list
  const next = list.slice()
  const [item] = next.splice(from, 1)
  next.splice(target, 0, item)
  return next
}

// 键盘排序的插入位:上移插到前一项之前,下移插到后一项之后;越界(已在端点)返回 -1
function keyboardInsert(key, index, length) {
  const insert = key === 'ArrowUp' ? index - 1 : index + 2
  return insert < 0 || insert > length ? -1 : insert
}

// fork 错误文案映射镜像(与 core.mjs forkFailureText 同步维护)
function forkFailureText(code) {
  if (code === 'session/fork-unavailable') return '该轮尚未完成,不可分叉'
  if (code === 'session/workspace-attach-failed') return '分叉成功,但挂载到工作区失败'
  return '分叉失败: ' + String(code ?? '未知错误')
}

// fork 重试文本提取镜像(与 core.mjs forkRetryText 同步维护):
// 仅用户本人消息,文本块按行拼接;空白/纯图返回 null——无法重试的轮不注入按钮
function forkRetryText(data) {
  const message = data && typeof data === 'object' ? data : {}
  if (!message.source || message.source.kind !== 'user') return null
  const text = (Array.isArray(message.content) ? message.content : [])
    .filter((block) => block && block.type === 'text' && block.text !== '')
    .map((block) => block.text)
    .join('\n')
  return text.trim() === '' ? null : text
}

// ── 输入框历史按钮:注入官方输入工具排,点击开关浮层(与 Alt+↑ 等效)──

// 注入标记:识别自家节点,防重复注入;停用/卸载按标记全量移除
const HISTORY_BTN_FLAG = 'data-cx-hist-trigger'
// 官方输入工具排定位锚点:行类名后缀 + 官方 _add 图标按钮,双锚点一致才认;
// 官方类名漂移时寻行返回 null,注入静默跳过(干净禁用)
const TOOLS_ROW_SUFFIX = '_tools'
// 按钮悬停说明:点击与 Alt+↑ 等效
const HISTORY_BUTTON_TITLE = '历史输入(Alt+↑)'

// 官方输入工具排寻行:遍历官方 _add 图标按钮取其所属行
function findToolsRow(doc) {
  for (const button of doc.querySelectorAll('button[class$="_add"]')) {
    const row = button.parentElement
    if (row && typeof row.className === 'string' && row.className.endsWith(TOOLS_ROW_SUFFIX)) return row
  }
  return null
}

// 官方输入框根节点属性(data-composer-input,宿主 composer 的 Lexical 可编辑面)
const COMPOSER_INPUT_ATTRIBUTE = 'data-composer-input'

// 焦点是否位于官方输入框内:快捷键只服务输入框,浮层关闭时其它区域按 Alt+↑ 不抢键
function isComposerInputFocused(active) {
  if (!active) return false
  if (typeof active.hasAttribute === 'function' && active.hasAttribute(COMPOSER_INPUT_ATTRIBUTE)) return true
  if (typeof active.closest === 'function') return Boolean(active.closest('[' + COMPOSER_INPUT_ATTRIBUTE + ']'))
  for (let node = active.parentElement; node; node = node.parentElement) {
    if (typeof node.hasAttribute === 'function' && node.hasAttribute(COMPOSER_INPUT_ATTRIBUTE)) return true
  }
  return false
}

// 悬浮窗关闭/发送后把焦点还给官方输入框
function focusComposerInput() {
  const input = document.querySelector('[' + COMPOSER_INPUT_ATTRIBUTE + ']')
  if (input && typeof input.focus === 'function') input.focus()
}

// 历史图标 svg(时钟回拨):fill 继承 currentColor,视觉重量与官方 14px 图标一致
function histButtonSvg(doc) {
  const namespace = 'http://www.w3.org/2000/svg'
  const svg = doc.createElementNS(namespace, 'svg')
  svg.setAttribute('width', '14')
  svg.setAttribute('height', '14')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('aria-hidden', 'true')
  const path = doc.createElementNS(namespace, 'path')
  path.setAttribute('fill', 'currentColor')
  path.setAttribute('d', 'M13 3c-4.97 0-9 4.03-9 9H1l3.89 3.89.07.14L8.85 12H6c0-3.87 3.13-7 7-7s7 3.13 7 7-3.13 7-7 7c-1.93 0-3.68-.79-4.94-2.06l-1.42 1.42C8.27 16.99 10.51 18 13 18c4.97 0 9-4.03 9-9s-4.03-9-9-9zm-1 5v5l4.28 2.54.72-1.21-3.5-2.08V8H12z')
  svg.appendChild(path)
  return svg
}

// 幂等注入:未注入时克隆官方 _add 类名创建按钮(尺寸/hover 全部原生),位置
// 固定在最后一个官方 _add 之后(与指令/附件同簇);已注入原样返回。
// doc 注入便于测试与宿主文档解耦
function ensureHistoryButton(doc, row, onToggle) {
  const existing = row.querySelector('[' + HISTORY_BTN_FLAG + ']')
  if (existing) return existing
  const official = row.querySelector('button[class$="_add"]')
  if (!official) return null
  const button = doc.createElement('button')
  button.type = 'button'
  button.setAttribute(HISTORY_BTN_FLAG, '')
  button.className = official.className
  button.title = HISTORY_BUTTON_TITLE
  button.setAttribute('aria-label', '历史输入')
  button.addEventListener('click', onToggle)
  button.appendChild(histButtonSvg(doc))
  const officialButtons = row.querySelectorAll('button[class$="_add"]')
  const last = officialButtons[officialButtons.length - 1]
  row.insertBefore(button, (last && last.nextSibling) || null)
  return button
}

// 新增行提交:按钮点击与 Enter 共用的唯一落点。输入为非受控(每次按键不重渲染),
// 提交时读 DOM 值,去首尾空白后非空才提交;提交后清空输入框,留在编辑态可继续添加
function takeAddInput(input, submit) {
  if (!input) return false
  const text = String(input.value == null ? '' : input.value).trim()
  if (text === '') return false
  submit(text)
  input.value = ''
  return true
}

function HistoryDock({ session, inputActions }) {
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState(null)
  const [cursor, setCursor] = useState(-1)
  const [scopeIndex, setScopeIndex] = useState(HISTORY_SCOPE_DEFAULT)
  // 范围标签展开态:默认单胶囊只显当前范围,点击展开 pill 组,选择后收起
  const [scopeOpen, setScopeOpen] = useState(false)
  const [aligning, setAligning] = useState(false)
  const [loadError, setLoadError] = useState(false)
  // 错误态边沿:轮询失败每 3s 一次,只在 正常→失败 时 toast;成功恢复后重置
  const loadErrorRef = useRef(false)
  // 收藏集合:浮层打开时并行拉一次,行悬停星标据此显示实/空心;
  // editing 仅常用范围可进入(行内改/删 + 底部新增)
  const [collected, setCollected] = useState(() => new Set())
  const [editing, setEditing] = useState(false)
  // 拖动排序状态:from 为源行索引,drop 为插入位(0..items.length)。权威值在
  // dragRef(指针事件与 rAF 中读写),state 仅驱动渲染
  const [drag, setDrag] = useState({ from: -1, drop: -1 })
  const dragRef = React.useRef(null)
  // 搜索:query 驱动渲染,原始条目存 rawRef,items 恒为过滤后列表;
  // 组合输入(IME)期间不过滤,上屏后才应用
  const [query, setQuery] = useState('')
  const composingRef = useRef(false)
  const rootRef = React.useRef(null)
  // 新增行输入节点:非受控,按钮提交时经 ref 读值
  const addInputRef = React.useRef(null)
  // 键盘层权威状态:监听器挂载一次(空依赖),读写全走 ref,规避 effect 重挂
  // 时序造成的闭包陈旧;state 仅驱动渲染,变更处双写
  const viewRef = React.useRef({ open: false, items: null, cursor: -1, scopeIndex: 0, aligning: false })
  const sessionRef = React.useRef(session)
  const inputActionsRef = React.useRef(inputActions)
  const rawItemsRef = React.useRef(null)
  const queryRef = React.useRef('')
  // 历史浮层启停(设置开关):挂载拉取一次,停用即整体不渲染、键盘放行。
  // null 为未决:设置未读到之前按停用处理,注入时点后移到读取结果,避免先注入再移除
  const enabledRef = React.useRef(null)
  const [historyEnabled, setHistoryEnabled] = useState(null)
  // 输入框历史按钮启停(设置开关):未决与停用都不注入按钮,快捷键与浮层不受影响
  const buttonEnabledRef = React.useRef(null)
  const [buttonEnabled, setButtonEnabled] = useState(null)
  sessionRef.current = session
  inputActionsRef.current = inputActions
  // 条件 return 之前同步:停用路径的扫描守卫也要看到最新值(与 SteerRecallDock 同构)
  buttonEnabledRef.current = buttonEnabled
  useEffect(() => {
    api(HISTORY_ENABLED_URL)
      .then((payload) => {
        const on = payload ? payload.enabled !== false : true
        enabledRef.current = on
        setHistoryEnabled(on)
      })
      // 读取失败按启用兜底(与设置行同口径):首次注入延后到失败落定,不产生闪动
      .catch(() => {
        enabledRef.current = true
        setHistoryEnabled(true)
      })
    api(HISTORY_BUTTON_ENABLED_URL)
      .then((payload) => {
        const on = payload ? payload.enabled !== false : true
        buttonEnabledRef.current = on
        setButtonEnabled(on)
      })
      .catch(() => {
        buttonEnabledRef.current = true
        setButtonEnabled(true)
      })
  }, [])

  function syncView(patch) {
    viewRef.current = { ...viewRef.current, ...patch }
  }

  // 应用搜索词:原始条目重新过滤并重置光标(过滤后集合上的选择位无意义)
  function applyFilter(next) {
    queryRef.current = next
    const raw = rawItemsRef.current
    const displayed = raw === null ? null : filterHistoryInputs(raw, next)
    syncView({ items: displayed, cursor: -1 })
    setItems(displayed)
    setCursor(-1)
  }

  // host 响应信封 { inputs, aligned };解包并防御形态漂移,消费侧恒为数组。
  // aligned=false 表示工作区缓存尚未建立(首次),host 已在后台对齐
  function fetchInputs(scope) {
    return api(INPUTS_URL + '?sessionId=' + encodeURIComponent(sessionRef.current.sessionId) + '&scope=' + scope)
      .then((payload) => ({
        inputs: (payload && Array.isArray(payload.inputs)) ? payload.inputs : [],
        aligned: Boolean(payload && payload.aligned),
      }))
  }

  // 收藏集合与浮层列表共用 inputs 路由(scope=prompts),毫秒级缓存读
  function refreshCollected() {
    return api(INPUTS_URL + '?sessionId=' + encodeURIComponent(sessionRef.current.sessionId) + '&scope=prompts')
      .then((payload) => {
        const list = payload && Array.isArray(payload.inputs) ? payload.inputs : []
        setCollected(new Set(list.map((item) => item.text)))
      })
      .catch(() => {})
  }

  // 收藏切换:行悬停星标与编辑态删除共用;成功后同步星标集,
  // 当前正处于常用范围时立即重拉列表(不等轮询)
  function togglePrompt(text) {
    return api(PROMPTS_TOGGLE_URL, { method: 'POST', body: JSON.stringify({ text }) })
      .then((payload) => {
        const on = Boolean(payload && payload.collected)
        toast(on ? '已收藏到常用' : '已取消收藏')
        setCollected((prev) => {
          const next = new Set(prev)
          if (on) next.add(text)
          else next.delete(text)
          return next
        })
        if (viewRef.current.open && viewRef.current.scopeIndex === HISTORY_SCOPES.indexOf('prompts')) requestScope(viewRef.current.scopeIndex)
        return on
      })
  }

  // 编辑态改文本 = 原位重命名:host 保持该条位置与收藏时间(清空即删除,
  // 目标文本已存在则合并),不再走两次 toggle 把条目搬到首位
  function renamePrompt(from, to) {
    const target = to.trim()
    if (target === from) return Promise.resolve()
    const scopeIdx = HISTORY_SCOPES.indexOf('prompts')
    return api(PROMPTS_RENAME_URL, { method: 'POST', body: JSON.stringify({ from, to: target }) })
      .then((payload) => {
        const result = payload && payload.result
        if (result === 'missing') toast('该收藏已不存在,已刷新列表', { kind: 'error' })
        else if (result === 'merged') toast('目标文本已存在,已合并')
        else if (result === 'removed') toast('已取消收藏')
        if (viewRef.current.open && viewRef.current.scopeIndex === scopeIdx) requestScope(scopeIdx)
        return refreshCollected()
      })
      .catch((error) => toast(error && error.message ? error.message : String(error), { kind: 'error' }))
  }

  // 新增行提交:按钮点击与 Enter 共用落点(触摸设备无 Enter,按钮是主路径)
  function submitAddPrompt() {
    takeAddInput(addInputRef.current, togglePrompt)
  }

  // ── 常用提示词拖动排序(仅编辑态,指针事件实现,桌面与触摸同路径)──

  // 手柄图标:6 点竖排(React 元素,不走 DOM 注入——DOM 节点不能作为 React 子节点)
  function gripSvg() {
    return h('svg', { width: 10, height: 14, viewBox: '0 0 10 14', fill: 'currentColor', 'aria-hidden': 'true' },
      [[3, 2], [7, 2], [3, 7], [7, 7], [3, 12], [7, 12]].map(([cx, cy]) =>
        h('circle', { key: cx + ':' + cy, cx, cy, r: 1.2 })))
  }

  // 手柄:原生按钮语义 + 可键盘聚焦(↑/↓ 排序);点击不冒泡触发行内其它动作
  function gripHandle(text, index) {
    return h('button', {
      key: 'grip',
      type: 'button',
      className: 'cx-hist__grip',
      tabIndex: 0,
      title: '拖动排序,或聚焦后按 ↑/↓ 移动',
      'aria-label': '拖动排序',
      onPointerDown: (event) => startDrag(event, index),
      onClick: (event) => event.stopPropagation(),
      onKeyDown: (event) => moveByKey(event, text),
    }, gripSvg())
  }

  // 行矩形取样:插入位以行中点分界;滚动后必须重取
  function readRowRects(listEl) {
    return Array.prototype.map.call(listEl.querySelectorAll('.cx-hist__editrow'), (row) => {
      const rect = row.getBoundingClientRect()
      return { top: rect.top, bottom: rect.bottom }
    })
  }

  function dragIdle() {
    return { from: -1, drop: -1 }
  }

  function syncDrop(pointer) {
    const drop = resolveDropIndex(pointer.rows, pointer.clientY)
    if (drop === pointer.drop) return
    pointer.drop = drop
    setDrag({ from: pointer.from, drop })
  }

  function startDrag(event, index) {
    if (dragRef.current !== null) return
    // 仅主键/单指起拖(触摸事件无 button 定义)
    if (event.button !== undefined && event.button !== 0) return
    const listEl = event.currentTarget.closest('.cx-hist__list')
    if (!listEl) return
    event.preventDefault()
    event.stopPropagation()
    const pointer = {
      from: index,
      drop: index,
      pointerId: event.pointerId,
      clientY: event.clientY,
      listEl,
      rows: readRowRects(listEl),
      frame: undefined,
      listeners: null,
    }
    // 监听实例随指针一起存储:关浮层/卸载时按同一引用摘除,防闭包身份过期后摘不掉
    pointer.listeners = { move: moveDrag, up: endDrag, cancel: cancelDrag, hidden: onVisibilityChange }
    dragRef.current = pointer
    setDrag({ from: index, drop: index })
    // 拖动期间顺序由指针决定:停掉轮询链,防迟到响应覆盖用户顺序
    stopRepull()
    document.addEventListener('pointermove', pointer.listeners.move, true)
    document.addEventListener('pointerup', pointer.listeners.up, true)
    document.addEventListener('pointercancel', pointer.listeners.cancel, true)
    document.addEventListener('visibilitychange', pointer.listeners.hidden)
    // 在浏览器窗口/标签栏松开时文档收不到 pointerup,失焦即视为放弃拖动
    window.addEventListener('blur', pointer.listeners.cancel)
    pointer.frame = requestAnimationFrame(autoScrollDrag)
  }

  function moveDrag(event) {
    const pointer = dragRef.current
    if (pointer === null || event.pointerId !== pointer.pointerId) return
    // 按钮态已松开:指针在文档外松开,取消拖动而非继续跟随
    if (event.buttons === 0) {
      cancelDrag()
      return
    }
    event.preventDefault()
    pointer.clientY = event.clientY
    syncDrop(pointer)
  }

  // 拖到列表上下边缘持续滚动(每帧 12px),滚动后重取行矩形重算插入位
  function autoScrollDrag() {
    const pointer = dragRef.current
    if (pointer === null) return
    const rect = pointer.listEl.getBoundingClientRect()
    const delta = pointer.clientY < rect.top + DRAG_EDGE_PX
      ? -DRAG_SCROLL_STEP
      : (pointer.clientY > rect.bottom - DRAG_EDGE_PX ? DRAG_SCROLL_STEP : 0)
    if (delta !== 0) {
      const before = pointer.listEl.scrollTop
      pointer.listEl.scrollTop = before + delta
      if (pointer.listEl.scrollTop !== before) {
        pointer.rows = readRowRects(pointer.listEl)
        syncDrop(pointer)
      }
    }
    pointer.frame = requestAnimationFrame(autoScrollDrag)
  }

  // 结束拖动:按存储引用摘监听、停帧并从引用清空当前指针
  function detachDrag() {
    const pointer = dragRef.current
    dragRef.current = null
    if (pointer !== null) {
      const listeners = pointer.listeners
      document.removeEventListener('pointermove', listeners.move, true)
      document.removeEventListener('pointerup', listeners.up, true)
      document.removeEventListener('pointercancel', listeners.cancel, true)
      document.removeEventListener('visibilitychange', listeners.hidden)
      window.removeEventListener('blur', listeners.cancel)
      if (pointer.frame !== undefined) cancelAnimationFrame(pointer.frame)
    }
    setDrag(dragIdle())
    return pointer
  }

  // 恢复常用范围的轮询链:起拖时停链,提交/取消后必须重新拉起(浮层仍开在常用范围时)
  function restartPromptPoll() {
    if (!viewRef.current.open || viewRef.current.scopeIndex !== promptsIdx) return
    requestScope(promptsIdx)
  }

  // 顺序提交串行化:连续按键/拖动不得先发后到,服务端最终序必须等于最后一次操作
  const commitChainRef = useRef(Promise.resolve())

  // 顺序落盘:先本地生效(松手即时反馈),再提交服务端;成功与失败都重拉——
  // 失败时以服务端顺序回滚(不本地假成功),成功时顺带恢复起拖时停掉的轮询链
  function commitOrder(next) {
    // 作废在途响应:键盘连按与拖动都要防旧快照先落地覆盖新顺序
    stopRepull()
    rawItemsRef.current = next
    syncView({ items: next, cursor: -1 })
    setItems(next)
    setCursor(-1)
    const texts = next.map((item) => item.text)
    commitChainRef.current = commitChainRef.current
      .then(() => api(PROMPTS_REORDER_URL, { method: 'POST', body: JSON.stringify({ texts }) }))
      .then((payload) => {
        const order = payload && Array.isArray(payload.texts) ? payload.texts : []
        // 服务端实际顺序可能与提交不同(未知文本剔除/并发新增保尾):探测到差异即校正
        if (JSON.stringify(order) !== JSON.stringify(texts)) toast('收藏顺序已按服务端校正')
      })
      .catch((error) => toast(error && error.message ? error.message : String(error), { kind: 'error' }))
      .then(restartPromptPoll)
  }

  function endDrag(event) {
    const pointer = dragRef.current
    if (pointer === null || event.pointerId !== pointer.pointerId) return
    const { from, drop } = pointer
    // 在途响应按新代际作废,防旧快照在松手后覆盖乐观顺序
    stopRepull()
    detachDrag()
    const list = rawItemsRef.current
    if (!Array.isArray(list) || from < 0 || from >= list.length) {
      restartPromptPoll()
      return
    }
    const next = moveByInsert(list, from, drop)
    if (next === list) restartPromptPoll()
    else commitOrder(next)
  }

  function cancelDrag(event) {
    const pointer = dragRef.current
    if (pointer === null) return
    // 多指场景:其它指针的 pointercancel 不得取消当前拖动
    if (event && event.type === 'pointercancel' && event.pointerId !== pointer.pointerId) return
    stopRepull()
    detachDrag()
    restartPromptPoll()
  }

  // 页面切到后台:指针事件链可能断开,视为放弃拖动
  function onVisibilityChange() {
    if (document.hidden) cancelDrag()
  }

  // 键盘排序:手柄聚焦时 ↑/↓ 移动一位并落盘;边界停住(全局键盘层对此放行)
  // 位置按文本实时定位:连续按键在重渲染前复用旧行索引也不会移错条目
  function moveByKey(event, text) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    const list = rawItemsRef.current
    if (!Array.isArray(list) || list.length < 2) return
    const from = list.findIndex((item) => item.text === text)
    if (from < 0) return
    event.preventDefault()
    event.stopPropagation()
    const insert = keyboardInsert(event.key, from, list.length)
    if (insert < 0) return
    const next = moveByInsert(list, from, insert)
    if (next === list) return
    commitOrder(next)
  }

  // 应用一次响应:仅当范围未变时生效,防止快速切范围后迟到响应覆盖新范围。
  // 原始条目深度不变的重复响应不重置光标(轮询期间保持用户选位);
  // 落地后经当前搜索词过滤再呈现
  function applyResult(scopeIdx, result) {
    if (viewRef.current.scopeIndex !== scopeIdx) return
    // 拖动期间顺序由指针决定:迟到的轮询响应不得覆盖用户拖动结果
    if (dragRef.current !== null) return
    const prev = rawItemsRef.current
    if (prev !== null && JSON.stringify(prev) === JSON.stringify(result.inputs)) {
      syncView({ aligning: !result.aligned })
      setAligning(!result.aligned)
      return
    }
    rawItemsRef.current = result.inputs
    syncView({ aligning: !result.aligned })
    setAligning(!result.aligned)
    applyFilter(queryRef.current)
  }

  // 浮层打开期间固定节奏轮询当前范围:host 侧对齐/焦点对齐是异步的,
  // 数据可能晚于首次响应到达,一次性重拉预算耗尽后迟到的数据将永不出现
  // (实机验证实测:API 已就绪而浮层停在旧列表)。轮询开销为毫秒级缓存读;
  // 请求失败(含超时)也保持轮询,host 恢复后列表自愈,不假死
  // 代际令牌(F21):浮层每次打开/切换范围新开一代,旧代的定时链/迟到响应全部失效——
  // 修复"关闭再重开后旧代 timeout 复活叠加轮询链";代际存 ref 跨渲染保留,卸载清理
  // 推进代际后,在途 fetch 的迟到响应一并作废
  const scopeGenerationRef = useRef(0)
  // 轮询链定时器句柄:全链唯一;关闭浮层/卸载时清除
  const repullTimerRef = useRef(null)

  // 停链:代际前进 + 清待触发定时器;进行中的 fetch 迟到响应按代际丢弃
  function stopRepull() {
    scopeGenerationRef.current += 1
    if (repullTimerRef.current !== null) {
      clearTimeout(repullTimerRef.current)
      repullTimerRef.current = null
    }
  }

  function requestScope(scopeIdx) {
    const generation = scopeGenerationRef.current
    const scope = HISTORY_SCOPES[scopeIdx]
    // 手动重拉(收藏切换)与定时重拉共用入口:先作废旧定时器,响应后重排节奏
    if (repullTimerRef.current !== null) {
      clearTimeout(repullTimerRef.current)
      repullTimerRef.current = null
    }
    const scheduleNext = () => {
      if (generation !== scopeGenerationRef.current) return
      if (!viewRef.current.open || viewRef.current.scopeIndex !== scopeIdx) return
      if (repullTimerRef.current !== null) return
      repullTimerRef.current = setTimeout(() => {
        repullTimerRef.current = null
        if (generation !== scopeGenerationRef.current) return
        if (viewRef.current.open && viewRef.current.scopeIndex === scopeIdx) requestScope(scopeIdx)
      }, HISTORY_REPULL_MS)
    }
    fetchInputs(scope)
      .then((result) => {
        if (generation !== scopeGenerationRef.current) return
        applyResult(scopeIdx, result)
        // 成功即清错误态(F21):此前 loadError 只在打开时清,失败后成功永不恢复
        loadErrorRef.current = false
        setLoadError(false)
        scheduleNext()
      })
      .catch((error) => {
        if (generation !== scopeGenerationRef.current) return
        if (viewRef.current.scopeIndex !== scopeIdx) return
        // 拖动期间列表由指针决定,不得被失败响应清空
        if (dragRef.current !== null) {
          scheduleNext()
          return
        }
        rawItemsRef.current = []
        syncView({ items: [] })
        const firstFailure = !loadErrorRef.current
        loadErrorRef.current = true
        setLoadError(true)
        setItems([])
        // 持久失败只在错误态首次出现时提示,轮询重试不重复打扰
        if (firstFailure) toast(error && error.message ? error.message : String(error), { kind: 'error' })
        scheduleNext()
      })
  }

  function fill(text) {
    // 空文本条目不回填:setDraft('') 会清空用户当前草稿而无任何可见内容
    if (text === '') {
      syncView({ open: false })
      setOpen(false)
      return
    }
    inputActionsRef.current.setDraft(text)
    syncView({ open: false })
    setOpen(false)
  }

  function openPopup() {
    stopRepull()
    rawItemsRef.current = null
    queryRef.current = ''
    setQuery('')
    setScopeOpen(false)
    syncView({ open: true, items: null, cursor: -1, scopeIndex: HISTORY_SCOPE_DEFAULT, aligning: false })
    setOpen(true)
    setScopeIndex(HISTORY_SCOPE_DEFAULT)
    setCursor(-1)
    setAligning(false)
    loadErrorRef.current = false
    setLoadError(false)
    setItems(null)
    setEditing(false)
    refreshCollected()
    requestScope(HISTORY_SCOPE_DEFAULT)
  }

  // 范围切换共用落点:清过滤与选择态后拉取目标范围;同范围不动,切换即收起展开态
  function selectScope(next) {
    if (next === viewRef.current.scopeIndex) return
    // 切范围即作废旧范围的定时链与在途响应,新范围从新代际起步
    stopRepull()
    setScopeOpen(false)
    rawItemsRef.current = null
    queryRef.current = ''
    setQuery('')
    syncView({ scopeIndex: next, items: null, cursor: -1, aligning: false })
    setScopeIndex(next)
    setCursor(-1)
    setAligning(false)
    loadErrorRef.current = false
    setLoadError(false)
    setItems(null)
    setEditing(false)
    requestScope(next)
  }

  // ←/→ 相对切换:→ 向大(工作区/全局),← 返回收藏;边界停住
  function switchScope(delta) {
    const next = viewRef.current.scopeIndex + delta
    if (next < 0 || next >= HISTORY_SCOPES.length) return
    selectScope(next)
  }

  // 轮询链生命周期:关闭浮层即停链(open=false 时没有活动 cleanup,由 effect 体
  // 主动停);卸载无条件停链。卸载后 viewRef.open 仍为 true,不清理则定时链复活。
  // 拖动中的指针监听与滚动帧同生命周期:关浮层/卸载即摘除,防悬空回调
  useEffect(() => {
    if (!open) {
      detachDrag()
      stopRepull()
      return undefined
    }
    return () => {
      detachDrag()
      stopRepull()
    }
  }, [open])
  useEffect(() => stopRepull, [])

  // Alt+↑ 唤起浮层;浮层开 = 菜单模态,捕获阶段拦截导航键,先于 Lexical 光标移动。
  // 设置开关停用时监听器直接放行(读 ref,开关值挂载拉取后即时反映)
  useEffect(() => {
    function onKeyDown(event) {
      // 设置未决(读取中)不响应,与浮层/按钮同一口径:启用才生效
      if (enabledRef.current !== true) return
      const view = viewRef.current
      if (event.isComposing) return
      if (!view.open) {
        if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === 'ArrowUp'
          && isComposerInputFocused(document.activeElement)) {
          event.preventDefault()
          event.stopPropagation()
          openPopup()
        }
        return
      }
      // 编辑态输入(重命名/新增行)聚焦时导航键留给输入本身,仅保留 Esc 关闭;
      // 搜索框不豁免:过滤后 ↑/↓ 选中与 Enter 回填正是搜索态的主路径
      const root = rootRef.current
      const searchEl = root && root.querySelector('.cx-hist__search')
      const active = document.activeElement
      if (root && active && active !== searchEl && root.contains(active)
        && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
        if (event.key !== 'Escape') return
      }
      // 拖动手柄聚焦时 ↑/↓ 是排序指令,不由列表选择消费(边界由手柄自身拦停)
      if (root && active && active.classList && active.classList.contains('cx-hist__grip')
        && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) return
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault()
        event.stopPropagation()
        if (view.items === null || view.items.length === 0) return
        const delta = event.key === 'ArrowUp' ? -1 : 1
        const next = Math.min(Math.max(view.cursor + delta, 0), view.items.length - 1)
        syncView({ cursor: next })
        setCursor(next)
        return
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        // 搜索框聚焦时方向键留给光标移动,不切范围
        if (rootRef.current && rootRef.current.querySelector('.cx-hist__search') === document.activeElement) return
        event.preventDefault()
        event.stopPropagation()
        switchScope(event.key === 'ArrowLeft' ? -1 : 1)
        return
      }
      if (event.key === 'Enter') {
        // 焦点在浮层内按钮上时放行原生激活:按钮自己的 Enter 语义优先于列表回填
        // (编辑态「添加」按钮在列;残留 cursor 不得把添加偷换成回填)
        if (root && active && active.tagName === 'BUTTON' && root.contains(active)) return
        // 有选中条目即回填,搜索框聚焦同样成立(IME 组合已在函数头放行,
        // 搜索词过滤后 ↑/↓ 选中 → Enter 是搜索态的主要回填路径)
        if (view.items !== null && view.cursor >= 0 && view.cursor < view.items.length) {
          event.preventDefault()
          event.stopPropagation()
          fill(view.items[view.cursor].text)
        }
        return
      }
      if (event.key === 'Escape') {
        // 两级退出:搜索词非空先清搜索,再按才关闭;为空直接关闭(与现版一致)
        event.preventDefault()
        event.stopPropagation()
        if (queryRef.current.trim() !== '') {
          setQuery('')
          applyFilter('')
          return
        }
        syncView({ open: false })
        setOpen(false)
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [])

  // 选中行滚入可视区:键盘移动后高亮行保持在视野内
  useEffect(() => {
    if (!open || cursor < 0) return
    const row = rootRef.current && rootRef.current.querySelector('.cx-hist__row--on')
    if (row) row.scrollIntoView({ block: 'nearest' })
  }, [open, cursor, items])

  // 浮层外点击关闭(双写:漏写 viewRef 会让键盘层误判浮层仍开,吞掉输入框方向键)。
  // 注入按钮在本容器外,closest 守卫跳过:否则 mousedown 先关、click 再开,
  // 浮层开时点按钮等于常开,toggle 语义失效
  useEffect(() => {
    if (!open) return undefined
    function onPointerDown(event) {
      const target = event.target
      if (target && typeof target.closest === 'function' && target.closest('[' + HISTORY_BTN_FLAG + ']')) return
      if (rootRef.current && !rootRef.current.contains(target)) {
        syncView({ open: false })
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onPointerDown, true)
    return () => document.removeEventListener('mousedown', onPointerDown, true)
  }, [open])

  // 注入按钮点击:开→关,关→唤起;经 ref 接线,挂载一次的监听器恒读最新闭包
  function toggleFromButton() {
    if (viewRef.current.open) {
      syncView({ open: false })
      setOpen(false)
      return
    }
    openPopup()
  }
  const toggleRef = React.useRef(() => {})
  toggleRef.current = toggleFromButton

  // 输入框工具排按钮(设置开关):设置读到启用后扫描官方工具排注入(未决/停用一律
  // 不注入,默认隐藏);官方工具排随布局状态被 React 重建时经观察器补注,开关值
  // 异步到达(无 DOM 变更)经重扫对账。启停读 ref,停用/卸载按标记全量移除
  const buttonScanRef = React.useRef(null)
  useEffect(() => {
    let injectedButton = null
    function removeAll() {
      document.querySelectorAll('[' + HISTORY_BTN_FLAG + ']').forEach((button) => button.remove())
      injectedButton = null
    }
    function sync() {
      // 设置未决(null)与停用同处理:先不注入,读到启用才注入并补上,
      // 避免默认先注入再按设置移除造成的页面打开闪动
      if (enabledRef.current !== true || buttonEnabledRef.current !== true) {
        removeAll()
        return
      }
      // 已注入节点仍连接:官方工具排没有重建,无需再做全文档寻行
      if (injectedButton !== null && injectedButton.isConnected !== false) return
      const row = findToolsRow(document)
      if (row) injectedButton = ensureHistoryButton(document, row, () => toggleRef.current())
    }
    buttonScanRef.current = sync
    const unsubscribe = subscribeMutationScan(sync)
    sync()
    return () => {
      buttonScanRef.current = null
      unsubscribe()
      removeAll()
    }
  }, [])
  // 开关状态/浮层启停变化即时重扫(观察器只覆盖 DOM 变更,状态变化需主动对账)
  useEffect(() => {
    if (buttonScanRef.current) buttonScanRef.current()
  }, [historyEnabled, buttonEnabled])

  // 零高度锚点:平时不占任何界面空间,仅浮层打开时渲染;设置停用整体不渲染
  if (session === undefined || inputActions === undefined || historyEnabled === false) return null
  const promptsIdx = HISTORY_SCOPES.indexOf('prompts')
  const inPrompts = scopeIndex === promptsIdx
  // 拖动排序仅编辑态、且无搜索词时可用(过滤子集的相对顺序无全局意义)
  const canDrag = query.trim() === ''
  // 行悬停星标:非常用范围显示,已收藏实星(点击取消),未收藏空心(点击收藏);
  // stopPropagation 防止触发行回填
  const starButton = (item) => h('button', {
    className: 'cx-hist__star' + (collected.has(item.text) ? ' cx-hist__star--on' : ''),
    title: collected.has(item.text) ? '取消收藏' : '收藏',
    onClick: (event) => {
      event.stopPropagation()
      togglePrompt(item.text)
    },
  }, collected.has(item.text) ? '★' : '☆')
  const rowButton = (item, index) => h('button', {
    key: index + ':' + item.at,
    className: 'cx-hist__row' + (index === cursor ? ' cx-hist__row--on' : ''),
    onClick: item.text === '' ? undefined : () => fill(item.text),
  },
    item.attachmentCount > 0
      ? h('span', { className: 'cx-hist__attach', title: '带 ' + item.attachmentCount + ' 个附件' }, '附件×' + item.attachmentCount)
      : null,
    h('span', { className: 'cx-hist__text', title: item.text }, item.text === '' && item.attachmentCount > 0 ? '[附件]' : item.text),
    h('span', { className: 'cx-hist__time' }, fmtTime(item.at)),
    !inPrompts && item.text !== '' ? starButton(item) : null,
  )
  // 编辑态行:key 用文本而非索引——常用范围内文本唯一,过滤后索引漂移不再重建
  // 行节点(重建会让编辑中的 input 卸载,未保存的修改静默丢失)。
  // 拖动手柄在最左,拖动中源行淡化、插入位以 accent 线标在目标行上/下边
  // 有效插入位:落回原位或原位下一位都不改变顺序(见 moveByInsert),此时不画插入线
  const dropIndex = drag.from >= 0 && drag.drop !== drag.from && drag.drop !== drag.from + 1 ? drag.drop : -1
  const editRow = (item, index) => h('div', {
    key: item.text,
    className: 'cx-hist__editrow'
      + (drag.from === index ? ' cx-hist__editrow--drag' : '')
      + (dropIndex === index ? ' cx-hist__editrow--drop-before' : '')
      + (dropIndex === items.length && index === items.length - 1 ? ' cx-hist__editrow--drop-after' : ''),
  },
    canDrag ? gripHandle(item.text, index) : null,
    h('input', {
      className: 'cx-hist__editinput',
      defaultValue: item.text,
      title: item.text,
      onKeyDown: (event) => {
        // 组合输入确认候选不得触发改名提交
        if (event.key === 'Enter' && !event.isComposing) {
          event.preventDefault()
          renamePrompt(item.text, event.target.value.trim())
        }
      },
      onBlur: (event) => {
        const next = event.target.value.trim()
        if (next !== item.text) renamePrompt(item.text, next)
      },
    }),
    h('button', {
      className: 'cx-hist__del',
      title: '删除',
      onClick: () => togglePrompt(item.text),
    }, '×'),
  )
  const hitCount = query.trim() === '' ? null : (items === null ? 0 : items.length)
  return h('div', { className: 'cx-hist', ref: rootRef },
    open && h('div', { className: 'cx-hist__pop' },
      h('div', { className: 'cx-hist__hint' },
        h('span', { className: 'cx-hist__scopebar' },
          scopeOpen
            ? HISTORY_SCOPE_LABELS.map((label, idx) => h('button', {
                key: label,
                className: 'cx-hist__pill' + (idx === scopeIndex ? ' cx-hist__pill--on' : ''),
                title: idx === scopeIndex ? '收起' : '切换到' + label,
                onClick: () => (idx === scopeIndex ? setScopeOpen(false) : selectScope(idx)),
              }, label))
            : h('button', {
                className: 'cx-hist__pill cx-hist__pill--on',
                title: '点击选择范围',
                onClick: () => setScopeOpen(true),
              }, HISTORY_SCOPE_LABELS[scopeIndex] + ' ▾'),
        ),
        inPrompts
          ? h('button', {
              className: 'cx-hist__editbtn',
              onClick: () => setEditing(!editing),
            }, editing ? '完成' : '编辑')
          : null,
        h('input', {
          className: 'cx-hist__search',
          placeholder: '搜索历史输入',
          value: query,
          onChange: (event) => {
            const next = event.target.value
            setQuery(next)
            if (!composingRef.current) applyFilter(next)
          },
          onCompositionStart: () => { composingRef.current = true },
          onCompositionEnd: (event) => {
            composingRef.current = false
            applyFilter(event.target.value)
          },
        }),
        hitCount !== null ? h('span', { className: 'cx-hist__count' }, String(hitCount)) : null,
        h('span', { className: 'cx-hist__keys' }, '↑/↓ 选择 · ←/→ 切换范围 · Enter 填入 · Esc 关闭')),
      aligning && h('div', { className: 'cx-hist__banner' }, '首次对齐历史中,可能需要稍等'),
      items === null
        ? h('div', { className: 'cx-hist__empty' }, '正在读取历史输入…')
        : editing && inPrompts
          ? h('div', { className: 'cx-hist__editwrap' },
              items.length === 0
                ? h('div', { className: 'cx-hist__empty' }, '还没有常用提示词,可从历史行悬停收藏,或在下方添加')
                : h('div', { className: 'cx-hist__list' }, items.map(editRow)),
              h('div', { className: 'cx-hist__addrow' },
                h('input', {
                  className: 'cx-hist__editinput',
                  placeholder: '输入常用提示词',
                  ref: addInputRef,
                  onKeyDown: (event) => {
                    if (event.key === 'Enter' && !event.isComposing) {
                      event.preventDefault()
                      submitAddPrompt()
                    }
                  },
                }),
                h('button', {
                  className: 'cx-hist__addbtn',
                  type: 'button',
                  title: '添加到常用',
                  // 按下保持输入框焦点:移动端虚拟键盘不收起,添加后可连续输入
                  onMouseDown: (event) => event.preventDefault(),
                  onClick: submitAddPrompt,
                }, '添加'),
              ),
            )
          : items.length === 0
            ? h('div', { className: 'cx-hist__empty' }, loadError
              ? '历史输入加载失败,可关闭后重试'
              : (query.trim() !== '' ? '无匹配' : (inPrompts ? '还没有常用提示词' : '该范围内还没有历史输入')))
            : h('div', { className: 'cx-hist__list' }, items.map(rowButton)),
    ),
  )
}

// 插话撤回投影:未应用插话驻留会话 inbox 的 next-step 队列(dsh 0.2.0 语义,经
// 会话绑定面 inbox 投影读取);仅 user 来源且有 id 的插话可撤回。文本块拼为草稿,
// 图片/文件块登记为待恢复附件(点击时经 restoreSteerAttachments 重建为输入框草稿)
function steerRowsOfInbox(messages) {
  const rows = Array.isArray(messages) ? messages : []
  return rows
    .filter((item) => item && item.id !== undefined && item.source && item.source.kind === 'user')
    .map(steerRowOfMessage)
}

// 附件块白名单:只认宿主消息块里的图片/文件引用,其余非文本块(工具、推理等)
// 不属于用户可恢复附件,忽略即可,不能因此拒绝撤回
function steerAttachmentsOfBlocks(blocks) {
  const attachments = []
  for (const block of blocks) {
    if (!block) continue
    if (block.type === 'image' && block.attachment) attachments.push({ kind: 'image', attachment: block.attachment })
    if (block.type === 'file' && block.attachment) attachments.push({ kind: 'file', attachment: block.attachment })
  }
  return attachments
}

function steerRowOfMessage(item) {
  const blocks = Array.isArray(item.content) ? item.content : []
  const text = blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
  return {
    id: item.id,
    text,
    preview: text.slice(0, STEER_PREVIEW_MAX),
    attachments: steerAttachmentsOfBlocks(blocks),
  }
}

// 撤回失败文案:queue-item-not-found = 消息已被 step 边界 claim(应用),无法撤回;
// 其余透传宿主错误消息
function withdrawFailureText(result) {
  const error = result && result.error
  if (error && error.code === 'session/queue-item-not-found') return '插话已被应用,无法撤回'
  return '撤回失败: ' + ((error && error.message) || '未知错误')
}

// 附件恢复:把队列行里的 durable 附件引用重新注册为输入框草稿附件。图片字节走
// 会话绑定面 readAttachment,文件字节走 host 读附件路由;两者都还原为浏览器 File,
// 交给 conversation.createDrafts 注册并由 inputActions.addAttachments 挂到输入框。
// 单个附件失败不阻断其余附件,返回失败清单供调用方提示(撤回本体已成功)
async function restoreSteerAttachments(attachments, actions) {
  if (typeof actions.readAttachmentFile !== 'function' || typeof actions.createDrafts !== 'function') {
    return { failed: attachments.slice() }
  }
  // 并行读取:单个附件超时(60s)不叠加;allSettled 保持单附件失败隔离
  const settled = await Promise.allSettled(
    attachments.map((item) => Promise.resolve().then(() => actions.readAttachmentFile(item))),
  )
  const files = []
  const failed = []
  settled.forEach((result, index) => {
    if (result.status === 'fulfilled' && result.value) {
      files.push(result.value)
      return
    }
    failed.push(attachments[index])
    if (result.status === 'rejected') console.warn('[context-manager] 附件读取失败', result.reason)
  })
  if (files.length === 0) return { failed }
  let drafts
  try {
    drafts = actions.createDrafts(files)
    const added = actions.addAttachments(drafts.map((draft) => draft.id))
    if (added === false) {
      if (typeof actions.releaseDrafts === 'function') actions.releaseDrafts(drafts)
      return { failed: attachments.slice() }
    }
  } catch (error) {
    if (drafts && typeof actions.releaseDrafts === 'function') actions.releaseDrafts(drafts)
    return { failed: attachments.slice() }
  }
  return { failed }
}

// 撤回动作:先宿主移除(inbox next-step 摘除,未应用即消失),成功才回填草稿,
// 顺序保证「移除失败绝不覆盖输入框」;附件在草稿回填后恢复,恢复失败只提示,
// 不把已成功的撤回判为失败。actions 注入便于测试与组件解耦
async function withdrawSteer(row, actions) {
  let result
  try {
    result = await actions.updateQueue(row.id, { kind: 'remove' })
  } catch (error) {
    actions.notify('撤回失败: ' + String(error && error.message || error), { kind: 'error' })
    return false
  }
  if (!(result && result.ok)) {
    actions.notify(withdrawFailureText(result), { kind: 'error' })
    return false
  }
  if (row.text !== '') {
    try {
      actions.setDraft(row.text)
    } catch (error) {
      // 摘除已成功,草稿回填失败(会话切换等竞态)时文本必须可达:通知兜底展示原文
      actions.notify('草稿回填失败,原文: ' + row.text, { kind: 'error' })
      return false
    }
  }
  const attachments = Array.isArray(row.attachments) ? row.attachments : []
  let restore = null
  if (attachments.length > 0) {
    try {
      restore = typeof actions.restoreAttachments === 'function'
        ? await actions.restoreAttachments(attachments)
        : { failed: attachments.slice() }
    } catch (error) {
      restore = { failed: attachments.slice() }
    }
  }
  if (restore && restore.failed.length > 0) {
    const prefix = row.text === '' ? '已撤回;' : '已撤回,文本已回填;'
    actions.notify(prefix + restore.failed.length + ' 个附件恢复失败,请重新添加', { kind: 'error' })
    return true
  }
  actions.notify('已撤回到输入框')
  return true
}

// 图片附件缺省文件名:按介质类型给后缀,避免 File 名为空时输入框显示空白
const IMAGE_FILE_EXTENSIONS = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

function steerAttachmentFileName(attachment) {
  if (attachment && typeof attachment.name === 'string' && attachment.name !== '') return attachment.name
  const extension = (attachment && IMAGE_FILE_EXTENSIONS[attachment.mediaType]) || 'png'
  return 'image.' + extension
}

// 撤回图标 svg(undo 弯箭头):DOM 形态(注入按钮走 DOM 路径,与 forkSvg 同构),
// stroke 继承按钮色,尺寸 width/height 与官方操作排图标一致
function steerRecallSvg() {
  const namespace = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(namespace, 'svg')
  svg.setAttribute('width', '16')
  svg.setAttribute('height', '16')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  svg.setAttribute('aria-hidden', 'true')
  const strokePath = (d) => {
    const path = document.createElementNS(namespace, 'path')
    path.setAttribute('d', d)
    path.setAttribute('stroke', 'currentColor')
    path.setAttribute('stroke-width', '1.5')
    path.setAttribute('stroke-linecap', 'round')
    path.setAttribute('stroke-linejoin', 'round')
    svg.appendChild(path)
  }
  strokePath('M3 6.5h6.5a3.5 3.5 0 0 1 0 7H6')
  strokePath('M6 3.5 3 6.5l3 3')
  return svg
}

// fork 图标 svg:与官方分支按钮(IconBranchOutline16)同源,fill 细路径形态;
// path 数据采自官方运行时 DOM,官方图标升级时需同步
function forkSvg() {
  const namespace = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(namespace, 'svg')
  svg.setAttribute('width', '16')
  svg.setAttribute('height', '16')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(namespace, 'path')
  path.setAttribute('fill-rule', 'evenodd')
  path.setAttribute('clip-rule', 'evenodd')
  path.setAttribute('fill', 'currentColor')
  path.setAttribute('d', 'M13.0762 1.37207C14.0846 1.37228 14.9021 2.19077 14.9023 3.19922C14.9022 4.20772 14.0847 5.02518 13.0762 5.02539C12.2967 5.02539 11.6325 4.53691 11.3701 3.84961H4.35547C4.79397 4.26458 5.15861 4.7644 5.41699 5.33496L7.10645 9.06738C7.88526 10.7875 9.55104 11.9228 11.4189 12.0371C11.7085 11.4109 12.3411 10.9756 13.0762 10.9756C14.0843 10.9759 14.9023 11.7936 14.9023 12.8018C14.9023 13.81 14.0843 14.6277 13.0762 14.6279C12.2534 14.6279 11.5574 14.0832 11.3291 13.335C8.9868 13.1879 6.89981 11.7612 5.92285 9.60352L4.23242 5.87109C3.67503 4.64033 2.44878 3.84961 1.09766 3.84961V2.54883C1.10665 2.54883 1.11601 2.54975 1.125 2.5498L11.3701 2.54883C11.6326 1.86151 12.2969 1.37207 13.0762 1.37207ZM13.0762 12.2764C12.7858 12.2764 12.5508 12.5114 12.5508 12.8018C12.5508 13.0921 12.7858 13.3281 13.0762 13.3281C13.3664 13.3279 13.6025 13.092 13.6025 12.8018C13.6025 12.5115 13.3664 12.2766 13.0762 12.2764ZM13.0762 2.67285C12.7855 2.67285 12.55 2.90861 12.5498 3.19922C12.5499 3.48987 12.7855 3.72559 13.0762 3.72559C13.3667 3.72538 13.6024 3.48975 13.6025 3.19922C13.6023 2.90874 13.3666 2.67306 13.0762 2.67285Z')
  svg.appendChild(path)
  return svg
}

// fork 注入按钮标记:识别自家节点与官方按钮,防止重复注入与误删官方节点
const FORK_BTN_FLAG = 'data-cx-fork'
// 撤回注入按钮标记:语义同 FORK_BTN_FLAG,作用于 steering 气泡操作排
const STEER_BTN_FLAG = 'data-cx-steer-recall'
// 宿主消息气泡操作图标排的 CSS module 类名后缀(哈希前缀随构建漂移,后缀稳定),
// fork 注入按它定位官方按钮排
const BUBBLE_ACTIONS_SUFFIX = '[class$="_actions"]'
// 气泡 node-key 的 messageId 提取:形如 {seq}:input-message{messageId},
// 后缀与 inbox next-step 投影行 id 同源(官方两侧同用 String(event.data.id))
const STEER_NODE_KEY_RE = /input-message(.+)$/
// 气泡 node-key 属性名(与 TURN_ATTR/FLOW_KIND_ATTR 同族的官方流标记)
const NODE_KEY_ATTR = 'data-chat-node-key'
// 宿主插话气泡标记(0.2.1-rc.2 源码形态,ChatFlow.pendingInputs):
// 发送会话内投影行被本地 submission 替换渲染,气泡 = data-pending-steering +
// data-submission-echo 双标记;切会话回来/刷新(本地 state 清空)渲染纯
// data-pending-steering 单标记。pending 顺序对齐覆盖两种形态,行存在性检查
// 天然保证 Host 未确认(无行)不注入
const STEER_PENDING_ATTR = 'data-pending-steering'
// 宿主 inbox 投影:未应用插话驻留的队列键(dsh 0.2.0 语义)
const INBOX_STEER_KEY = 'inbox'
const INBOX_STEER_QUEUE = 'next-step'
const STEER_PREVIEW_MAX = 40
// 消息节点的轮号标记(fork 锚点输入)
const TURN_ATTR = 'data-chat-turn'
// 官方消息流气泡的语义类型标记:user=用户输入气泡(turn-tail=官方轮尾,官方分支按钮驻留处)
const FLOW_KIND_ATTR = 'data-chat-flow-kind'
// fork 锚点分页:首屏只取最近一页覆盖近轮,更早的轮由扫描发现缺失时按需回溯,
// 不再一次性拉 2000 条消息(工具密集会话可达十几 MB)
const FORK_PAGE_MAX_MESSAGES = 100
// 单次回溯的页数由扫描驱动逐页推进,这里只限制会话级总页数,避免病态会话无限翻页
const FORK_PAGE_LIMIT = 40

// 重试草稿通道:分叉成功后子会话尚未挂载,原输入先按子会话 id 暂存,
// 子会话的 dock 挂载(inputActions 就绪)时消费回填并清除
const pendingForkDrafts = new Map()
// 已消费会话:effect 依赖(inputActions 身份)变化会重跑,重跑时草稿已被 delete,
// 若不做标记会落入「无草稿」路径并对输入框产生二次写入(空写即清空)
const consumedForkDrafts = new Set()
// 草稿消费重查:覆盖 open 切换期间「挂载先于登记」的窗口(单次即可,上限留裕量)
const FORK_DRAFT_POLL_MS = 400
const FORK_DRAFT_POLLS = 3

// 取 follow 开场帧(最近一页事件快照,自带 seq)后立即断开:
// for-await break 触发 iterator.return,流即关闭,不消费 live 帧
async function followOpening(remote, sessionId) {
  const frames = remote.follow({ address: { kind: 'session', sessionId }, maxMessages: FORK_PAGE_MAX_MESSAGES })
  for await (const frame of frames) {
    if (frame && frame.type === 'snapshot') return Array.isArray(frame.records) ? frame.records : []
    return []
  }
  return []
}

// 取更早一页锚点记录:unary page 返回 Result 包裹,失败按异常上抛由调用侧降级
async function readOlderAnchors(remote, sessionId, beforeSeq) {
  if (typeof remote.page !== 'function') throw new Error('宿主不支持 history 分页')
  const result = await remote.page({ address: { kind: 'session', sessionId }, beforeSeq, maxMessages: FORK_PAGE_MAX_MESSAGES })
  if (result === null || typeof result !== 'object' || result.ok !== true) {
    const error = result && result.error
    throw new Error(error ? `${error.code ?? 'gateway/internal'}: ${error.message ?? 'fork 锚点分页失败'}` : 'fork 锚点分页失败')
  }
  const records = result.value && result.value.records
  return Array.isArray(records) ? records : []
}

function firstEventSeq(records) {
  for (const record of records) {
    const seq = record && record.event && record.event.seq
    if (typeof seq === 'number') return seq
  }
  return undefined
}

function lastEventSeq(records) {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const seq = records[index] && records[index].event && records[index].event.seq
    if (typeof seq === 'number') return seq
  }
  return undefined
}

// 前向快照与历史页合并:按事件 seq 去重(新快照覆盖同 seq 旧记录),保持升序
function mergeAnchorRecords(existing, incoming) {
  const bySeq = new Map()
  const extras = []
  for (const record of existing) {
    const seq = record && record.event ? record.event.seq : undefined
    if (typeof seq !== 'number') {
      extras.push(record)
      continue
    }
    bySeq.set(seq, record)
  }
  for (const record of incoming) {
    const seq = record && record.event ? record.event.seq : undefined
    if (typeof seq !== 'number') {
      extras.push(record)
      continue
    }
    bySeq.set(seq, record)
  }
  return Array.from(bySeq.keys())
    .sort((left, right) => left - right)
    .map((seq) => bySeq.get(seq))
    .concat(extras)
}

// 同一缺失轮的前向补拉上限:流式期间 DOM 每帧都可能报同一缺失轮,不能按帧补拉
const FORK_FORWARD_RETRY_LIMIT = 2
// 宿主轮号从 1 起(agent loop 每轮 turn = 上一轮 + 1):首轮无更早的 turn/end,
// 分叉边界不可表达。首轮气泡必须在补拉分支之前短路——否则每次 DOM 变异都会
// 为它翻一页更早锚点,40 页预算耗尽后真正需要的更早页反而补不到
const FIRST_CHAT_TURN = 1
// 会话级加载器缓存上限:切走会话不淘汰会按会话数无界增长(每会话最多 40 页记录)
const FORK_ANCHOR_LOADER_MAX = 16

// 会话级锚点加载器:首次取最近一页;向更早用 beforeSeq 分页;缺失轮号大于已知
// 最大轮号时重新 followOpening 前向补快照(挂载后新增轮只出现在新快照里)。
// 同一缺失轮最多补拉 K 次,且仅在事件游标推进后重试。
function createTurnAnchorLoader(remote, sessionId) {
  const state = {
    records: [],
    beforeSeq: undefined,
    lastSeq: undefined,
    exhausted: false,
    pages: 0,
    forwardTurn: undefined,
    forwardAttempts: 0,
    forwardLastSeq: undefined,
  }
  async function loadForward(turn) {
    if (state.forwardTurn !== turn) {
      state.forwardTurn = turn
      state.forwardAttempts = 0
      state.forwardLastSeq = state.lastSeq
    }
    if (state.forwardAttempts >= FORK_FORWARD_RETRY_LIMIT) return state.records
    // 上次补拉后事件游标未推进:快照内容不可能变化,不重复请求
    if (state.forwardAttempts > 0 && state.lastSeq === state.forwardLastSeq) return state.records
    state.forwardAttempts += 1
    const incoming = await followOpening(remote, sessionId)
    if (incoming.length > 0) {
      state.records = mergeAnchorRecords(state.records, incoming)
      state.beforeSeq = firstEventSeq(state.records)
      state.lastSeq = lastEventSeq(state.records)
    }
    return state.records
  }
  return async function load(options = {}) {
    if (options && options.forward === true) return loadForward(options.turn)
    if (state.pages === 0) {
      // pages 只在快照成功后推进:首拉失败保持 0,下次重试仍是首拉方向
      const records = await followOpening(remote, sessionId)
      state.records = records
      state.pages = 1
      state.beforeSeq = firstEventSeq(records)
      state.lastSeq = lastEventSeq(records)
      if (records.length === 0 || state.beforeSeq === undefined) state.exhausted = true
      return state.records
    }
    if (state.exhausted || state.pages >= FORK_PAGE_LIMIT) return state.records
    const older = await readOlderAnchors(remote, sessionId, state.beforeSeq)
    state.pages += 1
    if (older.length === 0) {
      state.exhausted = true
      return state.records
    }
    state.records = older.concat(state.records)
    state.beforeSeq = firstEventSeq(older) ?? state.beforeSeq
    return state.records
  }
}

// 按会话复用加载器:inject 回调每次渲染都会新建 props,状态必须跨渲染保留;
// LRU 上限防会话数量无界积累
const forkAnchorLoaders = new Map()

function forkAnchorLoaderFor(remote, sessionId) {
  const cached = forkAnchorLoaders.get(sessionId)
  if (cached !== undefined && cached.remote === remote) {
    forkAnchorLoaders.delete(sessionId)
    forkAnchorLoaders.set(sessionId, cached)
    return cached.load
  }
  const load = createTurnAnchorLoader(remote, sessionId)
  forkAnchorLoaders.set(sessionId, { remote, load })
  while (forkAnchorLoaders.size > FORK_ANCHOR_LOADER_MAX) {
    forkAnchorLoaders.delete(forkAnchorLoaders.keys().next().value)
  }
  return load
}

// 轮号映射结构签名:loadTurnEnds 每次新建 Map,引用比较恒假,补拉基线必须比内容。
// 按轮号升序取 seq/text/open,缺失字段归一为 null,JSON 保序即稳定签名
function turnEndsSignature(map) {
  const summary = []
  for (const turn of Array.from(map.keys()).sort((left, right) => left - right)) {
    const entry = map.get(turn) || {}
    summary.push([turn, entry.seq ?? null, entry.text ?? null, entry.open === true])
  }
  return JSON.stringify(summary)
}

// 插话撤回:未应用插话气泡(消息流 steering 项,永久驻留)的操作排注入撤回图标,
// 与 fork 注入同机制。显隐由 inbox 投影行集驱动(行在=未应用):scan 时行在注入、
// 行不在摘除,投影订阅驱动重扫,应用后按钮即时消失;点击与投影更新之间的竞态窗口
// 由「行不在降级提示 / remove 失败提示」兜底(旧'行消失即摘按钮'的实时性由订阅保证)。
function SteerRecallDock({ useSession, inputActions, updateQueue, inboxFace, createDrafts, releaseDrafts, readAttachmentFile }) {
  const queueMutable = useSession((state) => state.subagent === null || state.subagent.address.mode === 'continuable')
  // 启停开关(设置页):挂载拉取一次,停用即移除已注入按钮并不再注入;失败按启用兜底
  const [enabled, setEnabled] = useState(true)
  useEffect(() => {
    api(STEER_ENABLED_URL)
      .then((payload) => setEnabled(payload ? payload.enabled !== false : true))
      .catch(() => {})
  }, [])
  // 条件 return 之前同步全部依赖:scan 门控与点击处理器都要看到最新值(会话切换
  // 后旧 face 的快照不得继续服务新 DOM,与 ForkDock 的 ref 同步纪律同构)
  const depsRef = useRef(null)
  const enabledRef = useRef(true)
  depsRef.current = {
    queueMutable, inputActions, updateQueue, inboxFace, createDrafts, releaseDrafts, readAttachmentFile,
  }
  enabledRef.current = enabled
  useEffect(() => {
    function removeAll() {
      document.querySelectorAll('[' + STEER_BTN_FLAG + ']').forEach((button) => button.remove())
    }
    function scan() {
      if (!enabledRef.current) {
        removeAll()
        return
      }
      const deps = depsRef.current
      if (!deps || !deps.queueMutable || !deps.inboxFace || typeof deps.inboxFace.getSnapshot !== 'function') {
        // 锁定态(subagent prompt)与停用同构:无可撤语义,残留图标一律摘除
        // (解锁时宿主输入区复挂触发 mutation → scan 重注入,收敛无死角)
        removeAll()
        return
      }
      const snapshot = deps.inboxFace.getSnapshot()
      const rows = steerRowsOfInbox(snapshot && snapshot[INBOX_STEER_QUEUE])
      const rowsById = new Map(rows.map((item) => [String(item.id), item]))
      const injectRecall = (bubble) => {
        const actionsRow = bubble.querySelector(BUBBLE_ACTIONS_SUFFIX)
        if (!actionsRow) return
        const official = actionsRow.querySelector('button:not([' + STEER_BTN_FLAG + '])')
        if (!official) return
        const button = document.createElement('button')
        button.type = 'button'
        button.setAttribute(STEER_BTN_FLAG, '')
        // 克隆官方按钮类名:尺寸/hover/悬停显隐(reveal)全部原生
        button.className = official.className
        button.title = '撤回该插话:原文填回输入框重新编辑;插话被应用后无法撤回'
        button.addEventListener('click', () => {
          // 与 scan 同款依赖守卫:渲染停用后残留按钮的点击不得继续(face 为 null
          // 会 TypeError,queueMutable=false 时 updateQueue/回填目标均不可用);
          // 行归属点击时实时重读——React 复用气泡 DOM 更新 node-key/序列后,
          // 注入瞬间固化的行会指向已不在此气泡的消息
          const current = depsRef.current
          if (!current || !current.queueMutable || !current.inboxFace || typeof current.inboxFace.getSnapshot !== 'function') return
          const node = button.closest('[' + FLOW_KIND_ATTR + '="steering"], [' + STEER_PENDING_ATTR + ']')
          if (!node) return
          const currentSnapshot = current.inboxFace.getSnapshot()
          const currentRows = steerRowsOfInbox(currentSnapshot && currentSnapshot[INBOX_STEER_QUEUE])
          // 点击重读行:durable 按 messageId;pending(含双标记 echo 形态)按文档序对齐(与 scan 同构)
          const nodeMatch = STEER_NODE_KEY_RE.exec(node.getAttribute(NODE_KEY_ATTR) || '')
          let currentRow = null
          if (nodeMatch) {
            currentRow = currentRows.find((item) => String(item.id) === nodeMatch[1]) || null
          } else if (node.hasAttribute(STEER_PENDING_ATTR)) {
            const pendingList = Array.prototype.slice.call(
              document.querySelectorAll('[' + STEER_PENDING_ATTR + ']'),
            )
            const seq = pendingList.indexOf(node)
            currentRow = seq >= 0 ? (currentRows[seq] || null) : null
          }
          if (!currentRow) {
            toast('插话已被应用,无法撤回', { kind: 'error' })
            return
          }
          button.disabled = true
          void withdrawSteer(currentRow, {
            updateQueue: current.updateQueue,
            setDraft: current.inputActions.setDraft,
            notify: toast,
            restoreAttachments: (attachments) => restoreSteerAttachments(attachments, {
              readAttachmentFile: current.readAttachmentFile,
              createDrafts: current.createDrafts,
              addAttachments: current.inputActions.addAttachments,
              releaseDrafts: current.releaseDrafts,
            }),
          })
            .finally(() => { button.disabled = false })
        })
        button.appendChild(steerRecallSvg())
        actionsRow.appendChild(button)
      }
      // durable:flow wrapper 带 node-key,按 messageId 匹配投影行
      document.querySelectorAll('[' + FLOW_KIND_ATTR + '="steering"]').forEach((bubble) => {
        const existing = bubble.querySelector('[' + STEER_BTN_FLAG + ']')
        const match = STEER_NODE_KEY_RE.exec(bubble.getAttribute(NODE_KEY_ATTR) || '')
        const row = match ? rowsById.get(match[1]) : null
        if (!row) {
          if (existing) existing.remove()
          return
        }
        if (existing) return
        injectRecall(bubble)
      })
      // pending:带 data-pending-steering 的气泡(发送会话内双标记 echo 形态 +
      // 切会话回来的纯 pending 形态)与 next-step user 行同源保序渲染(宿主
      // pendingInputs 即 next-step user 行 flatMap,本地 submission 仅替换同序
      // 行不改序),按文档序与投影序一一配对;渲染文本不参与匹配(Markdown 插话
      // 的 textContent 与原文必不一致);无行排尾(Host 未确认)由行存在性检查
      // 天然不注入
      const pendingList = Array.prototype.slice.call(
        document.querySelectorAll('[' + STEER_PENDING_ATTR + ']'),
      )
      pendingList.forEach((bubble, index) => {
        const existing = bubble.querySelector('[' + STEER_BTN_FLAG + ']')
        const row = rows[index] || null
        if (!row) {
          if (existing) existing.remove()
          return
        }
        if (existing && existing.isConnected !== false) return
        if (existing) existing.remove()
        injectRecall(bubble)
      })
    }
    const scanRef = { current: scan }
    const unsubscribeScan = subscribeMutationScan(scan)
    // 投影订阅:应用/撤回改变 next-step 行集时重扫,按钮显隐不依赖气泡 DOM 变化
    const face = depsRef.current && depsRef.current.inboxFace
    const unsubscribe = face && typeof face.subscribe === 'function'
      ? face.subscribe(() => { if (scanRef.current) scanRef.current() })
      : null
    scan()
    return () => {
      scanRef.current = null
      if (typeof unsubscribe === 'function') unsubscribe()
      unsubscribeScan()
      removeAll()
    }
  }, [enabled, inboxFace])
  if (inputActions === undefined || updateQueue === undefined || inboxFace === undefined) return null
  if (!enabled || !queueMutable) return null
  return h('div', { className: 'cx-steer-host' })
}

// 对话 fork:重写式分叉——从消息气泡处分叉到该轮之前(该轮不带入子会话消息流),
// 该轮用户输入回填子会话输入框供编辑重发(与插话撤回同构,作用于 fork 场景,不动原会话)。
// 锚点通道:消息气泡 DOM 携带官方轮号标记 data-chat-turn,轮号 → { 结束 seq, 首问文本 }
// 映射经 remote.session.follow 开场帧一次拉取(点分门控,旧宿主缺失即整体不注册);
// 轮号无映射 = 该轮未完成,首问无文本(纯图等)= 无法重试,均不注入;
// 首轮无前锚(宿主 fork 边界必须落在 turn/end 上,复制零事件不可表达),也不注入。
// 分叉动作经宿主 sessions 服务面 fork+open(与官方 chat 同构),成功 toast 并切换
function ForkDockWithBootstrap({ session, inputActions, useInput, forkSession, cancelSession, submitPrompt, loadTurnEnds }) {
  // 依赖键 = 会话 id:session 快照身份随每次投影更新漂移,不能作 effect 依赖;
  // loadTurnEnds 闭包身份同样不稳定,经 ref 取用
  const sessionId = session && session.sessionId
  // 子会话没有可用的 fork 锚点:宿主 follow/page 对 kind:'session' 的子会话地址
  // 抛 session/agent-busy,注入按钮只会落 console.warn 且永不可点
  const isSubagentSession = Boolean(session && session.subagent)
  const loadRef = useRef(loadTurnEnds)
  loadRef.current = loadTurnEnds
  // 自动重发通道:宿主 prompt 调用经 apply 闭包注入(与 forkSession 同构),ref 取用
  const submitRef = useRef(null)
  submitRef.current = submitPrompt
  const [turnEnds, setTurnEnds] = useState(null)
  // 映射基线:重拉结果与基线比对,相同则不 setState——setState 会触发重渲染并再次
  // 触发扫描,新轮在映射中缺失时形成 拉取→setState→扫描→拉取 的无限循环
  const turnEndsRef = useRef(null)
  // 会话代际:在途补拉的写回必须同时匹配 sessionId 与代际,切会话/卸载后的迟到响应
  // 直接丢弃(轮号跨会话重叠,旧 seq 写回会让分叉锚点错位);门控随代际复位
  const generationRef = useRef(0)
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  // 映射属于哪个会话:新会话渲染首帧旧 state 尚未清空时不得服务新 DOM
  const turnEndsSessionRef = useRef(undefined)
  const currentTurnEnds = turnEnds !== null && turnEndsSessionRef.current === sessionId ? turnEnds : null
  turnEndsSessionRef.current = sessionId
  turnEndsRef.current = currentTurnEnds
  // 在途门控:共享变异观察器在流式输出期间高频触发,无门控会造成请求风暴
  const refreshPendingRef = useRef(false)
  // 重拉入口装配到 ref 供扫描调用:新轮 turn/end 落在拉取窗口之后时映射里没有该轮,
  // 注入资格判空即跳过,按钮永不出现(实测:必须刷新页面才恢复)。门控保证同时在途
  // 最多一次;结果与基线相同则不 setState(但快照本身已经重新拉取)
  const refreshRef = useRef(null)
  refreshRef.current = (options) => {
    if (refreshPendingRef.current) return
    const generation = generationRef.current
    const requestSessionId = sessionId
    refreshPendingRef.current = true
    Promise.resolve(loadRef.current(options))
      .then((map) => {
        if (generation !== generationRef.current || requestSessionId !== sessionIdRef.current) return
        refreshPendingRef.current = false
        // 同内容签名只抑制 setState:否则 setState→扫描→补拉形成无界循环
        if (turnEndsRef.current !== null
          && turnEndsSignature(turnEndsRef.current) === turnEndsSignature(map)) return
        turnEndsRef.current = map
        setTurnEnds(map)
      })
      .catch(() => {
        if (generation !== generationRef.current || requestSessionId !== sessionIdRef.current) return
        refreshPendingRef.current = false
      })
  }
  useEffect(() => {
    if (sessionId === undefined || isSubagentSession) return undefined
    let disposed = false
    generationRef.current += 1
    refreshPendingRef.current = false
    // 拉取前置空:会话切换后旧会话的映射不得继续服务新会话——轮号跨会话重叠,
    // 旧 seq 会让分叉锚点错位;置空期间 ForkDock 以 null 短路,不注入按钮
    setTurnEnds(null)
    turnEndsRef.current = null
    loadRef.current()
      .then((map) => {
        if (disposed || sessionIdRef.current !== sessionId) return
        turnEndsRef.current = map
        setTurnEnds(map)
      })
      .catch((error) => {
        // 映射拉取失败(网络/宿主繁忙):fork 无锚点可用,保持禁用不注入;
        // 刷新页面重试,不做自动重试风暴
        console.warn('[context-manager] fork 轮号映射拉取失败', error)
      })
    return () => {
      disposed = true
      generationRef.current += 1
      refreshPendingRef.current = false
    }
  }, [sessionId, isSubagentSession])
  // 重试草稿消费:open 切到子会话后本 dock 随之挂载,inputActions 绑定子会话,
  // 暂存文本此刻回填;消费即清除。open 失败时暂存保留,用户手动打开子会话仍兑现。
  // 宿主 open 可能先于点击处登记草稿完成子会话 dock 挂载(实测 ~400ms 切换),
  // 挂载时草稿未到即空跑一次且依赖不再变化——安排有限次延迟重查兜底。
  // 自动重发(开关开):草稿带 autoSubmit 标记,setDraft 后经 remote.session.prompt
  // 立即提交原文(重生成语义);prompt 失败仅 toast——文本已在输入框,可手动发送
  const [draftPollTick, setDraftPollTick] = useState(0)
  // 回填前探测输入框当前草稿:宿主输入快照(useInput)只在快照面可用,
  // 缺失时按空草稿处理(旧宿主降级为原行为)
  const liveDraft = typeof useInput === 'function' ? useInput((state) => state.draft) : ''
  const liveDraftRef = useRef('')
  liveDraftRef.current = typeof liveDraft === 'string' ? liveDraft : ''
  useEffect(() => {
    if (sessionId === undefined || !inputActions || typeof inputActions.setDraft !== 'function') return undefined
    if (consumedForkDrafts.has(sessionId)) return undefined
    const draft = pendingForkDrafts.get(sessionId)
    if (draft === undefined) {
      if (draftPollTick >= FORK_DRAFT_POLLS) return undefined
      const timer = setTimeout(() => setDraftPollTick(draftPollTick + 1), FORK_DRAFT_POLL_MS)
      return () => clearTimeout(timer)
    }
    pendingForkDrafts.delete(sessionId)
    consumedForkDrafts.add(sessionId)
    const text = draft && typeof draft === 'object' ? draft.text : draft
    const autoSubmit = Boolean(draft && typeof draft === 'object' && draft.autoSubmit === true)
    // 用户已开始输入:回填是破坏性整体替换(setDraft 清根重建),优先级低于用户输入;
    // 放弃回填并提示,避免吞掉用户在 dock 挂载窗口内的击键
    const draftOccupied = liveDraftRef.current.trim() !== ''
    if (autoSubmit && submitRef.current) {
      // 提交即无草稿(官方发送语义):原文已发出,输入框不得残留,否则用户再发即重复消息;
      // 提交失败才回填文本,供手动重发
      if (draftOccupied) {
        toast('子会话已有输入,原输入未自动发送')
        return undefined
      }
      Promise.resolve(submitRef.current({ sessionId, text })).catch((error) => {
        if (typeof inputActions.setDraft === 'function') inputActions.setDraft(text)
        toast('自动重发失败,文本已回填输入框可手动发送: ' + String(error && error.message || error), { kind: 'error' })
      })
    } else if (draftOccupied) {
      toast('子会话已有输入,原输入未回填')
    } else {
      inputActions.setDraft(text)
    }
    return undefined
  }, [sessionId, inputActions, draftPollTick])
  if (isSubagentSession) return null
  return h(ForkDock, { session, forkSession, cancelSession, turnEnds: currentTurnEnds, refreshRef })
}

function ForkDock({ session, forkSession, cancelSession, turnEnds, refreshRef }) {
  const [enabled, setEnabled] = useState(true)
  const [autoResend, setAutoResend] = useState(false)
  const turnEndsRef = useRef(null)
  const forkRef = useRef(null)
  const cancelRef = useRef(null)
  const sessionRef = useRef(null)
  const enabledRef = useRef(true)
  const autoResendRef = useRef(false)
  useEffect(() => {
    api(FORK_ENABLED_URL)
      .then((payload) => setEnabled(payload ? payload.enabled !== false : true))
      .catch(() => {})
    api(FORK_AUTO_RESEND_URL)
      .then((payload) => setAutoResend(Boolean(payload && payload.enabled === true)))
      .catch(() => {})
  }, [])
  // 条件 return 之前同步全部 ref:停用与映射置空窗口内 scan 门控也要看到最新值,
  // 否则旧会话的映射会继续服务新 DOM(轮号跨会话重叠,锚点错位)
  enabledRef.current = enabled
  autoResendRef.current = autoResend
  turnEndsRef.current = turnEnds
  forkRef.current = forkSession
  cancelRef.current = cancelSession
  sessionRef.current = session
  useEffect(() => {
    function removeAll() {
      document.querySelectorAll('[' + FORK_BTN_FLAG + ']').forEach((button) => button.remove())
    }
    function scan() {
      // 停用即不注入并移除已注入按钮(开关可在挂载后才到达停用值)
      if (!enabledRef.current) {
        removeAll()
        return
      }
      if (turnEndsRef.current === null) return
      const turnEndsMap = turnEndsRef.current
      const knownTurns = Array.from(turnEndsMap.keys())
      const floor = knownTurns.length > 0 ? Math.min(...knownTurns) : Number.POSITIVE_INFINITY
      const maxKnown = knownTurns.length > 0 ? Math.max(...knownTurns) : Number.NEGATIVE_INFINITY
      const bubbles = document.querySelectorAll('[' + TURN_ATTR + ']')
      bubbles.forEach((bubble) => {
        // 只注入用户输入气泡:重写该轮改的是该轮的输入;官方分支按钮已驻留在
        // 轮尾操作排(含该轮的完整分叉),两者语义互补,位置也不重叠
        if (bubble.getAttribute(FLOW_KIND_ATTR) !== 'user') return
        const actionsRow = bubble.querySelector(BUBBLE_ACTIONS_SUFFIX)
        if (!actionsRow) return
        const existingForkButton = actionsRow.querySelector('[' + FORK_BTN_FLAG + ']')
        if (existingForkButton && existingForkButton.isConnected !== false) return
        if (existingForkButton) existingForkButton.remove()
        // 空属性串 Number('') = 0,会把无轮号气泡误判为第 0 轮,先判空
        const rawTurn = bubble.getAttribute(TURN_ATTR)
        if (rawTurn === null || rawTurn.trim() === '') return
        const turn = Number(rawTurn)
        if (!Number.isInteger(turn)) return
        // 首轮无更早上下文可继承:宿主 fork 边界必须落在 turn/end 上,复制零事件
        // 不可表达——既无可注入锚点,也没有「补一页就能补到」的前一轮。必须在
        // 补拉分支之前短路,否则每次 DOM 变异都会为非前向补拉翻页,最终耗尽
        // 整个锚点分页预算,真正需要更早页的轮反而补不到。
        // 宿主轮号从 1 起(agent loop 每轮 turn = 上一轮 + 1);映射里已有更小轮号时
        // 按映射自身判断(0 起轮号的映射夹具/旧数据同样不误伤第 2 轮)
        if (turn <= FIRST_CHAT_TURN && turn <= floor) return
        // 重试资格三查:映射缺失的轮(超窗口/新轮)不可分叉;首轮无前锚(宿主
        // fork 边界必须落在 turn/end,复制零事件不可表达);无首问文本(纯图等)
        // 回填无从谈起。open=true 的进行中轮 turn/end 未落账,同样可分叉——
        // 锚点取其前一个闭合轮,该轮未完成的回复分叉后停掉(见点击处理器)。
        // 按钮在场即暗示可用,禁用态文案无法区分成因,不注入即误导
        const entry = turnEndsMap.get(turn)
        if (entry === undefined) {
          if (!refreshRef.current) return
          // 缺失轮号大于已知最大轮号 = 挂载后新增的轮:只有重新 followOpening
          // 才能拿到新快照(向更早分页永远补不到);同一缺失轮的重复补拉由
          // 加载器按代际限次,且仅在事件游标推进后重试
          if (turn > maxKnown) {
            refreshRef.current({ forward: true, turn })
            return
          }
          // 前一轮比映射里最早的轮还早:更早的锚点页尚未取到,补拉一页再由重扫决定;
          // 前一轮本来就在映射里却不可用(进行中轮无 seq 等)补页也无解,不空翻
          if (turn - 1 < floor) refreshRef.current()
          return
        }
        if (entry.text === null) return
        let previous = null
        for (const key of turnEndsMap.keys()) {
          const candidate = turnEndsMap.get(key)
          if (key < turn && candidate && candidate.seq !== null && (previous === null || key > previous)) previous = key
        }
        if (previous === null) {
          // 前一轮比映射里最早的轮还早:更早的锚点页尚未取到,补拉一页再由重扫决定;
          // 前一轮本来就在映射里却不可用(进行中轮无 seq 等)补页也无解,不空翻
          if (turn - 1 < floor && refreshRef.current) refreshRef.current()
          return
        }
        const anchor = turnEndsMap.get(previous)
        const official = actionsRow.querySelector('button:not([' + FORK_BTN_FLAG + '])')
        if (!official) return
        const button = document.createElement('button')
        button.type = 'button'
        button.setAttribute(FORK_BTN_FLAG, '')
        // 克隆官方按钮类名:尺寸/hover/悬停显隐(reveal)全部原生
        button.className = official.className
        button.title = entry.open
          ? '重写该轮(进行中):分叉到该轮之前,原输入回填输入框重新编辑;分叉后停止本会话该轮未完成的回复'
          : '重写该轮:分叉到该轮之前,原输入回填输入框重新编辑(官方「在新对话中分支」含该轮,两者互补)'
        button.addEventListener('click', () => {
          const forkSessionFn = forkRef.current
          const cancelSessionFn = cancelRef.current
          const autoResendOn = autoResendRef.current
          const current = sessionRef.current
          const currentEntry = turnEndsRef.current === null ? undefined : turnEndsRef.current.get(turn)
          const previousEntry = turnEndsRef.current === null || previous === null ? undefined : turnEndsRef.current.get(previous)
          if (!forkSessionFn || !currentEntry || !previousEntry || !current) {
            toast('该轮不可分叉', { kind: 'error' })
            return
          }
          forkSessionFn({ sessionId: current.sessionId, atSeq: previousEntry.seq, increaseTitle: true })
            .then((childId) => {
              // 暂存先于 toast:open 的子会话挂载可能紧随 resolve,回填承诺必须先就位;
              // open 失败时暂存保留,用户手动打开子会话仍兑现;
              // 自动重发开关开:登记带标记草稿,子会话消费时直接提交(不留草稿)
              if (typeof childId === 'string' && childId !== '') {
                pendingForkDrafts.set(childId, { text: currentEntry.text, autoSubmit: autoResendOn })
                consumedForkDrafts.delete(childId)
              }
              // 进行中轮分叉后原会话该轮无人再读,停掉止损;失败不影响分叉成功事实
              if (currentEntry.open === true && typeof cancelSessionFn === 'function') {
                Promise.resolve(cancelSessionFn({ sessionId: current.sessionId })).catch((error) => {
                  console.warn('[context-manager] 分叉后停止原会话进行中回复失败', error)
                })
              }
              toast(autoResendOn ? '已分叉,原输入已自动发送到子会话' : '已分叉,原输入已填入子会话输入框')
              return childId
            })
            .catch((error) => {
              const code = error && error.code
              toast(forkFailureText(code ?? (error && error.message)), { kind: 'error', sticky: true })
            })
        })
        button.appendChild(forkSvg())
        actionsRow.appendChild(button)
      })
    }
    const unsubscribeScan = subscribeMutationScan(scan)
    scan()
    return () => {
      unsubscribeScan()
      removeAll()
    }
  }, [turnEnds])
  if (session === undefined || turnEnds === null) return null
  if (!enabled) return null
  return h('div', { className: 'cx-fork-host' })
}

// 面板设置项悬停说明:原生 title(设置侧栏为滚动容器,CSS 气泡会被 overflow
// 裁剪,JS 定位复杂度不成比例);文案与功能行为同源维护,由源码契约测试锁定
const HISTORY_SWITCH_TITLE = '在输入框按 Alt+↑ 唤起历史输入浮层,浏览并回填历史输入;浮层内 ←/→ 切换范围,点击顶栏范围标签展开选择(常用 / 当前会话 / 本工作区 / 全部工作区),顶部搜索框过滤条目,行悬停星标可收藏常用提示词。停用后快捷键与浮层整体关闭,刷新页面生效。'
const HISTORY_BUTTON_SWITCH_TITLE = '输入框下方工具排显示历史输入按钮,点击打开浮层,再点关闭,与 Alt+↑ 等效;停用仅隐藏按钮,快捷键与浮层不受影响;刷新页面生效。'
const STEER_SWITCH_TITLE = '未应用插话气泡的操作排显示撤回图标(与复制按钮同排),点击撤回并把原文填回输入框(覆盖输入框现有草稿);图标覆盖插话的 pending 阶段(刚发出、尚未进入对话流)与 durable 阶段(已进入对话流未应用),被应用后随队列投影摘除;点击瞬间恰好被应用的仅提示不可撤回;含附件的插话同样可撤,文本回填输入框、图片与文件附件重建为草稿附件,单个附件恢复失败不阻断撤回并提示重新添加;停用即移除已注入图标,刷新页面生效。'
const FORK_SWITCH_TITLE = '消息气泡操作排显示分叉按钮,点击分叉出新会话到该轮之前(该轮不带入子会话),该轮的用户输入自动回填子会话输入框供编辑重发,子会话自动打开且标题尾号递增;进行中的轮(回复尚未完成)同样可分叉,分叉后自动停止本会话该轮未完成的回复;首轮(无更早上下文可继承,新建会话即为同义操作)与无文本输入的轮(纯图等,无从重发)不注入;停用即不再注入,刷新页面生效。'
const FORK_AUTO_RESEND_SWITCH_TITLE = '分叉成功后自动把该轮原输入发送到子会话立即开跑(重生成语义,相当于原输入重跑一遍);关闭时分叉仅把原输入回填子会话输入框,由你编辑后再手动发送。'
const COPY_SID_SWITCH_TITLE = '会话标题栏显示复制 sessionId 按钮,平时隐藏,鼠标移到标题栏任意位置时显示,点击复制当前会话 id 到剪贴板(便于粘贴给他人排查或脚本引用);关闭后按钮整体不渲染,刷新页面生效。'
const CLONE_SWITCH_TITLE = '官方「添加工作区」浏览目录弹窗内显示「克隆仓库…」按钮:输入远程仓库地址,克隆到弹窗当前所选目录(或记忆/手填的父目录)并自动打开为新工作区,空会话立即可发消息;私有仓库使用 git 自身凭据;关闭后按钮不再注入,刷新页面生效。'

// 复制动作(纯函数,剪贴板与文档依赖注入):clipboard.writeText 优先,缺失或
// 抛错(LAN http 非安全上下文无 navigator.clipboard)回退隐藏文本域 execCommand;
// 全部失败返回 false,由调用方 toast 反馈
async function copySidText(text, clipboard, doc) {
  if (clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(text)
      return true
    } catch {
      // 非安全上下文拒绝等,落回退路径
    }
  }
  try {
    const area = doc.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    doc.body.appendChild(area)
    try {
      area.select()
      return doc.execCommand('copy') === true
    } finally {
      // 含会话 id 的临时节点必须无条件清理,异常路径不得残留 DOM
      area.remove()
    }
  } catch {
    return false
  }
}

// 标题栏复制 sessionId 按钮:挂官方 conversation.session.header.actions 插槽
// (标准模式标签右侧,sessionId 由插槽 standardProps 下发),开关停用即整体
// 不渲染;启停读取失败按启用兜底(与 HistoryDock/switchRow 一致)
function CopySidButton({ sessionId }) {
  const [enabled, setEnabled] = useState(true)
  useEffect(() => {
    api(COPY_SID_ENABLED_URL)
      .then((payload) => setEnabled(payload ? payload.enabled !== false : true))
      .catch(() => {})
  }, [])
  if (!sessionId || !enabled) return null
  // copySidText 为 async 函数(内部全路径吞异常),必 resolve,失败以 false 表达
  const copy = () => {
    copySidText(sessionId, navigator.clipboard, document)
      .then((ok) => toast(ok ? '已复制 sessionId' : '复制失败', ok ? undefined : { kind: 'error' }))
  }
  return h('button', { type: 'button', className: 'cx-sid', title: '复制 sessionId', 'aria-label': '复制 sessionId', onClick: copy },
    h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
      h('rect', { x: 5.75, y: 5.75, width: 7.5, height: 7.5, rx: 1.5, stroke: 'currentColor', 'stroke-width': '1.2' }),
      h('path', { d: 'M10.25 3.25H4.25a1.5 1.5 0 0 0-1.5 1.5v6', stroke: 'currentColor', 'stroke-width': '1.2', 'stroke-linecap': 'round' }),
    ),
  )
}

// ── 克隆仓库打开工作区:官方「添加工作区」浏览目录弹窗内注入「克隆仓库…」按钮 ──
// IDEA "Get from VCS" 同构:按钮点击读取弹窗当前目录为父目录,自绘弹窗收集
// 仓库地址/目录名/浅克隆,宿主 git clone 成功后 workspaces.create +
// uiWorkspace.startSession 直接落入新工作区空会话。

const CLONE_BTN_FLAG = 'data-cx-clone-trigger'
// 工作区 header 常驻克隆入口:官方「添加工作区」按钮旁。浏览弹窗的打开依赖
// web-startup-auth 环境组合,未装时基座按钮无反应,此按钮为独立可用入口
// (生产有 auth 环境同为快捷入口,行为一致不做环境探测)
const HEADER_CLONE_BTN_FLAG = 'data-cx-clone-header-btn'
const HEADER_CLONE_ICON = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1" aria-hidden="true"><path d="M4 2v8"/><circle cx="12" cy="4" r="2"/><circle cx="4" cy="12" r="2"/><path d="M12 6a6 6 0 0 1-6 6"/></svg>'
// 官方浏览目录弹窗识别:含面包屑导航(role=navigation)的 dialog 卡片即唯一;
// 新建文件夹子弹窗无导航,天然排除
const BROWSE_NAV_SELECTOR = '[role="dialog"]'
// 父目录与浅克隆偏好记忆:localStorage,读写全吞异常(隐私模式可能拒绝)
const CLONE_PARENT_MEMORY_KEY = 'cxCloneParent'
const CLONE_SHALLOW_MEMORY_KEY = 'cxCloneShallow'
// 弹窗与 Escape 竞态:捕获阶段吃掉弹窗打开期的 Escape,防官方浏览弹窗同时被关
const CLONE_SCAN_WINDOW_MS = 5 * 1000
const CLONE_SCAN_LIMIT = 2000

// 目录名推导镜像(与 clone.mjs deriveRepoName 同步维护,parity 测试锁定):
// https(s)/ssh/git 协议取路径尾段,git@host:path scp 语法取冒号后尾段,
// 去 .git 后缀;推导不出非空名返回 null,由弹窗要求手填
function deriveRepoNameClient(rawUrl) {
  const url = String(rawUrl ?? '').trim()
  if (url === '') return null
  let tail = url
  const scp = /^git@[^:]+:(.+)$/.exec(url)
  if (scp) tail = scp[1]
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) tail = url.slice(url.indexOf('://') + 3)
  tail = tail.replace(/\/+$/, '')
  const name = tail.split('/').pop().replace(/\.git$/i, '').trim()
  return name === '' || name === '.' || name === '..' ? null : name
}

// 读取浏览弹窗当前目录:点击官方「编辑路径」按钮切到输入态,轮询读完整路径。
// 代价与边界(实测锁定):合成 Escape 在 portal 内到不了 React 面但会触发官方
// Modal 的 document 级监听——还原动作必然把浏览弹窗整体收起,故读取即收起,
// 克隆弹窗随后顶上;读取失败(按钮缺失/输入态未渲染)返回 null,由调用方回退
// 记忆值。poll 注入便于测试
async function readBrowseCurrentPath(card, doc, { poll = defaultPoll } = {}) {
  try {
    const crumbBar = card.querySelector('[role="navigation"]').parentElement
    const editZone = crumbBar.querySelector('button[class*="_crumbEditZone"]')
    if (!editZone || editZone.disabled) return null
    editZone.click()
    const pathInput = await poll(() => crumbBar.querySelector('input'))
    if (!pathInput) return null
    const value = pathInput.value
    try {
      pathInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    } catch {
      // 测试环境无 KeyboardEvent;浏览器内该派发必然收起官方弹窗(函数头注释)
    }
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
  } catch {
    return null
  }
}

// 轮询默认实现:30ms 步进,上限 600ms(后台标签 rAF 被节流,不可用)
function defaultPoll(query) {
  return new Promise((resolve) => {
    const startedAt = Date.now()
    const tick = () => {
      const found = query()
      if (found || Date.now() - startedAt > 600) {
        resolve(found)
        return
      }
      setTimeout(tick, 30)
    }
    tick()
  })
}

// 官方浏览目录弹窗寻卡:含面包屑的 dialog 卡片
function findBrowseDialog(doc) {
  for (const card of doc.querySelectorAll(BROWSE_NAV_SELECTOR)) {
    if (card.querySelector('[role="navigation"]')) return card
  }
  return null
}

// 弹窗 footer 定位:面包屑向上走到卡片直子(editorScope),其末子 div 即
// footerBar;打开按钮=末个 button,取消按钮=其前一个兄弟 button——自家克隆
// 按钮(带标记)也插在该位置,解析时跳过,否则收起弹窗会误点自家按钮变成
// 再次弹窗。结构不符返回 null(官方改版时整体静默跳过,干净禁用)
function findBrowseFooter(card) {
  let scope = card.querySelector('[role="navigation"]')
  if (!scope) return null
  while (scope.parentElement && scope.parentElement !== card) scope = scope.parentElement
  if (scope.parentElement !== card) return null
  const footer = scope.lastElementChild
  if (!footer || !footer.querySelectorAll || footer.querySelectorAll('button').length < 3) return null
  const openButton = footer.querySelector('button:last-of-type')
  if (!openButton) return null
  let previous = openButton.previousElementSibling
  while (previous && (previous.tagName !== 'BUTTON' || previous.hasAttribute(CLONE_BTN_FLAG))) {
    previous = previous.previousElementSibling
  }
  const cancelButton = previous && previous.tagName === 'BUTTON' ? previous : null
  return { footer, openButton, cancelButton }
}

// 收起官方浏览目录弹窗:优先点官方取消按钮;结构漂移(footer 定位失败)派发
// document 级 Escape 兜底——官方 Modal 在 document 监听,合成 Escape 必然收起
// (证据同 readBrowseCurrentPath);克隆弹窗打开期 busy 态放行该事件,不受自家
// 捕获拦截。弹窗不在场零动作
function dismissBrowseDialog(doc) {
  const card = findBrowseDialog(doc)
  if (!card) return
  const footerParts = findBrowseFooter(card)
  if (footerParts && footerParts.cancelButton) {
    footerParts.cancelButton.click()
    return
  }
  try {
    doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  } catch {
    // KeyboardEvent 缺失的极端环境,兜底失效可接受(cancel 主路径已覆盖)
  }
}

// 幂等注入:未注入时克隆取消按钮类名(outline 形态)创建,置于打开按钮之前;
// 已注入时同步 disabled 镜像(镜像打开按钮:loading/拖拽态/无目标目录同样不可克隆)
function ensureCloneButton(doc, footerParts, onOpen) {
  const existing = footerParts.footer.querySelector('[' + CLONE_BTN_FLAG + ']')
  if (existing) {
    // 条件写入:disabled 无变化不落属性,防「观察→写属性→再观察」变异环
    const next = footerParts.openButton.disabled
    if (existing.disabled !== next) {
      existing.disabled = next
      return true
    }
    return false
  }
  const button = doc.createElement('button')
  button.type = 'button'
  button.setAttribute(CLONE_BTN_FLAG, '')
  button.className = footerParts.cancelButton ? footerParts.cancelButton.className : footerParts.openButton.className
  button.textContent = '克隆仓库…'
  button.title = '输入远程仓库地址,克隆到当前所选目录并打开为新工作区'
  button.disabled = footerParts.openButton.disabled
  button.addEventListener('click', onOpen)
  footerParts.footer.insertBefore(button, footerParts.openButton)
  return true
}

// header 常驻克隆入口:悬浮定位在官方「添加工作区」按钮右侧。必须挂 body——
// 插进 headerActions 会被基座 React 重渲染反复卸载,注入→卸载→再注入自激成
// 变异风暴(隔离环境实测);body 直挂节点 React 管不到,位置校正用条件写
// (值不变不落样式),稳态零变异
function ensureHeaderCloneButton(doc, onOpen, allowed) {
  // 容器宽度护栏:官方样式对 headerActions 硬编码 max-width(仅容 2 图标)+
  // overflow:hidden,第 3 个图标会被整体裁掉;首次放宽时记录原值,隐藏分支还原
  const relaxMaxWidth = (parent) => {
    if (!parent || !parent.style || parent.style.maxWidth === 'none') return false
    if (!Object.prototype.hasOwnProperty.call(parent, '__cxHeaderMaxWidth')) {
      parent.__cxHeaderMaxWidth = parent.style.maxWidth
    }
    parent.style.maxWidth = 'none'
    return true
  }
  const restoreMaxWidth = (parent) => {
    if (!parent || !parent.style || !Object.prototype.hasOwnProperty.call(parent, '__cxHeaderMaxWidth')) return false
    const original = parent.__cxHeaderMaxWidth
    delete parent.__cxHeaderMaxWidth
    if (parent.style.maxWidth === original) return false
    parent.style.maxWidth = original
    return true
  }
  const existing = doc.querySelector('[' + HEADER_CLONE_BTN_FLAG + ']')
  const addBtn = doc.querySelector('button[aria-label=添加工作区]')
  if (allowed === false) {
    // auth 在场:header 保持官方布局,隐藏(而非移除)已注入按钮,状态翻转可复显
    if (!existing) return false
    let touched = false
    if (existing.style.display !== 'none') { existing.style.display = 'none'; touched = true }
    if (restoreMaxWidth(existing.parentElement)) touched = true
    return touched
  }
  if (!addBtn || !addBtn.parentElement) {
    if (!existing) return false
    let touched = false
    if (existing.style.display !== 'none') { existing.style.display = 'none'; touched = true }
    if (restoreMaxWidth(existing.parentElement)) touched = true
    return touched
  }
  if (existing) {
    let touched = false
    if (existing.style.display === 'none') { existing.style.display = ''; touched = true }
    // disabled 镜像:基座重渲染会重建按钮并重置镜像,条件写跟进
    const next = addBtn.disabled
    if (existing.disabled !== next) { existing.disabled = next; touched = true }
    if (relaxMaxWidth(addBtn.parentElement)) touched = true
    return touched
  }
  const button = doc.createElement('button')
  button.type = 'button'
  button.setAttribute(HEADER_CLONE_BTN_FLAG, '')
  // 不带 data-plugin:该标记会被宿主样式 claim 逻辑登记为插件名下节点被回收
  button.className = addBtn.className
  button.setAttribute('aria-label', '克隆仓库打开工作区')
  button.title = '克隆仓库打开工作区(输入远程地址与目标全路径,无需浏览目录)'
  button.innerHTML = HEADER_CLONE_ICON
  button.disabled = addBtn.disabled
  button.addEventListener('click', onOpen)
  addBtn.parentElement.insertBefore(button, addBtn.nextSibling)
  relaxMaxWidth(addBtn.parentElement)
  return true
}
function readMemory(key) {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeMemory(key, value) {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // 隐私模式等存储不可用场景,记忆缺失仅影响下次预填
  }
}

// 登记新工作区并落入空会话;workspaces.create 的 client 代理直返视图
// ({workspaceId,...};{workspace,created} 形态只存在于宿主 RPC 层)。
// deps 注入:workspaces/uiWorkspace/toast(装配点传真身,测试传桩)
async function openCloneWorkspace(targetPath, deps) {
  const view = await deps.workspaces.create({ path: targetPath })
  const workspaceId = view && view.workspaceId
  if (workspaceId && deps.uiWorkspace && typeof deps.uiWorkspace.startSession === 'function') {
    deps.uiWorkspace.startSession(workspaceId)
    deps.toast('已克隆并打开工作区')
    return
  }
  deps.toast('已克隆到 ' + targetPath + ',但无法自动打开,请手动打开工作区', { kind: 'error', sticky: true })
}

// 提交克隆:克隆请求(resolve 即克隆成功)后先收起浏览弹窗、resolve 让克隆
// 弹窗立即关闭,登记工作区 fire-and-forget——弹窗关闭不依赖登记链,create
// 迟滞/挂起/失败均不阻塞关闭,失败经 toast 通报(上屏证据,注释按规则不记文案)
async function submitClone(payload, deps) {
  // 克隆耗时以分钟计,不走带 8s 超时的 api()
  const response = await deps.fetch(CLONE_API_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const result = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(result && result.error ? result.error : 'HTTP ' + response.status)
  const targetPath = result && result.path
  if (typeof targetPath !== 'string' || targetPath === '') throw new Error('克隆完成但未返回路径')
  // 收起浏览弹窗(读取路径路径已收起,此处兜底读取失败仍开着的场景):
  // 登记工作区与浏览弹层互不叠影,收起失败不影响登记
  dismissBrowseDialog(deps.doc)
  void openCloneWorkspace(targetPath, deps).catch((error) => {
    deps.toast('已克隆,但打开工作区失败: ' + String(error && error.message || error), { kind: 'error', sticky: true })
  })
}

// 克隆弹窗(纯 DOM,无 ReactDOM 依赖):收集仓库地址/目标目录全路径/浅克隆
// (IDEA Get from VCS 同构,单一路径字段);目标目录预填 = 弹窗当前目录(或记忆)
// + 推导目录名,地址变更时未手改的目标自动重算尾段;提交经 onSubmit 注入,
// 弹窗只管状态呈现。返回 close
function openCloneModal(doc, { parentDir, onSubmit }) {
  const overlay = doc.createElement('div')
  overlay.className = 'cx-clone-overlay'

  const close = () => { overlay.remove(); doc.removeEventListener('keydown', onKey, true) }
  const onKey = (event) => {
    if (event.key !== 'Escape') return
    if (busy) return
    event.stopPropagation()
    close()
  }

  const title = doc.createElement('h3')
  title.className = 'cx-clone__title'
  title.textContent = '克隆仓库'

  const mkField = (labelText, value, placeholder) => {
    const field = doc.createElement('label')
    field.className = 'cx-clone__field'
    const label = doc.createElement('span')
    label.textContent = labelText
    const input = doc.createElement('input')
    input.className = 'cx-clone__input'
    input.value = value
    input.placeholder = placeholder || ''
    field.appendChild(label)
    field.appendChild(input)
    return { field, input }
  }

  const urlField = mkField('仓库地址', '', 'https://github.com/user/repo.git')
  const targetField = mkField('目标目录(完整路径)', '', '如 C:\\Users\\you\\projects\\repo')

  // 预填基准:弹窗当前目录(读取即含尾分隔符)优先,记忆父目录次之;
  // 地址变更时未手改的目标重算尾段为推导目录名
  const baseDir = parentDir
  const joinTarget = (name) => {
    if (baseDir === '') return name
    const sep = /[\\/]$/.test(baseDir) ? '' : (baseDir.includes('\\') ? '\\' : '/')
    return baseDir + sep + name
  }
  let targetDirty = false
  urlField.input.addEventListener('change', () => {
    if (targetDirty) return
    const derived = deriveRepoNameClient(urlField.input.value)
    if (derived !== null) targetField.input.value = joinTarget(derived)
  })
  targetField.input.addEventListener('input', () => { targetDirty = true })
  // 初始目标 = 父目录 + 默认目录名;地址填写后 change 事件按推导名重算
  targetField.input.value = baseDir === '' ? '' : joinTarget('repo')

  const switchLabel = doc.createElement('label')
  switchLabel.className = 'cx-switch cx-clone__switch'
  const shallowBox = doc.createElement('input')
  shallowBox.type = 'checkbox'
  shallowBox.checked = readMemory(CLONE_SHALLOW_MEMORY_KEY) === '1'
  const track = doc.createElement('span')
  track.className = 'cx-switch__track'
  const thumb = doc.createElement('span')
  thumb.className = 'cx-switch__thumb'
  track.appendChild(thumb)
  const switchText = doc.createElement('span')
  switchText.textContent = '浅克隆(--depth 1,只取最新提交)'
  switchLabel.appendChild(shallowBox)
  switchLabel.appendChild(track)
  switchLabel.appendChild(switchText)

  const status = doc.createElement('div')
  status.className = 'cx-clone__status'

  const actions = doc.createElement('div')
  actions.className = 'cx-clone__actions'
  const cancelBtn = doc.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'cx-clone__btn cx-clone__btn--ghost'
  cancelBtn.textContent = '取消'
  const submitBtn = doc.createElement('button')
  submitBtn.type = 'button'
  submitBtn.className = 'cx-clone__btn'
  submitBtn.textContent = '克隆'
  actions.appendChild(cancelBtn)
  actions.appendChild(submitBtn)

  const card = doc.createElement('div')
  card.className = 'cx-clone'
  card.appendChild(title)
  card.appendChild(urlField.field)
  card.appendChild(targetField.field)
  card.appendChild(switchLabel)
  card.appendChild(status)
  card.appendChild(actions)
  overlay.appendChild(card)

  let busy = false
  const setBusy = (value) => {
    busy = value
    for (const input of [urlField.input, targetField.input, shallowBox]) input.disabled = value
    submitBtn.disabled = value
    cancelBtn.disabled = value
  }
  const setStatus = (text, isError) => {
    status.textContent = text
    status.className = 'cx-clone__status' + (isError ? ' cx-clone__status--error' : '')
  }

  cancelBtn.addEventListener('click', () => { if (!busy) close() })
  overlay.addEventListener('mousedown', (event) => {
    if (event.target === overlay && !busy) close()
  })
  submitBtn.addEventListener('click', () => {
    if (busy) return
    const payload = {
      url: urlField.input.value.trim(),
      target: targetField.input.value.trim(),
      shallow: shallowBox.checked,
    }
    if (payload.url === '') {
      setStatus('仓库地址不能为空', true)
      return
    }
    if (payload.target === '') {
      setStatus('目标目录不能为空', true)
      return
    }
    setBusy(true)
    setStatus('克隆中…(大仓库可能需要数分钟,请勿关闭页面)', false)
    onSubmit(payload)
      .then((result) => {
        writeMemory(CLONE_PARENT_MEMORY_KEY, parentOfClient(payload.target))
        writeMemory(CLONE_SHALLOW_MEMORY_KEY, shallowBox.checked ? '1' : '0')
        close()
        return result
      })
      .catch((error) => {
        setBusy(false)
        setStatus(error && error.message ? error.message : String(error), true)
      })
  })

  doc.addEventListener('keydown', onKey, true)
  doc.body.appendChild(overlay)
  urlField.input.focus()
  return close
}

// 目标全路径的父目录(记忆下次预填基准);正反斜杠分隔符均支持
function parentOfClient(targetPath) {
  const trimmed = String(targetPath ?? '').replace(/[\\/]+$/, '')
  const cut = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'))
  return cut <= 0 ? trimmed : trimmed.slice(0, cut)
}

// 全局注入循环:MutationObserver(childList,与 steer/fork dock 同构)跟踪官方
// 弹窗出现,rescan 幂等;弹窗不在场或开关关闭时摘除自家按钮。变异风暴熔断:
// 计数对象是「自家写入」——注入/摘除/条件写各计一次,窗口内超限即断开观察器
// 并摘除自家节点。页面水合期的高频自身变异零自家写入,不会误伤;而
// 「注入→基座卸载→再注入」类自激环必然高频自家写入,稳定触发熔断。
// 返回清理函数
function setupCloneInjection(doc, { enabledRef, onOpen }) {
  if (typeof MutationObserver === 'undefined' || typeof doc.querySelectorAll !== 'function') return () => {}
  let disposed = false
  let writes = 0
  let windowStart = Date.now()
  let unsubscribeScan = () => {}
  // header 兜底入口:默认注入(无闸门环境基座按钮无反应,第 4 按钮是唯一入口),
  // 启动后轮询探测登录闸门——`/login` 是 auth 包的排他性路由,带闸门宿主返回
  // 200,无闸门宿主 404;命中即物理移除按钮还原官方 3 按钮布局,克隆入口收敛到
  // 浏览弹窗 footer。探测窗口 30s 封顶(每秒一次),超时未见闸门则按钮常驻
  let headerAllowed = true
  const HEADER_PROBE_INTERVAL_MS = 1000
  const HEADER_PROBE_ROUNDS = 30
  let headerProbeTimer = null
  let headerProbeRounds = 0
  const armAuthProbe = () => {
    if (typeof fetch !== 'function' || headerProbeTimer) return
    const probe = () => {
      if (disposed || !headerAllowed) { clearInterval(headerProbeTimer); headerProbeTimer = null; return }
      headerProbeRounds += 1
      fetch('/login', { credentials: 'omit' })
        .then((res) => {
          if (disposed || !headerAllowed) return
          if (res.ok) {
            headerAllowed = false
            clearInterval(headerProbeTimer)
            headerProbeTimer = null
            removeAllHeader()
            rescan()
          }
        })
        .catch(() => {})
      if (headerProbeRounds >= HEADER_PROBE_ROUNDS) { clearInterval(headerProbeTimer); headerProbeTimer = null }
    }
    probe()
    headerProbeTimer = setInterval(probe, HEADER_PROBE_INTERVAL_MS)
  }
  // header 按钮被外部(基座重渲染卸载/早期净化)移除时指数退避重试;重试由
  // setTimeout 主动调度——静置期无变异驱动 observer,被动等变异会死锁在退避期
  let headerInjected = false
  let headerRetryAt = 0
  let headerBackoffMs = 1000
  let headerRetryTimer = null
  // 只摘 footer 按钮:header 按钮生命周期由 ensureHeader 独占(在场条件写/
  // 消失隐藏,永不物理移除)。若在此摘 header 按钮,「摘+建」会在同一 rescan
  // 内各计一次写,形成摘建自激永动机(隔离环境实测 2001 写熔断)
  const removeAll = () => {
    let removedAny = false
    for (const stale of doc.querySelectorAll('[' + CLONE_BTN_FLAG + ']')) { stale.remove(); removedAny = true }
    return removedAny
  }
  const removeAllHeader = () => {
    let removedAny = false
    for (const stale of doc.querySelectorAll('[' + HEADER_CLONE_BTN_FLAG + ']')) { stale.remove(); removedAny = true }
    return removedAny
  }
  const ensureHeader = (now) => {
    // 停用即不注入(F24):enabled 只挡浏览弹窗曾让 header/点击/footer 照跑
    if (enabledRef.current === false) { removeAllHeader(); return false }
    // 探测到登录闸门(headerAllowed=false)后保持官方 3 按钮布局:按钮已物理
    // 移除,基座重渲染也不会再注入
    if (!headerAllowed) return ensureHeaderCloneButton(doc, onOpen, false)
    const floatingPresent = !!doc.querySelector('[' + HEADER_CLONE_BTN_FLAG + ']')
    if (headerInjected && !floatingPresent) {
      headerBackoffMs = Math.min(headerBackoffMs * 2, 30 * 1000)
      headerRetryAt = now + headerBackoffMs
      headerInjected = false
      return false
    }
    if (floatingPresent) {
      headerInjected = true
      headerBackoffMs = 1000
      return ensureHeaderCloneButton(doc, onOpen)
    }
    if (now < headerRetryAt) {
      if (!headerRetryTimer) headerRetryTimer = setTimeout(() => { headerRetryTimer = null; rescan() }, headerRetryAt - now + 50)
      return false
    }
    const created = ensureHeaderCloneButton(doc, onOpen)
    if (created) headerInjected = true
    return created
  }
  const rescan = () => {
    if (disposed) return
    // 停用即全量移除已注入按钮(F24):footer 与 header 两处,不进入注入分支
    if (enabledRef.current === false) {
      removeAll()
      removeAllHeader()
      return
    }
    const now = Date.now()
    if (now - windowStart > CLONE_SCAN_WINDOW_MS) {
      windowStart = now
      writes = 0
    }
    let wrote = false
    let wroteFrom = ''
    const card = enabledRef.current ? findBrowseDialog(doc) : null
    if (!card) {
      if (ensureHeader(now)) { wrote = true; wroteFrom = '+header' }
      if (!wrote) return
    } else {
      if (ensureHeader(now)) { wrote = true; wroteFrom = '+header' }
      const footerParts = findBrowseFooter(card)
      if (footerParts && ensureCloneButton(doc, footerParts, onOpen)) { wrote = true; wroteFrom += '+footer' }
      if (!wrote) return
    }
    writes += 1
    if (writes > CLONE_SCAN_LIMIT) {
      console.error('[context-manager] 克隆按钮注入触发变异风暴,已自动断开观察器', JSON.stringify({ writes, wroteFrom }))
      unsubscribeScan()
      removeAll()
      removeAllHeader()
    }
  }
  unsubscribeScan = subscribeMutationScan(rescan, doc)
  // disabled 属性观察:空目录导航完成后无 childList 变异,打开按钮的可用态
  // 翻转只有属性事件;镜像写入是条件写(值不变不落属性),不构成变异环
  armAuthProbe()
  rescan()
  return () => {
    disposed = true
    if (headerProbeTimer) clearInterval(headerProbeTimer)
    if (headerRetryTimer) clearTimeout(headerRetryTimer)
    unsubscribeScan()
    removeAll()
    removeAllHeader()
  }
}

// 提示词扩写:输入框草稿为原文,流式结果由控制器持有并直接发送
const EXPAND_REQUEST_TIMEOUT_MS = 30 * 60 * 1000
const EXPAND_PAGE_SUSPEND_GRACE_MS = 2 * 1000
const EXPAND_SUBMIT_SETTLE_TIMEOUT_MS = 60 * 1000
const EXPAND_SUBMIT_SETTLE_POLL_MS = 100
const EXPAND_RESTORE_DRAFT_TIMEOUT_MS = 5 * 1000
const EXPAND_RESTORE_DRAFT_POLL_MS = 100
const EXPAND_SENT_DRAFT_CLEANUP_GRACE_MS = 1 * 1000
const EXPAND_SENT_DRAFT_CLEANUP_TIMEOUT_MS = 10 * 1000
const EXPAND_CANCEL_URL = '/api/context/expand-cancel'
const EXPAND_AUTO_SEND_CLAIM_URL = '/api/context/expand-auto-send/claim'
const EXPAND_AUTO_SEND_CANCEL_URL = '/api/context/expand-auto-send/cancel'
const EXPAND_AUTO_SEND_DELAY_MS = 10 * 1000
const EXPAND_AUTO_SEND_TICK_MS = 1 * 1000
const EXPAND_AUTO_SEND_CANCEL_ATTEMPTS = 3
const EXPAND_AUTO_SEND_CONFIRM_WINDOW_MS = 30 * 1000
const EXPAND_AUTO_SEND_SECONDS = EXPAND_AUTO_SEND_DELAY_MS / 1000
const EXPAND_AUTO_SEND_UNKNOWN_ERROR = '无法确认宿主自动发送状态,请核对会话后再发送'
const EXPAND_SHORTCUT_TITLE = '提示词扩写(Alt+:)'
const EXPAND_BTN_FLAG = 'data-cx-expand-trigger'
const EXPAND_ANCHOR_FLAG = 'data-cx-expand-anchor'
const EXPAND_BUSY_TITLE = '输入框处理中,暂不能扩写'
const EXPAND_ORIGINAL_ID = 'cx-expand-original'
const EXPAND_RESULT_ID = 'cx-expand-result'
const EXPAND_MODEL_SELECT_ID = 'cx-expand-model-select'
const EXPAND_PROMPT_ID = 'cx-expand-prompt'
const EXPAND_PROMPT_LABEL_ID = 'cx-expand-prompt-label'
const EXPAND_PROMPT_PANEL_ID = 'cx-expand-prompt-panel'
const EXPAND_STYLE_SIMPLE = 'simple'
const EXPAND_STYLE_DETAILED = 'detailed'
const EXPAND_STYLE_OPTIONS = [
  { id: EXPAND_STYLE_SIMPLE, label: '简单' },
  { id: EXPAND_STYLE_DETAILED, label: '详细' },
]
const EXPAND_DEFAULT_STYLE = EXPAND_STYLE_SIMPLE
const EXPAND_STYLE_STORAGE_KEY = 'cxExpandStyle'
// 扩写任务状态持久化:按会话分键,刷新后还原并接回宿主后台任务
const EXPAND_STATE_STORAGE_PREFIX = 'cxExpandState.v1.'
const EXPAND_STATE_VERSION = 1
const EXPAND_PERSIST_DEBOUNCE_MS = 300

function resolveExpandStateStore() {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

function newExpandJobId() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  } catch { /* 回退到时间与随机段 */ }
  return 'job-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
}

function expandReferencesFromState(snapshot) {
  const occurrences = snapshot && Array.isArray(snapshot.occurrences) ? snapshot.occurrences : []
  return occurrences.flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const clipboardText = typeof item.clipboardText === 'string' ? item.clipboardText : ''
    if (clipboardText === '') return []
    return [{
      source: typeof item.source === 'string' ? item.source : '',
      ref: typeof item.ref === 'string' ? item.ref : '',
      label: typeof item.label === 'string' ? item.label : clipboardText,
      ...(typeof item.appearance === 'string' ? { appearance: item.appearance } : {}),
      clipboardText,
      ...(item.invalid === true ? { invalid: true } : {}),
    }]
  })
}

function sanitizeExpandReferences(value) {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const clipboardText = typeof item.clipboardText === 'string' ? item.clipboardText : ''
    if (clipboardText === '') return []
    return [{
      source: typeof item.source === 'string' ? item.source : '',
      ref: typeof item.ref === 'string' ? item.ref : '',
      label: typeof item.label === 'string' ? item.label : clipboardText,
      ...(typeof item.appearance === 'string' ? { appearance: item.appearance } : {}),
      clipboardText,
      ...(item.invalid === true ? { invalid: true } : {}),
    }]
  })
}

// 扩写结果写入输入框时保留原引用芯片:能定位到结果内原文的原地挂载,否则补在末尾
function buildExpandResultDraft(result, references) {
  let text = typeof result === 'string' ? result : ''
  const list = Array.isArray(references) ? references : []
  if (list.length === 0) return { text, references: [] }
  const occupied = []
  const placed = []
  for (const item of list) {
    if (!item || typeof item.clipboardText !== 'string' || item.clipboardText === '') continue
    const clipboardText = item.clipboardText
    let offset = text.indexOf(clipboardText)
    while (offset >= 0 && occupied.some((range) => (
      offset < range.end && offset + clipboardText.length > range.start
    ))) {
      offset = text.indexOf(clipboardText, offset + 1)
    }
    if (offset < 0) {
      text += (text === '' ? '' : '\n') + clipboardText
      offset = text.length - clipboardText.length
    }
    occupied.push({ start: offset, end: offset + clipboardText.length })
    placed.push({
      source: item.source,
      ref: item.ref,
      label: item.label,
      ...(item.appearance === undefined ? {} : { appearance: item.appearance }),
      clipboardText,
      ...(item.invalid === true ? { invalid: true } : {}),
      offset,
      length: clipboardText.length,
    })
  }
  placed.sort((left, right) => left.offset - right.offset)
  return { text, references: placed }
}

function sameExpandIdList(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) return false
  if (left.length !== right.length) return false
  return left.every((value, index) => value === right[index])
}

function normalizeExpandStyleOption(value) {
  return EXPAND_STYLE_OPTIONS.some((option) => option.id === value)
    ? value
    : EXPAND_DEFAULT_STYLE
}

function resolveExpandStyleStore() {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

function writeStoredExpandStyle(store, style) {
  if (!store || typeof store.setItem !== 'function') return
  try {
    store.setItem(EXPAND_STYLE_STORAGE_KEY, style)
  } catch {
    // 存储不可用不影响扩写
  }
}

function readStoredExpandStyle(store) {
  if (!store || typeof store.getItem !== 'function') return EXPAND_DEFAULT_STYLE
  let raw
  try {
    raw = store.getItem(EXPAND_STYLE_STORAGE_KEY)
  } catch {
    return EXPAND_DEFAULT_STYLE
  }
  if (raw === null || raw === undefined) return EXPAND_DEFAULT_STYLE
  const style = normalizeExpandStyleOption(raw)
  if (style !== raw) writeStoredExpandStyle(store, style)
  return style
}

// Alt 加 :; 物理键:不区分 Shift,也不依赖输入法吐出的标点字符
function isExpandShortcut(event) {
  if (!event || event.isComposing) return false
  if (!event.altKey || event.ctrlKey || event.metaKey) return false
  if (typeof event.code === 'string' && event.code !== '') return event.code === 'Semicolon'
  return event.key === ':' || event.key === ';'
}

const EXPAND_SEND_SHORTCUT = {
  label: 'Alt+Enter',
  key: 'Enter',
  altKey: true,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
}

// 扩写结果发送快捷键:只认集中定义的组合,不吞输入法与其他修饰键
function isExpandSendShortcut(event) {
  if (!event || event.isComposing) return false
  return event.key === EXPAND_SEND_SHORTCUT.key
    && Boolean(event.altKey) === EXPAND_SEND_SHORTCUT.altKey
    && Boolean(event.ctrlKey) === EXPAND_SEND_SHORTCUT.ctrlKey
    && Boolean(event.metaKey) === EXPAND_SEND_SHORTCUT.metaKey
    && Boolean(event.shiftKey) === EXPAND_SEND_SHORTCUT.shiftKey
}

// 悬浮窗已开时,Alt+: 只从输入框或悬浮窗内触发聚焦
function isExpandFocusArea(active) {
  if (!active) return false
  if (isComposerInputFocused(active)) return true
  return typeof active.closest === 'function' && Boolean(active.closest('.cx-expand'))
}

function isEditableElement(active) {
  if (!active) return false
  const tag = typeof active.tagName === 'string' ? active.tagName.toUpperCase() : ''
  return tag === 'TEXTAREA' || tag === 'INPUT' || active.isContentEditable === true
}

function isEditableExpandField(target) {
  if (!isEditableElement(target)) return false
  if (target.isConnected === false) return false
  if (target.disabled === true || target.readOnly === true) return false
  return true
}

function expandErrorText(error) {
  return error && error.message ? error.message : String(error)
}

// 与宿主草稿编辑器一致: 参考占位字符会在写入和回显前被剔除
const HOST_REFERENCE_PLACEHOLDER_RE = /[\uE100-\uE11D\uFFFC]/gu

function expandDraftKey(text) {
  return text.replace(HOST_REFERENCE_PLACEHOLDER_RE, '')
}

async function postExpandStream(url, body, signal, onDelta, hooks = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' },
    body: JSON.stringify(body),
    signal,
  })
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}))
    throw new Error(payload && payload.error ? payload.error : 'HTTP ' + response.status)
  }
  if (!response.body || typeof response.body.getReader !== 'function') throw new Error('宿主未返回扩写流')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let finalText = ''
  let receivedDone = false
  function consumeLine(rawLine) {
    const line = rawLine.trim()
    if (line === '') return
    let event
    try {
      event = JSON.parse(line)
    } catch {
      throw new Error('扩写响应格式错误')
    }
    if (!event || typeof event !== 'object') throw new Error('扩写响应格式错误')
    if (event.type === 'start') {
      if (typeof hooks.onJobId === 'function' && typeof event.jobId === 'string' && event.jobId !== '') {
        hooks.onJobId(event.jobId)
      }
      return
    }
    if (event.type === 'delta') {
      if (typeof event.text === 'string' && event.text !== '') onDelta(event.text)
      return
    }
    if (event.type === 'done') {
      finalText = typeof event.text === 'string' ? event.text : ''
      receivedDone = true
      if (typeof hooks.onFinishedAt === 'function' && Number.isFinite(event.finishedAt)
        && event.finishedAt > 0) {
        hooks.onFinishedAt(event.finishedAt)
      }
      return
    }
    if (event.type === 'error') {
      throw new Error(typeof event.error === 'string' && event.error !== '' ? event.error : '扩写失败')
    }
    if (event.type === 'stopped') {
      const stopped = new Error('扩写已停止')
      stopped.expandStopped = true
      throw stopped
    }
    if (event.type === 'auto-sent') {
      const sent = new Error('扩写结果已由宿主自动发送')
      sent.expandAutoSent = true
      throw sent
    }
  }
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newlineIndex
      while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newlineIndex)
        buffer = buffer.slice(newlineIndex + 1)
        consumeLine(line)
      }
    }
    buffer += decoder.decode()
    if (buffer.trim() !== '') consumeLine(buffer)
  } catch (error) {
    try { await reader.cancel() } catch { /* 连接已结束 */ }
    throw error
  } finally {
    if (typeof reader.releaseLock === 'function') reader.releaseLock()
  }
  if (!receivedDone) throw new Error('模型响应未正常结束')
  const text = finalText.trim()
  if (text === '') throw new Error('扩写结果为空')
  return text
}

function createExpandController({
  sessions,
  requestTimeoutMs = EXPAND_REQUEST_TIMEOUT_MS,
  modelUrl,
  autoSendDelayMs = EXPAND_AUTO_SEND_DELAY_MS,
  autoSendTickMs = EXPAND_AUTO_SEND_TICK_MS,
  restoreDraftTimeoutMs = EXPAND_RESTORE_DRAFT_TIMEOUT_MS,
  styleStore = resolveExpandStyleStore(),
  loadModelCatalog = null,
  acquireInput = null,
  stateStore = resolveExpandStateStore(),
}) {
  const autoSendDelay = Number.isFinite(autoSendDelayMs) && autoSendDelayMs > 0
    ? autoSendDelayMs
    : EXPAND_AUTO_SEND_DELAY_MS
  const autoSendInterval = Number.isFinite(autoSendTickMs) && autoSendTickMs > 0
    ? autoSendTickMs
    : EXPAND_AUTO_SEND_TICK_MS
  const listeners = new Set()
  let state = {
    enabled: false,
    buttonEnabled: false,
    prompt: '',
    savedPrompt: '',
    promptSaving: false,
    open: false, sessionId: '', title: '', phase: 'idle', jobId: '',
    original: '', result: '', error: '',
    showResult: false, resultStale: false,
    stopped: false, style: readStoredExpandStyle(styleStore),
    model: { status: 'unavailable', session: null, effective: null, source: 'none' },
    modelChoice: null, modelSaving: false,
    modelCatalog: { status: 'idle', groups: [], error: '' },
    composerChanged: false, composerResourcesChanged: false, composerPhase: 'plain',
    references: [], baseDraft: '', baselineAttachmentIds: [], expectedAttachmentCount: 0,
    attachmentBaselineStrict: true, autoSendPending: false,
    autoSendRemainingMs: 0,
    focusTarget: 'original', focusSeq: 0, focusReason: '',
  }
  let requestAbort = null
  let requestSeq = 0
  let modelSeq = 0
  let modelCatalogSeq = 0
  let modelWriteSeq = 0
  let modelWatchOff = null
  let composer = null
  let autoSendTimer = null
  let autoSendDeadline = 0
  let autoSendClaiming = false
  let hostAutoSendCanceledJobId = ''
  const hostAutoSendCancelTimers = new Set()
  let configLoaded = false
  let configLoading = false
  let sessionLease = null
  const deferredLeases = new Set()
  let restoreDraftWatch = null
  let restoredAwaitingDraft = false
  let sentDraftCleanup = null
  let persistTimer = null
  let boundSessionId = ''
  let pageSuspended = false
  let pageSuspendTimer = null

  function publish() {
    for (const listener of Array.from(listeners)) {
      try { listener() } catch (error) { console.warn('[context-manager] 扩写状态监听失败', error) }
    }
  }

  function patch(next) {
    state = { ...state, ...next }
    publish()
    schedulePersist()
  }

  function persistKey(sessionId) {
    return EXPAND_STATE_STORAGE_PREFIX + sessionId
  }

  function clearPersist(sessionId) {
    if (!stateStore || !sessionId) return
    try {
      stateStore.removeItem(persistKey(sessionId))
    } catch { /* 存储不可用不影响运行 */ }
  }

  function persistNow() {
    if (persistTimer !== null) {
      clearTimeout(persistTimer)
      persistTimer = null
    }
    if (!stateStore) return
    if (!state.open || state.sessionId === '') {
      clearPersist(boundSessionId || state.sessionId)
      return
    }
    const payload = {
      version: EXPAND_STATE_VERSION,
      open: true,
      sessionId: state.sessionId,
      title: state.title,
      original: state.original,
      result: state.result,
      error: state.error,
      phase: state.phase,
      showResult: state.showResult,
      resultStale: state.resultStale,
      stopped: state.stopped,
      jobId: state.jobId,
      references: state.references,
      baseDraft: state.baseDraft,
      baselineAttachmentIds: state.baselineAttachmentIds,
      expectedAttachmentCount: state.expectedAttachmentCount,
      autoSendPending: state.autoSendPending,
      autoSendDueAt: state.autoSendPending ? autoSendDeadline : 0,
    }
    try {
      stateStore.setItem(persistKey(state.sessionId), JSON.stringify(payload))
    } catch { /* 存储不可用不影响运行 */ }
  }

  function schedulePersist() {
    if (!stateStore || persistTimer !== null) return
    persistTimer = setTimeout(() => {
      persistTimer = null
      persistNow()
    }, EXPAND_PERSIST_DEBOUNCE_MS)
  }

  function releaseSessionLease() {
    if (sessionLease === null) return
    const lease = sessionLease
    sessionLease = null
    try {
      if (typeof lease.release === 'function') lease.release()
    } catch (error) {
      console.warn('[context-manager] 释放扩写会话引用失败', error)
    }
  }

  function holdLeaseForSubmission(input, lease) {
    let off = null
    let pollTimer = null
    let timeoutTimer = null
    let finished = false
    const record = {
      finish: () => {
        if (finished) return
        finished = true
        deferredLeases.delete(record)
        if (off !== null) {
          try { off() } catch { /* 输入面已释放 */ }
          off = null
        }
        if (pollTimer !== null) {
          clearTimeout(pollTimer)
          pollTimer = null
        }
        if (timeoutTimer !== null) {
          clearTimeout(timeoutTimer)
          timeoutTimer = null
        }
        try {
          if (typeof lease.release === 'function') lease.release()
        } catch (error) {
          console.warn('[context-manager] 释放扩写提交引用失败', error)
        }
      },
    }
    const check = () => {
      if (finished) return
      let phase = ''
      try {
        phase = input.state && typeof input.state.getSnapshot === 'function'
          ? input.state.getSnapshot().phase
          : ''
      } catch {
        phase = ''
      }
      if (phase === 'adjudicating' || phase === 'submitting' || phase === 'sending') return
      record.finish()
    }
    deferredLeases.add(record)
    if (input.state && typeof input.state.subscribe === 'function') {
      try { off = input.state.subscribe(check) } catch { off = null }
    }
    check()
    if (finished) return
    timeoutTimer = setTimeout(record.finish, EXPAND_SUBMIT_SETTLE_TIMEOUT_MS)
    if (off === null) {
      const poll = () => {
        if (finished) return
        check()
        if (!finished) pollTimer = setTimeout(poll, EXPAND_SUBMIT_SETTLE_POLL_MS)
      }
      poll()
    }
  }

  function releaseDeferredLeases() {
    for (const deferred of [...deferredLeases]) deferred.finish()
  }

  function clearRestoreDraftWatch() {
    restoredAwaitingDraft = false
    if (restoreDraftWatch === null) return
    const watch = restoreDraftWatch
    watch.finish()
  }

  function watchRestoreDraft(sessionId, input) {
    if (restoreDraftWatch !== null) return
    restoredAwaitingDraft = true
    let off = null
    let pollTimer = null
    let timeoutTimer = null
    let finished = false
    const record = {
      finish: () => {
        if (finished) return
        finished = true
        restoredAwaitingDraft = false
        if (restoreDraftWatch === record) restoreDraftWatch = null
        if (off !== null) {
          try { off() } catch { /* 输入面已释放 */ }
          off = null
        }
        if (pollTimer !== null) {
          clearTimeout(pollTimer)
          pollTimer = null
        }
        if (timeoutTimer !== null) {
          clearTimeout(timeoutTimer)
          timeoutTimer = null
        }
      },
    }
    const settle = (force) => {
      if (finished) return
      if (!state.open || state.sessionId !== sessionId || composer === null || composer.input !== input) {
        record.finish()
        return
      }
      const live = readComposerSnapshot()
      const draft = live && typeof live.draft === 'string' ? live.draft : ''
      if (!force && state.baseDraft !== '' && draft === '') return
      if (force && state.phase === 'result' && state.autoSendPending && state.jobId !== '') {
        const jobId = state.jobId
        record.finish()
        void observeHostAutoSend(jobId, sessionId).then((observed) => {
          if (observed === 'sent' || observed === 'cancelled') return
          if (!state.open || state.phase !== 'result' || state.sessionId !== sessionId || state.jobId !== jobId) return
          if (observed === 'unknown') {
            stopAutoSend({ notifyHost: false })
            patch({ error: EXPAND_AUTO_SEND_UNKNOWN_ERROR })
            return
          }
          const current = readComposerSnapshot()
          if (current) syncComposer(sessionId, current)
          maybeResumeAutoSend()
        })
        return
      }
      record.finish()
      if (live) syncComposer(sessionId, live)
      maybeResumeAutoSend()
    }
    restoreDraftWatch = record
    if (input && input.state && typeof input.state.subscribe === 'function') {
      try { off = input.state.subscribe(() => settle(false)) } catch { off = null }
    }
    if (!finished && off === null) {
      const poll = () => {
        if (finished) return
        settle(false)
        if (!finished) pollTimer = setTimeout(poll, EXPAND_RESTORE_DRAFT_POLL_MS)
      }
      poll()
    }
    if (!finished) timeoutTimer = setTimeout(() => settle(true), restoreDraftTimeoutMs)
    settle(false)
  }

  function syncRestoredComposer(sessionId, live) {
    if (restoredAwaitingDraft && live && typeof live.draft === 'string'
      && state.baseDraft !== '' && live.draft === '' && composer !== null && composer.input !== null) {
      watchRestoreDraft(sessionId, composer.input)
      return false
    }
    if (restoreDraftWatch !== null) clearRestoreDraftWatch()
    restoredAwaitingDraft = false
    if (live) syncComposer(sessionId, live)
    return true
  }

  function readComposerSnapshot() {
    if (composer === null) return null
    if (composer.input && composer.input.state && typeof composer.input.state.getSnapshot === 'function') {
      try {
        const live = composer.input.state.getSnapshot()
        if (live) return live
      } catch { /* 读取失败时沿用旧状态 */ }
    }
    if (typeof composer.readComposer === 'function') {
      try {
        return composer.readComposer() || null
      } catch { /* 读取失败时沿用旧状态 */ }
    }
    return null
  }

  function acquireComposer(sessionId, options = {}) {
    releaseSessionLease()
    composer = null
    const providedInput = options.input !== undefined ? options.input : null
    let lease = null
    if (providedInput === null && typeof acquireInput === 'function') {
      try {
        lease = acquireInput(sessionId)
      } catch (error) {
        console.warn('[context-manager] 获取扩写目标会话失败', error)
      }
    }
    const input = providedInput || (lease && lease.input) || null
    if (input && typeof input.setDraft === 'function' && typeof input.submit === 'function') {
      composer = { sessionId, input, inputActions: null, readComposer: null, pendingWrite: null }
      sessionLease = lease ? { release: lease.release, input, sessionId } : null
      return true
    }
    if (lease && typeof lease.release === 'function') {
      try { lease.release() } catch { /* 无可用输入时释放限制引用 */ }
    }
    const legacy = options.inputActions
    if (legacy && typeof legacy.setDraft === 'function' && typeof legacy.submit === 'function') {
      composer = {
        sessionId,
        input: null,
        inputActions: legacy,
        readComposer: typeof options.readComposer === 'function' ? options.readComposer : null,
        pendingWrite: null,
      }
      return true
    }
    return false
  }

  function cancelRemoteJob(jobId) {
    if (typeof jobId !== 'string' || jobId === '') return
    try {
      void fetch(EXPAND_CANCEL_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jobId }),
      }).catch(() => {})
    } catch { /* 取消失败由本地状态兜底,宿主任务超时回收 */ }
  }

  async function postExpandAutoSend(url, payload) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: true,
      })
      if (!response) return { kind: 'failed' }
      if (response.status === 404 || response.status === 405) return { kind: 'unavailable' }
      if (!response.ok) return { kind: 'failed' }
      const data = await response.json().catch(() => null)
      return data && typeof data === 'object' ? { kind: 'ok', data } : { kind: 'failed' }
    } catch {
      return { kind: 'failed' }
    }
  }

  function clearHostAutoSendCancelTimers() {
    for (const timer of hostAutoSendCancelTimers) clearTimeout(timer)
    hostAutoSendCancelTimers.clear()
  }

  async function deliverHostAutoSendCancel(jobId, sessionId, attempt) {
    const result = await postExpandAutoSend(EXPAND_AUTO_SEND_CANCEL_URL, { jobId, sessionId })
    if (result.kind === 'unavailable') return
    if (result.kind === 'ok') {
      const status = result.data.state
      if (status === 'sent') {
        if (state.open && state.phase === 'result' && state.sessionId === sessionId
          && state.jobId === jobId) {
          followHostAutoSent()
        }
        return
      }
      if (status !== 'sending') return
    }
    if (attempt >= EXPAND_AUTO_SEND_CANCEL_ATTEMPTS) {
      if (hostAutoSendCanceledJobId === jobId) hostAutoSendCanceledJobId = ''
      return
    }
    const timer = setTimeout(() => {
      hostAutoSendCancelTimers.delete(timer)
      void deliverHostAutoSendCancel(jobId, sessionId, attempt + 1)
    }, autoSendInterval)
    hostAutoSendCancelTimers.add(timer)
  }

  function cancelHostAutoSend() {
    const jobId = state.jobId
    const sessionId = state.sessionId
    if (jobId === '' || sessionId === '') return
    if (hostAutoSendCanceledJobId === jobId) return
    hostAutoSendCanceledJobId = jobId
    void deliverHostAutoSendCancel(jobId, sessionId, 1)
  }

  function clearAutoSendTimer() {
    if (autoSendTimer !== null) {
      clearTimeout(autoSendTimer)
      autoSendTimer = null
    }
    autoSendDeadline = 0
  }

  function stopAutoSend({ notifyHost = true } = {}) {
    clearAutoSendTimer()
    if (notifyHost) cancelHostAutoSend()
    if (state.autoSendRemainingMs !== 0 || state.autoSendPending) {
      patch({ autoSendRemainingMs: 0, autoSendPending: false })
    }
  }

  function refreshComposerGuard() {
    if (composer === null) return false
    const live = readComposerSnapshot()
    if (live) syncComposer(state.sessionId, live)
    return !state.composerChanged && !state.composerResourcesChanged && state.composerPhase === 'plain'
  }

  function canAutoSendNow() {
    if (!state.open || state.phase !== 'result' || state.result.trim() === '' || state.resultStale) return false
    if (!refreshComposerGuard()) return false
    return Boolean(
      composer
      && (
        (composer.input && typeof composer.input.setDraft === 'function' && typeof composer.input.submit === 'function')
        || (composer.inputActions
          && typeof composer.inputActions.setDraft === 'function'
          && typeof composer.inputActions.submit === 'function')
      ),
    )
  }

  function autoSendTick() {
    autoSendTimer = null
    if (!state.open || autoSendDeadline === 0) return
    const remaining = autoSendDeadline - Date.now()
    if (remaining > 0) {
      if (!canAutoSendNow()) {
        stopAutoSend()
        return
      }
      patch({ autoSendRemainingMs: remaining })
      autoSendTimer = setTimeout(autoSendTick, Math.min(autoSendInterval, remaining))
      return
    }
    void claimAndAutoSend()
  }

  async function observeHostAutoSend(jobId, sessionId) {
    const result = await postExpandAutoSend(EXPAND_AUTO_SEND_CLAIM_URL, { jobId, sessionId, peek: true })
    if (!state.open || state.phase !== 'result' || state.sessionId !== sessionId || state.jobId !== jobId) {
      return 'cancelled'
    }
    if (result.kind === 'unavailable') return 'unsupported'
    if (result.kind === 'failed') return 'failed'
    const status = result.data
    if (status.owner === 'host' && (status.state === 'sent' || status.state === 'sending')) {
      followHostAutoSent()
      return 'sent'
    }
    if (status.state === 'unknown') return 'unknown'
    return 'not-sent'
  }

  function scheduleAutoSendConfirmRetry(jobId, sessionId) {
    if (!state.open || state.phase !== 'result' || state.sessionId !== sessionId
      || state.jobId !== jobId || !state.autoSendPending) return
    if (autoSendDeadline > 0 && Date.now() > autoSendDeadline + EXPAND_AUTO_SEND_CONFIRM_WINDOW_MS) {
      patch({
        error: EXPAND_AUTO_SEND_UNKNOWN_ERROR,
        autoSendRemainingMs: 0,
        autoSendPending: false,
      })
      return
    }
    if (autoSendTimer !== null) return
    autoSendTimer = setTimeout(autoSendTick, autoSendInterval)
  }

  async function claimAndAutoSend() {
    if (autoSendClaiming) return
    const jobId = state.jobId
    const sessionId = state.sessionId
    if (jobId === '') {
      if (!canAutoSendNow()) {
        stopAutoSend()
        return
      }
      send({ automatic: true })
      return
    }
    autoSendClaiming = true
    try {
      if (!canAutoSendNow()) {
        const observed = await observeHostAutoSend(jobId, sessionId)
        if (observed === 'sent' || observed === 'cancelled') return
        if (!state.open || state.phase !== 'result' || state.sessionId !== sessionId || state.jobId !== jobId) return
        if (observed === 'unknown') {
          stopAutoSend({ notifyHost: false })
          patch({ error: EXPAND_AUTO_SEND_UNKNOWN_ERROR })
          return
        }
        stopAutoSend()
        return
      }
      const result = await postExpandAutoSend(EXPAND_AUTO_SEND_CLAIM_URL, { jobId, sessionId })
      if (!state.open || state.phase !== 'result' || state.sessionId !== sessionId || state.jobId !== jobId) {
        return
      }
      if (result.kind === 'unavailable') {
        send({ automatic: true })
        return
      }
      if (result.kind === 'failed') {
        scheduleAutoSendConfirmRetry(jobId, sessionId)
        return
      }
      const claim = result.data
      if (claim.owner === 'host'
        && (claim.state === 'sent' || claim.state === 'sending')) {
        followHostAutoSent()
        return
      }
      if (claim.owner === 'none') {
        stopAutoSend({ notifyHost: false })
        if (claim.state === 'unknown') patch({ error: EXPAND_AUTO_SEND_UNKNOWN_ERROR })
        return
      }
      if (!state.autoSendPending || autoSendDeadline === 0) return
      send({ automatic: true })
    } finally {
      autoSendClaiming = false
    }
  }

  function captureComposerDraftHandle() {
    if (composer === null) return null
    const semanticInput = composer.input
    const writer = semanticInput || composer.inputActions
    if (!writer || typeof writer.setDraft !== 'function') return null
    const legacyRead = !semanticInput && typeof composer.readComposer === 'function'
      ? composer.readComposer
      : null
    const persist = semanticInput
      ? (semanticInput.actions && typeof semanticInput.actions.persistDraft === 'function'
        ? () => semanticInput.actions.persistDraft()
        : null)
      : (typeof composer.inputActions.persistDraft === 'function'
        ? () => composer.inputActions.persistDraft()
        : null)
    return {
      writer,
      persist,
      readDraft: () => {
        if (semanticInput && semanticInput.state && typeof semanticInput.state.getSnapshot === 'function') {
          try {
            const live = semanticInput.state.getSnapshot()
            if (live && typeof live.draft === 'string') return live.draft
          } catch { /* 输入面已失效 */ }
        }
        if (legacyRead !== null) {
          try {
            const live = legacyRead()
            if (live && typeof live.draft === 'string') return live.draft
          } catch { /* 输入面已失效 */ }
        }
        return null
      },
    }
  }

  function stopSentDraftCleanup() {
    if (sentDraftCleanup === null) return
    const record = sentDraftCleanup
    sentDraftCleanup = null
    record.finish()
  }

  function clearAutoSentDraft(handle) {
    if (handle === null) return null
    const draft = handle.readDraft()
    if (draft === null) return null
    if (draft !== '' && draft !== state.baseDraft && expandDraftKey(draft) !== expandDraftKey(state.baseDraft)) {
      return { cleared: false, draft }
    }
    const cleared = draft !== ''
    try {
      handle.writer.setDraft('')
      if (handle.persist !== null) handle.persist()
    } catch { /* 宿主输入面已失效,不影响清理 */ }
    return { cleared, draft: '' }
  }

  function watchSentDraftCleanup(handle, staleDraft, clearedNow) {
    stopSentDraftCleanup()
    if (handle === null || staleDraft === '') return
    const staleKey = expandDraftKey(staleDraft)
    let pollTimer = null
    let timeoutTimer = null
    let graceDeadline = clearedNow ? Date.now() + EXPAND_SENT_DRAFT_CLEANUP_GRACE_MS : 0
    let finished = false
    const record = {
      finish: () => {
        if (finished) return
        finished = true
        if (pollTimer !== null) clearInterval(pollTimer)
        if (timeoutTimer !== null) clearTimeout(timeoutTimer)
      },
    }
    const check = () => {
      if (finished) return
      const draft = handle.readDraft()
      if (draft === null) return
      if (draft === '') {
        if (graceDeadline > 0 && Date.now() >= graceDeadline) stopSentDraftCleanup()
        return
      }
      const sameDraft = draft === staleDraft || expandDraftKey(draft) === staleKey
      if (!sameDraft) {
        stopSentDraftCleanup()
        return
      }
      try {
        handle.writer.setDraft('')
        if (handle.persist !== null) handle.persist()
      } catch { /* 宿主输入面已失效,不影响清理 */ }
      graceDeadline = Date.now() + EXPAND_SENT_DRAFT_CLEANUP_GRACE_MS
    }
    sentDraftCleanup = record
    pollTimer = setInterval(check, EXPAND_RESTORE_DRAFT_POLL_MS)
    timeoutTimer = setTimeout(stopSentDraftCleanup, EXPAND_SENT_DRAFT_CLEANUP_TIMEOUT_MS)
    check()
  }

  function followHostAutoSent() {
    clearAutoSendTimer()
    clearRestoreDraftWatch()
    const staleDraft = state.baseDraft
    const handle = captureComposerDraftHandle()
    const cleanup = clearAutoSentDraft(handle)
    close(true)
    watchSentDraftCleanup(handle, staleDraft, cleanup !== null && cleanup.cleared === true)
  }

  function startAutoSend(delayMs = autoSendDelay) {
    if (restoreDraftWatch !== null) return false
    clearAutoSendTimer()
    if (!canAutoSendNow()) {
      // 输入面尚未接入时保留自动发送意图,等目标输入可用后重试;已接入但被拦截则取消
      if (composer !== null && (state.autoSendRemainingMs !== 0 || state.autoSendPending)) {
        cancelHostAutoSend()
        patch({ autoSendRemainingMs: 0, autoSendPending: false })
      }
      return false
    }
    autoSendDeadline = Date.now() + delayMs
    patch({ autoSendRemainingMs: delayMs, autoSendPending: true })
    autoSendTimer = setTimeout(autoSendTick, Math.min(autoSendInterval, delayMs))
    return true
  }

  function abortInFlight() {
    if (requestAbort !== null) {
      const abort = requestAbort
      requestAbort = null
      abort.abort()
    }
  }

  function unavailableModelInfo() {
    return { status: 'unavailable', session: null, effective: null, source: 'none' }
  }

  function modelRefOf(value) {
    if (!value || typeof value.provider !== 'string' || typeof value.model !== 'string') return null
    const provider = value.provider.trim()
    const model = value.model.trim()
    if (provider === '' || model === '') return null
    return { provider, model }
  }

  function normalizeModelInfo(payload) {
    if (!payload || typeof payload !== 'object') return unavailableModelInfo()
    const session = modelRefOf(payload.session)
    const effective = modelRefOf(payload.effective)
    if (effective === null && session === null) return unavailableModelInfo()
    const source = ['session', 'override', 'history'].includes(payload.source)
      ? payload.source
      : session !== null ? 'session' : 'history'
    return { status: 'ready', session, effective, source }
  }

  function normalizeExpandModelCatalog(payload) {
    const groups = payload && Array.isArray(payload.groups) ? payload.groups : []
    return groups.flatMap((group) => {
      if (!group || typeof group.id !== 'string') return []
      const id = group.id.trim()
      if (id === '') return []
      const models = Array.isArray(group.models)
        ? group.models.flatMap((entry) => {
            if (!entry || typeof entry.id !== 'string') return []
            const modelId = entry.id.trim()
            if (modelId === '') return []
            const name = typeof entry.name === 'string' && entry.name.trim() !== ''
              ? entry.name.trim()
              : modelId
            return [{ id: modelId, name }]
          })
        : []
      if (models.length === 0) return []
      const name = typeof group.name === 'string' && group.name.trim() !== ''
        ? group.name.trim()
        : id
      return [{ id, name, models }]
    })
  }

  function modelChoiceFromInfo(info) {
    return info && info.source === 'override' && info.effective !== null
      ? { provider: info.effective.provider, model: info.effective.model }
      : { provider: '', model: '' }
  }

  function stopModelWatch() {
    modelSeq += 1
    if (modelWatchOff !== null) {
      const off = modelWatchOff
      modelWatchOff = null
      try {
        if (typeof off === 'function') off()
      } catch (error) {
        console.warn('[context-manager] 取消模型订阅失败', error)
      }
    }
  }

  function refreshModelInfo(sessionId) {
    if (!state.open || state.sessionId !== sessionId) return
    const seq = ++modelSeq
    patch({ model: { status: 'loading', session: null, effective: null, source: 'none' } })
    api(modelUrl + '?sessionId=' + encodeURIComponent(sessionId), { cache: 'no-store' })
      .then((payload) => {
        if (seq !== modelSeq || !state.open || state.sessionId !== sessionId) return
        const info = normalizeModelInfo(payload)
        patch(state.modelSaving
          ? { model: info }
          : { model: info, modelChoice: modelChoiceFromInfo(info) })
      })
      .catch(() => {
        if (seq !== modelSeq || !state.open || state.sessionId !== sessionId) return
        if (state.modelSaving) {
          patch({ model: unavailableModelInfo() })
          return
        }
        patch({
          model: unavailableModelInfo(),
          modelChoice: state.modelChoice === null ? { provider: '', model: '' } : state.modelChoice,
        })
      })
  }

  function beginModelWatch(sessionId) {
    stopModelWatch()
    const binding = sessions && typeof sessions.binding === 'function' ? sessions.binding(sessionId) : undefined
    const face = binding && binding.session && binding.session.projections
      && typeof binding.session.projections.faceOf === 'function'
      ? binding.session.projections.faceOf('modelSelection')
      : undefined
    if (face && typeof face.subscribe === 'function') {
      try {
        modelWatchOff = face.subscribe(() => { refreshModelInfo(sessionId) })
      } catch (error) {
        modelWatchOff = null
        console.warn('[context-manager] 订阅模型切换失败', error)
      }
    }
    refreshModelInfo(sessionId)
  }

  function refreshModelCatalog() {
    if (!state.open) return
    const seq = ++modelCatalogSeq
    if (typeof loadModelCatalog !== 'function') {
      patch({ modelCatalog: { status: 'unavailable', groups: [], error: '' } })
      return
    }
    patch({ modelCatalog: { status: 'loading', groups: [], error: '' } })
    let pending
    try {
      pending = loadModelCatalog()
    } catch (error) {
      if (seq === modelCatalogSeq && state.open) {
        patch({
          modelCatalog: { status: 'error', groups: [], error: expandErrorText(error) },
        })
      }
      return
    }
    Promise.resolve(pending).then((payload) => {
      if (seq !== modelCatalogSeq || !state.open) return
      if (payload === null || payload === undefined) {
        patch({ modelCatalog: { status: 'unavailable', groups: [], error: '' } })
        return
      }
      patch({
        modelCatalog: {
          status: 'ready',
          groups: normalizeExpandModelCatalog(payload),
          error: '',
        },
      })
    }).catch((error) => {
      if (seq !== modelCatalogSeq || !state.open) return
      patch({
        modelCatalog: { status: 'error', groups: [], error: expandErrorText(error) },
      })
    })
  }

  async function setModel(provider, model) {
    const nextProvider = typeof provider === 'string' ? provider.trim() : ''
    const nextModel = typeof model === 'string' ? model.trim() : ''
    if ((nextProvider === '') !== (nextModel === '')) return false
    if (!state.open || state.phase === 'expanding' || state.modelSaving) return false
    const nextChoice = nextProvider === ''
      ? { provider: '', model: '' }
      : { provider: nextProvider, model: nextModel }
    const previousChoice = state.modelChoice
    const writeSeq = modelWriteSeq
    patch({ modelChoice: nextChoice, modelSaving: true })
    try {
      await api(EXPAND_CONFIG_URL, {
        method: 'POST',
        body: JSON.stringify({ provider: nextChoice.provider, model: nextChoice.model }),
      })
    } catch {
      if (writeSeq === modelWriteSeq && state.open) {
        patch({ modelChoice: previousChoice, modelSaving: false })
      }
      return false
    }
    if (writeSeq !== modelWriteSeq || !state.open) return true
    patch({ modelSaving: false })
    refreshModelInfo(state.sessionId)
    return true
  }

  function setConfig(payload) {
    configLoaded = true
    configLoading = false
    state = {
      ...state,
      enabled: Boolean(payload && payload.enabled === true),
      buttonEnabled: Boolean(payload && payload.buttonEnabled !== false),
      prompt: payload && typeof payload.prompt === 'string' ? payload.prompt : '',
      savedPrompt: payload && typeof payload.prompt === 'string' ? payload.prompt : '',
    }
    publish()
    if (!state.enabled && state.open) close()
  }

  function ensureConfig() {
    if (configLoaded || configLoading) return
    configLoading = true
    api(EXPAND_CONFIG_URL)
      .then((payload) => {
        if (payload === undefined) {
          configLoading = false
          return
        }
        setConfig(payload)
      })
      .catch(() => { configLoading = false })
  }

  function setPrompt(prompt) {
    if (!state.open || state.phase === 'expanding' || state.promptSaving) return false
    patch({ prompt: typeof prompt === 'string' ? prompt : '' })
    return true
  }

  function cancelPrompt() {
    if (!state.open || state.phase === 'expanding' || state.promptSaving) return false
    patch({ prompt: state.savedPrompt })
    return true
  }

  async function savePrompt() {
    if (!state.open || state.phase === 'expanding' || state.promptSaving) {
      return { ok: false, error: '当前无法保存扩写提示词' }
    }
    const value = state.prompt
    patch({ promptSaving: true })
    try {
      const payload = await api(EXPAND_CONFIG_URL, {
        method: 'POST',
        body: JSON.stringify({ prompt: value }),
      })
      const saved = payload && typeof payload.prompt === 'string' ? payload.prompt : value
      patch({
        prompt: saved,
        savedPrompt: saved,
        promptSaving: false,
      })
      return { ok: true }
    } catch (error) {
      patch({ promptSaving: false })
      return { ok: false, error: expandErrorText(error) }
    }
  }

  function open(sessionId, options = {}) {
    if (!state.enabled || !sessionId) return false
    if (state.open) {
      if (state.sessionId === sessionId) focus()
      return state.sessionId === sessionId
    }
    stopSentDraftCleanup()
    clearRestoreDraftWatch()
    const list = sessions && sessions.list ? sessions.list.getSnapshot() : undefined
    const row = list && list.byId ? list.byId[sessionId] : undefined
    if (row && row.origin === 'subagent') return false
    const binding = sessions && typeof sessions.binding === 'function' ? sessions.binding(sessionId) : undefined
    const snapshot = binding && binding.session && typeof binding.session.getSnapshot === 'function'
      ? binding.session.getSnapshot()
      : undefined
    if (snapshot && snapshot.subagent) return false
    if (!acquireComposer(sessionId, options)) return false
    const live = readComposerSnapshot()
    const composerPhase = typeof (live && live.phase) === 'string'
      ? live.phase
      : typeof options.phase === 'string' ? options.phase : 'plain'
    if (composerPhase !== 'plain') {
      releaseSessionLease()
      composer = null
      return false
    }
    const title = row && row.displayTitle ? row.displayTitle : sessionId
    boundSessionId = sessionId
    requestSeq += 1
    modelWriteSeq += 1
    abortInFlight()
    clearAutoSendTimer()
    const originalAtOpen = typeof options.original === 'string'
      ? options.original
      : live && typeof live.draft === 'string' ? live.draft : ''
    const baseDraft = live && typeof live.draft === 'string' ? live.draft : originalAtOpen
    const references = expandReferencesFromState(live)
    const baselineAttachmentIds = live && Array.isArray(live.attachmentIds) ? [...live.attachmentIds] : []
    state = {
      ...state,
      open: true, sessionId, title, phase: 'draft',
      jobId: '',
      original: originalAtOpen, result: '', error: '',
      showResult: false, resultStale: false,
      stopped: false,
      model: { status: 'loading', session: null, effective: null, source: 'none' },
      modelChoice: null, modelSaving: false,
      modelCatalog: { status: 'idle', groups: [], error: '' },
      composerChanged: false, composerResourcesChanged: false, composerPhase,
      references, baseDraft, baselineAttachmentIds, expectedAttachmentCount: baselineAttachmentIds.length,
      attachmentBaselineStrict: true, autoSendPending: false,
      autoSendRemainingMs: 0,
      focusTarget: 'original', focusSeq: state.focusSeq + 1, focusReason: 'open',
    }
    publish()
    persistNow()
    beginModelWatch(sessionId)
    refreshModelCatalog()
    return true
  }

  function focus(target) {
    if (!state.open) return
    const focusTarget = target === 'original' || target === 'result'
      ? target
      : state.phase === 'expanding' || state.phase === 'result' || (state.showResult && state.result !== '')
        ? 'result'
        : 'original'
    patch({ focusTarget, focusSeq: state.focusSeq + 1, focusReason: 'manual' })
  }

  function syncComposer(sessionId, snapshot = {}) {
    if (!state.open || state.sessionId !== sessionId || composer === null) return
    const draft = typeof snapshot.draft === 'string' ? snapshot.draft : state.baseDraft
    const composerPhase = typeof snapshot.phase === 'string' ? snapshot.phase : 'plain'
    let baseDraft = state.baseDraft
    // 写入以宿主回显为准: 回显匹配前不改基线, 未回显时沿用原基线
    if (composer.pendingWrite !== null
      && expandDraftKey(draft) === expandDraftKey(composer.pendingWrite)) {
      baseDraft = draft
      composer.pendingWrite = null
    }
    const composerChanged = draft !== baseDraft
    let composerResourcesChanged = state.composerResourcesChanged
    if (Array.isArray(snapshot.attachmentIds)) {
      composerResourcesChanged = state.attachmentBaselineStrict
        ? !sameExpandIdList(snapshot.attachmentIds, state.baselineAttachmentIds)
        : snapshot.attachmentIds.length < state.expectedAttachmentCount
    }
    if (
      composerChanged === state.composerChanged
      && composerResourcesChanged === state.composerResourcesChanged
      && composerPhase === state.composerPhase
      && baseDraft === state.baseDraft
    ) return
    if (composerChanged || composerResourcesChanged || composerPhase !== 'plain') stopAutoSend()
    patch({ composerChanged, composerResourcesChanged, composerPhase, baseDraft })
  }

  function close(focusComposer = false) {
    const jobId = state.jobId
    const sessionId = state.sessionId
    stopSentDraftCleanup()
    if (jobId !== '') {
      if (state.phase === 'expanding') cancelRemoteJob(jobId)
      cancelHostAutoSend()
    }
    requestSeq += 1
    modelCatalogSeq += 1
    modelWriteSeq += 1
    abortInFlight()
    stopModelWatch()
    clearAutoSendTimer()
    clearRestoreDraftWatch()
    releaseSessionLease()
    composer = null
    state = {
      ...state,
      open: false, sessionId: '', title: '', phase: 'idle', jobId: '',
      original: '', result: '', error: '',
      showResult: false, resultStale: false,
      stopped: false,
      model: unavailableModelInfo(),
      modelChoice: null, modelSaving: false,
      modelCatalog: { status: 'idle', groups: [], error: '' },
      composerChanged: false, composerResourcesChanged: false, composerPhase: 'plain',
      references: [], baseDraft: '', baselineAttachmentIds: [], expectedAttachmentCount: 0,
      attachmentBaselineStrict: true, autoSendPending: false,
      autoSendRemainingMs: 0,
      focusTarget: focusComposer ? 'composer' : 'original',
      focusReason: focusComposer ? 'sent' : '',
    }
    publish()
    clearPersist(sessionId)
  }

  function setOriginal(value) {
    if (state.phase === 'expanding') return
    stopAutoSend()
    const original = typeof value === 'string' ? value : ''
    if (state.phase === 'failed' && state.result === '') {
      patch({
        original,
        error: '',
        result: '',
        showResult: false,
        resultStale: false,
        stopped: false,
        phase: 'draft',
      })
      return
    }
    patch({
      original,
      error: '',
      ...(state.result !== '' ? { resultStale: true } : {}),
    })
  }

  function editResult(value) {
    stopAutoSend()
    if (state.phase === 'expanding') return
    const result = typeof value === 'string' ? value : ''
    patch({
      result,
      error: '',
      resultStale: false,
      stopped: false,
      phase: result.trim() === '' ? 'draft' : 'result',
    })
  }

  function setStyle(value) {
    if (!state.open || state.phase === 'expanding') return
    const style = normalizeExpandStyleOption(value)
    if (style === state.style) return
    patch({ style })
    writeStoredExpandStyle(styleStore, style)
  }

  function runExpandRequest(jobId, options = {}) {
    requestSeq += 1
    const seq = requestSeq
    abortInFlight()
    const abort = new AbortController()
    requestAbort = abort
    let timedOut = false
    let partial = ''
    const fallbackResult = typeof options.fallbackResult === 'string' ? options.fallbackResult : ''
    const timeoutId = setTimeout(() => {
      timedOut = true
      cancelRemoteJob(jobId)
      abort.abort()
    }, requestTimeoutMs)
    const body = { sessionId: state.sessionId, original: state.original, jobId }
    const hasAttachments = state.baselineAttachmentIds.length > 0 || state.expectedAttachmentCount > 0
    body.hostAutoSend = !hasAttachments && !state.composerResourcesChanged
    const referenceTexts = state.references
      .map((item) => (item && typeof item.clipboardText === 'string' ? item.clipboardText : ''))
      .filter((text) => text !== '')
    if (referenceTexts.length > 0) body.references = referenceTexts
    if (state.style !== EXPAND_DEFAULT_STYLE) body.style = state.style
    let finishedAt = 0
    postExpandStream(EXPAND_URL, body, abort.signal, (delta) => {
      if (seq !== requestSeq || !state.open || state.phase !== 'expanding') return
      partial += delta
      patch({ result: partial })
    }, {
      onJobId: (id) => {
        if (seq !== requestSeq || !state.open || id === state.jobId) return
        patch({ jobId: id })
      },
      onFinishedAt: (value) => { finishedAt = value },
    })
      .then((text) => {
        if (seq !== requestSeq || !state.open) return
        if (requestAbort === abort) requestAbort = null
        patch({
          phase: 'result', result: text, error: '', resultStale: false, stopped: false,
          showResult: true, autoSendPending: true,
          ...(options.resume ? {} : {
            focusTarget: 'result', focusSeq: state.focusSeq + 1, focusReason: 'result',
          }),
        })
        persistNow()
        const delay = finishedAt > 0
          ? Math.max(0, finishedAt + autoSendDelay - Date.now())
          : autoSendDelay
        startAutoSend(delay)
      })
      .catch((error) => {
        if (pageSuspended) return
        if (seq !== requestSeq || !state.open) return
        if (requestAbort === abort) requestAbort = null
        if (abort.signal.aborted && !timedOut) return
        if (error && error.expandAutoSent === true) {
          followHostAutoSent()
          return
        }
        if (error && error.expandStopped === true) {
          patch({
            phase: 'failed', stopped: true, error: '', result: partial || fallbackResult,
            resultStale: false, showResult: true, jobId: '',
            autoSendRemainingMs: 0, autoSendPending: false,
          })
          return
        }
        if (!timedOut && state.jobId !== '') cancelHostAutoSend()
        patch({
          phase: 'failed',
          result: partial || fallbackResult,
          jobId: '',
          error: timedOut ? '扩写超时' : expandErrorText(error),
          focusTarget: partial !== '' ? 'result' : 'original',
          focusSeq: state.focusSeq + 1,
          focusReason: 'result',
          autoSendRemainingMs: 0, autoSendPending: false,
        })
      })
      .finally(() => { clearTimeout(timeoutId) })
  }

  function expand() {
    if (!state.open || state.phase === 'expanding') return
    stopAutoSend()
    const original = state.original.trim()
    if (original === '') {
      patch({ error: '请输入原文' })
      return
    }
    // 结果态旧任务已完成,取消待发送由 stopAutoSend 通知;运行态才需要中止模型任务
    if (state.phase === 'expanding' && state.jobId !== '') cancelRemoteJob(state.jobId)
    const jobId = newExpandJobId()
    patch({
      phase: 'expanding', result: '', error: '', showResult: true, resultStale: false,
      stopped: false, jobId, autoSendRemainingMs: 0, autoSendPending: false,
      focusTarget: 'result', focusSeq: state.focusSeq + 1, focusReason: 'start',
    })
    persistNow()
    runExpandRequest(jobId, { resume: false })
  }

  function resumeExpanding() {
    if (!state.open || state.phase !== 'expanding' || state.jobId === '') return false
    const jobId = state.jobId
    const fallbackResult = state.result
    patch({ result: '', error: '', autoSendRemainingMs: 0, autoSendPending: false })
    persistNow()
    runExpandRequest(jobId, { resume: true, fallbackResult })
    return true
  }

  function cancel() {
    if (!state.open || state.phase !== 'expanding') return false
    cancelRemoteJob(state.jobId)
    requestSeq += 1
    abortInFlight()
    clearAutoSendTimer()
    patch({
      phase: 'failed',
      stopped: true,
      error: '',
      resultStale: false,
      autoSendRemainingMs: 0,
      autoSendPending: false,
      jobId: '',
      showResult: true,
    })
    return true
  }

  function shouldConfirmHostBeforeManualSend() {
    return state.open && state.phase === 'result' && state.jobId !== ''
      && state.autoSendPending && autoSendDeadline > 0 && Date.now() >= autoSendDeadline
  }

  async function confirmHostThenManualSend(options) {
    if (autoSendClaiming) return
    const jobId = state.jobId
    const sessionId = state.sessionId
    if (!state.open || state.phase !== 'result' || jobId === '' || sessionId === '') return
    autoSendClaiming = true
    try {
      const result = await postExpandAutoSend(EXPAND_AUTO_SEND_CLAIM_URL, { jobId, sessionId })
      if (!state.open || state.phase !== 'result' || state.sessionId !== sessionId
        || state.jobId !== jobId) {
        return
      }
      if (result.kind === 'failed') {
        patch({ error: '无法确认宿主自动发送状态,请稍后重试发送' })
        scheduleAutoSendConfirmRetry(jobId, sessionId)
        return
      }
      if (result.kind === 'ok') {
        const claim = result.data
        if (claim.owner === 'host' && (claim.state === 'sent' || claim.state === 'sending')) {
          followHostAutoSent()
          return
        }
        if (claim.owner === 'none' && claim.state === 'unknown') {
          patch({ error: EXPAND_AUTO_SEND_UNKNOWN_ERROR })
          scheduleAutoSendConfirmRetry(jobId, sessionId)
          return
        }
      }
      stopAutoSend({ notifyHost: false })
      dispatchSend(options)
    } finally {
      autoSendClaiming = false
    }
  }

  function send(options) {
    const automatic = Boolean(options && options.automatic)
    if (!automatic && shouldConfirmHostBeforeManualSend()) {
      if (autoSendClaiming) return false
      if (autoSendTimer !== null) {
        clearTimeout(autoSendTimer)
        autoSendTimer = null
      }
      void confirmHostThenManualSend(options)
      return true
    }
    stopAutoSend()
    return dispatchSend(options)
  }

  function dispatchSend(options) {
    const automatic = Boolean(options && options.automatic)
    if (!state.open || state.phase !== 'result' || state.result.trim() === '') return false
    if (automatic && state.resultStale) return false
    if (!refreshComposerGuard() || state.composerChanged || state.composerResourcesChanged || state.composerPhase !== 'plain') return false
    if (composer === null) {
      patch({ error: '输入框当前不可写,暂时无法发送' })
      return false
    }
    const semantic = Boolean(composer.input)
    const writer = semantic ? composer.input : composer.inputActions
    if (!writer || typeof writer.setDraft !== 'function') {
      patch({ error: '输入框当前不可写,暂时无法发送' })
      return false
    }
    if (typeof writer.submit !== 'function') {
      patch({ error: '宿主输入框不支持直接发送,暂时无法发送' })
      return false
    }
    const result = state.result
    const finalDraft = semantic ? buildExpandResultDraft(result, state.references) : result
    const expectedText = semantic ? finalDraft.text : result
    const payload = semantic && finalDraft.references && finalDraft.references.length > 0 ? finalDraft : expectedText
    try {
      composer.pendingWrite = expectedText
      writer.setDraft(payload)
    } catch (error) {
      patch({ error: '写入输入框异常: ' + expandErrorText(error) })
      return false
    }
    try {
      writer.submit()
      const submittedLease = sessionLease
      if (semantic && composer.input && submittedLease) {
        sessionLease = null
        holdLeaseForSubmission(composer.input, submittedLease)
      }
    } catch (error) {
      patch({ error: '发送调用异常,可重试发送或核对输入框后手动发送: ' + expandErrorText(error) })
      return false
    }
    close(true)
    return true
  }

  function cancelAutoSend() {
    stopAutoSend()
    if (!state.open) return false
    patch({
      focusTarget: 'result',
      focusSeq: state.focusSeq + 1,
      focusReason: 'manual',
    })
    return true
  }

  function maybeResumeAutoSend() {
    if (!state.open || state.phase !== 'result' || !state.autoSendPending) return
    if (autoSendTimer !== null) return
    const remaining = autoSendDeadline > 0 ? Math.max(0, autoSendDeadline - Date.now()) : autoSendDelay
    startAutoSend(remaining)
  }

  function attachComposer(sessionId, options = {}) {
    if (!state.open || state.sessionId !== sessionId) return false
    if (composer !== null && composer.input !== null) {
      maybeResumeAutoSend()
      return true
    }
    if (composer !== null && composer.inputActions !== null
      && !options.input && typeof acquireInput !== 'function' && options.inputActions) {
      composer.inputActions = options.inputActions
      if (typeof options.readComposer === 'function') composer.readComposer = options.readComposer
      maybeResumeAutoSend()
      return true
    }
    if (!acquireComposer(sessionId, options)) return composer !== null
    const live = readComposerSnapshot()
    if (!syncRestoredComposer(sessionId, live)) return true
    maybeResumeAutoSend()
    return true
  }

  function restore(sessionId, persisted) {
    if (!sessionId || !persisted || typeof persisted !== 'object' || persisted.open !== true) return false
    const allowedPhases = ['draft', 'expanding', 'failed', 'result']
    let phase = allowedPhases.includes(persisted.phase) ? persisted.phase : 'draft'
    const original = typeof persisted.original === 'string' ? persisted.original : ''
    const result = typeof persisted.result === 'string' ? persisted.result : ''
    const persistedJobId = typeof persisted.jobId === 'string' ? persisted.jobId : ''
    const missingJob = phase === 'expanding' && persistedJobId === ''
    if (missingJob) phase = 'failed'
    if (phase === 'result' && result.trim() === '') phase = 'draft'
    const jobId = phase === 'expanding' || phase === 'result' ? persistedJobId : ''
    boundSessionId = sessionId
    hostAutoSendCanceledJobId = ''
    clearHostAutoSendCancelTimers()
    requestSeq += 1
    modelCatalogSeq += 1
    modelWriteSeq += 1
    abortInFlight()
    stopModelWatch()
    clearAutoSendTimer()
    clearHostAutoSendCancelTimers()
    clearRestoreDraftWatch()
    stopSentDraftCleanup()
    const persistedDueAt = typeof persisted.autoSendDueAt === 'number'
      && Number.isFinite(persisted.autoSendDueAt) && persisted.autoSendDueAt > 0
      ? persisted.autoSendDueAt
      : 0
    const expectedAttachmentCount = Number.isInteger(persisted.expectedAttachmentCount)
      ? Math.max(0, persisted.expectedAttachmentCount)
      : 0
    const baseDraft = typeof persisted.baseDraft === 'string' ? persisted.baseDraft : original
    state = {
      ...state,
      open: true,
      sessionId,
      title: typeof persisted.title === 'string' && persisted.title !== '' ? persisted.title : sessionId,
      phase,
      jobId,
      original,
      result,
      error: missingJob
        ? '扩写任务已失效,请重新生成'
        : typeof persisted.error === 'string' ? persisted.error : '',
      showResult: persisted.showResult === true || result !== '',
      resultStale: persisted.resultStale === true,
      stopped: persisted.stopped === true,
      model: { status: 'loading', session: null, effective: null, source: 'none' },
      modelChoice: null,
      modelSaving: false,
      modelCatalog: { status: 'idle', groups: [], error: '' },
      composerChanged: false,
      composerResourcesChanged: false,
      composerPhase: 'plain',
      references: sanitizeExpandReferences(persisted.references),
      baseDraft,
      baselineAttachmentIds: Array.isArray(persisted.baselineAttachmentIds)
        ? persisted.baselineAttachmentIds.filter((id) => typeof id === 'string')
        : [],
      expectedAttachmentCount,
      attachmentBaselineStrict: false,
      autoSendPending: phase === 'result' && persisted.autoSendPending === true,
      autoSendRemainingMs: 0,
      focusReason: 'restore',
    }
    restoredAwaitingDraft = baseDraft !== ''
    acquireComposer(sessionId, {})
    if (state.autoSendPending) {
      autoSendDeadline = persistedDueAt > 0 ? persistedDueAt : Date.now() + autoSendDelay
    }
    const live = readComposerSnapshot()
    const readyToResume = live && typeof live.draft === 'string'
      ? syncRestoredComposer(sessionId, live)
      : true
    publish()
    persistNow()
    ensureConfig()
    beginModelWatch(sessionId)
    refreshModelCatalog()
    if (state.open && state.phase === 'expanding' && state.jobId !== '') resumeExpanding()
    else if (readyToResume && state.open && state.phase === 'result' && state.autoSendPending && composer !== null) {
      maybeResumeAutoSend()
    }
    return true
  }

  function activate() {
    if (!state.open) return
    if (state.modelCatalog.status !== 'ready' && state.modelCatalog.status !== 'loading') refreshModelCatalog()
    if (state.model && state.model.status === 'unavailable') refreshModelInfo(state.sessionId)
  }

  const handlePageSuspend = () => {
    pageSuspended = true
    persistNow()
    if (pageSuspendTimer !== null) clearTimeout(pageSuspendTimer)
    pageSuspendTimer = setTimeout(() => {
      pageSuspendTimer = null
      pageSuspended = false
    }, EXPAND_PAGE_SUSPEND_GRACE_MS)
  }
  const handlePageShow = () => {
    if (!pageSuspended) return
    pageSuspended = false
    if (pageSuspendTimer !== null) {
      clearTimeout(pageSuspendTimer)
      pageSuspendTimer = null
    }
    if (state.open && state.phase === 'expanding' && state.jobId !== '') resumeExpanding()
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', handlePageSuspend)
    window.addEventListener('beforeunload', handlePageSuspend)
    window.addEventListener('pageshow', handlePageShow)
  }

  function dispose() {
    persistNow()
    requestSeq += 1
    modelCatalogSeq += 1
    modelWriteSeq += 1
    abortInFlight()
    stopModelWatch()
    clearAutoSendTimer()
    clearRestoreDraftWatch()
    stopSentDraftCleanup()
    releaseDeferredLeases()
    releaseSessionLease()
    composer = null
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('pagehide', handlePageSuspend)
      window.removeEventListener('beforeunload', handlePageSuspend)
      window.removeEventListener('pageshow', handlePageShow)
    }
    if (pageSuspendTimer !== null) {
      clearTimeout(pageSuspendTimer)
      pageSuspendTimer = null
    }
    if (persistTimer !== null) {
      clearTimeout(persistTimer)
      persistTimer = null
    }
    listeners.clear()
  }

  return {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    ensureConfig, setConfig, setPrompt, cancelPrompt, savePrompt, open, close, focus, syncComposer, setOriginal, editResult, setStyle, setModel,
    expand, cancel, send, cancelAutoSend, dispose, restore, attachComposer, resumeExpanding, activate,
  }
}

const EMPTY_EXPAND_SNAPSHOT = {
  enabled: false, buttonEnabled: false, prompt: '', savedPrompt: '', promptSaving: false,
  open: false, sessionId: '', title: '', phase: 'idle', original: '', result: '', error: '',
  showResult: false, resultStale: false, stopped: false, style: EXPAND_DEFAULT_STYLE,
  model: { status: 'unavailable', session: null, effective: null, source: 'none' },
  modelChoice: null, modelSaving: false,
  modelCatalog: { status: 'idle', groups: [], error: '' },
  composerChanged: false, composerResourcesChanged: false, composerPhase: 'plain',
  autoSendRemainingMs: 0,
}

// 每个会话一个扩写控制器:切换会话/刷新不关闭任务,当前可见悬浮窗跟随当前会话
function createExpandManager({ createController, storage = resolveExpandStateStore() } = {}) {
  const controllers = new Map()
  const listeners = new Set()
  let activeSessionId = ''
  let activeSubscription = null
  let sharedConfig = null
  const fallbackController = createController('')

  function notify() {
    for (const listener of [...listeners]) {
      try { listener() } catch { /* 单个订阅异常不影响其他订阅 */ }
    }
  }

  function forSession(sessionId) {
    let controller = controllers.get(sessionId)
    if (!controller) {
      controller = createController(sessionId)
      if (sharedConfig !== null) controller.setConfig(sharedConfig)
      controllers.set(sessionId, controller)
    }
    return controller
  }

  function setActiveSession(sessionId) {
    const next = typeof sessionId === 'string' ? sessionId : ''
    if (next === activeSessionId) return
    if (activeSubscription !== null) {
      activeSubscription()
      activeSubscription = null
    }
    activeSessionId = next
    const controller = next === '' ? undefined : controllers.get(next)
    if (controller) {
      activeSubscription = controller.subscribe(notify)
      controller.activate?.()
    }
    notify()
  }

  function clearActiveSession(sessionId) {
    if (activeSessionId === sessionId) setActiveSession('')
  }

  function getSnapshot() {
    const controller = activeSessionId === '' ? undefined : controllers.get(activeSessionId)
    return controller ? controller.getSnapshot() : fallbackController.getSnapshot()
  }

  function restoreAll() {
    if (!storage) return
    const keys = []
    try {
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index)
        if (typeof key === 'string' && key.startsWith(EXPAND_STATE_STORAGE_PREFIX)) keys.push(key)
      }
    } catch { return }
    for (const key of keys) {
      const sessionId = key.slice(EXPAND_STATE_STORAGE_PREFIX.length)
      if (sessionId === '') continue
      let persisted
      try {
        persisted = JSON.parse(storage.getItem(key))
      } catch { persisted = null }
      if (!persisted || typeof persisted !== 'object' || persisted.open !== true) {
        try { storage.removeItem(key) } catch { /* 存储不可用不影响运行 */ }
        continue
      }
      const controller = forSession(sessionId)
      try {
        controller.restore(sessionId, persisted)
      } catch {
        try { storage.removeItem(key) } catch { /* 存储不可用不影响运行 */ }
      }
    }
  }

  function reattachAll() {
    for (const [sessionId, controller] of controllers) {
      if (!controller.getSnapshot().open) continue
      try {
        controller.attachComposer(sessionId, {})
      } catch (error) {
        console.warn('[context-manager] 恢复扩写输入框失败', error)
      }
    }
  }

  restoreAll()

  const manager = {
    forSession,
    setActiveSession,
    clearActiveSession,
    restoreAll,
    reattachAll,
    getSnapshot,
    open: (sessionId, options) => {
      const controller = forSession(sessionId)
      setActiveSession(sessionId)
      return controller.open(sessionId, options)
    },
    setConfig: (payload) => {
      sharedConfig = payload
      fallbackController.setConfig(payload)
      for (const controller of controllers.values()) controller.setConfig(payload)
    },
    activateActive: () => {
      const controller = activeSessionId === '' ? undefined : controllers.get(activeSessionId)
      controller?.activate?.()
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose: () => {
      if (activeSubscription !== null) {
        activeSubscription()
        activeSubscription = null
      }
      for (const controller of controllers.values()) controller.dispose()
      fallbackController.dispose()
      controllers.clear()
      listeners.clear()
    },
  }
  for (const name of [
    'ensureConfig', 'setPrompt', 'cancelPrompt', 'savePrompt', 'setOriginal', 'editResult',
    'setStyle', 'setModel', 'expand', 'cancel', 'send', 'cancelAutoSend', 'close', 'focus',
  ]) {
    manager[name] = (...args) => {
      const controller = activeSessionId === '' ? undefined : controllers.get(activeSessionId)
      if (!controller) return name === 'send' || name === 'cancelAutoSend' || name === 'cancel' ? false : undefined
      return controller[name](...args)
    }
  }
  return manager
}

function useExpandSnapshot(controller) {
  const [snap, setSnap] = useState(controller.getSnapshot())
  useEffect(() => {
    const off = controller.subscribe(() => setSnap(controller.getSnapshot()))
    setSnap(controller.getSnapshot())
    return off
  }, [controller])
  return snap
}

// 悬浮窗贴着当前会话的输入区域上方展开:不遮挡输入内容、光标和输入区控件
const EXPAND_OVERLAY_ANCHOR_GAP_PX = 12
const EXPAND_OVERLAY_VIEWPORT_PAD_PX = 12
const EXPAND_OVERLAY_MAX_WIDTH_PX = 520
const EXPAND_OVERLAY_MAX_HEIGHT_PX = 680

function clampExpandPlacement(value, min, max) {
  return Math.min(Math.max(value, min), max)
}

function expandRectOf(element) {
  if (!element || typeof element.getBoundingClientRect !== 'function') return null
  let rect
  try {
    rect = element.getBoundingClientRect()
  } catch {
    return null
  }
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
}

function expandAnchorFromCard(card) {
  const cardRect = expandRectOf(card)
  if (cardRect === null) return null
  const seat = typeof card.closest === 'function' ? card.closest('[data-composer-seat]') : null
  const dock = seat && typeof seat.querySelector === 'function'
    ? seat.querySelector('[data-slot="conversation.input.dock"]')
    : null
  const dockRoots = []
  let dockTop = null
  if (dock !== null) {
    const pending = [dock]
    while (pending.length > 0) {
      const node = pending.pop()
      const rect = expandRectOf(node)
      if (rect !== null) {
        dockRoots.push(node)
        dockTop = dockTop === null ? rect.top : Math.min(dockTop, rect.top)
        continue
      }
      if (node && node.children) {
        for (const child of node.children) pending.push(child)
      }
    }
  }
  return { card, cardRect, seat, dock, dockRoots, dockTop }
}

function expandCardIn(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return null
  for (const card of root.querySelectorAll('[data-composer-card]')) {
    const anchor = expandAnchorFromCard(card)
    if (anchor !== null) return anchor
  }
  return null
}

function findExpandComposer(sessionId) {
  if (typeof document === 'undefined' || !document || sessionId === '') return null
  const triggers = typeof document.querySelectorAll === 'function'
    ? document.querySelectorAll('[data-cx-expand-session]')
    : []
  for (const trigger of triggers) {
    if (!trigger || typeof trigger.getAttribute !== 'function') continue
    if (trigger.getAttribute('data-cx-expand-session') !== sessionId) continue
    const card = typeof trigger.closest === 'function' ? trigger.closest('[data-composer-card]') : null
    const anchor = expandAnchorFromCard(card)
    if (anchor !== null) return anchor
  }
  const roots = typeof document.querySelectorAll === 'function'
    ? document.querySelectorAll('[data-conversation-session]')
    : []
  for (const root of roots) {
    if (!root || typeof root.getAttribute !== 'function') continue
    if (root.getAttribute('data-conversation-session') !== sessionId) continue
    const anchor = expandCardIn(root)
    if (anchor !== null) return anchor
  }
  const active = document.activeElement
  const activeCard = active && typeof active.closest === 'function'
    ? active.closest('[data-composer-card]')
    : null
  if (activeCard) {
    const root = typeof activeCard.closest === 'function'
      ? activeCard.closest('[data-conversation-session]')
      : null
    const rootSession = root && typeof root.getAttribute === 'function'
      ? root.getAttribute('data-conversation-session')
      : null
    if (rootSession === null || rootSession === sessionId) {
      const anchor = expandAnchorFromCard(activeCard)
      if (anchor !== null) return anchor
    }
  }
  return null
}

function findExpandMutationTarget(sessionId) {
  if (typeof document === 'undefined' || !document || sessionId === '') return null
  const triggers = typeof document.querySelectorAll === 'function'
    ? document.querySelectorAll('[data-cx-expand-session]')
    : []
  for (const trigger of triggers) {
    if (!trigger || typeof trigger.getAttribute !== 'function') continue
    if (trigger.getAttribute('data-cx-expand-session') !== sessionId) continue
    const card = typeof trigger.closest === 'function' ? trigger.closest('[data-composer-card]') : null
    const seat = card && typeof card.closest === 'function' ? card.closest('[data-composer-seat]') : null
    if (seat) return seat
    const root = typeof trigger.closest === 'function' ? trigger.closest('[data-conversation-session]') : null
    if (root) return root
  }
  const roots = typeof document.querySelectorAll === 'function'
    ? document.querySelectorAll('[data-conversation-session]')
    : []
  for (const root of roots) {
    if (!root || typeof root.getAttribute !== 'function') continue
    if (root.getAttribute('data-conversation-session') !== sessionId) continue
    const seat = typeof root.querySelector === 'function'
      ? root.querySelector('[data-composer-seat]')
      : null
    return seat || root
  }
  return null
}

function expandHorizontalPlacement(anchor, viewportWidth) {
  const pad = EXPAND_OVERLAY_VIEWPORT_PAD_PX
  const availableWidth = Math.max(0, viewportWidth - pad * 2)
  const width = Math.max(0, Math.min(EXPAND_OVERLAY_MAX_WIDTH_PX, anchor.cardRect.width, availableWidth))
  const maxLeft = Math.max(pad, viewportWidth - width - pad)
  return { left: clampExpandPlacement(anchor.cardRect.left, pad, maxLeft), width }
}

function computeExpandPlacement(anchor, viewportWidth, viewportHeight) {
  const gap = EXPAND_OVERLAY_ANCHOR_GAP_PX
  const pad = EXPAND_OVERLAY_VIEWPORT_PAD_PX
  const { left, width } = expandHorizontalPlacement(anchor, viewportWidth)
  const boundaryTop = anchor.dockTop !== null && anchor.dockTop < anchor.cardRect.top
    ? anchor.dockTop
    : anchor.cardRect.top
  const bottom = Math.max(pad, viewportHeight - boundaryTop + gap)
  const maxHeight = Math.max(0, Math.min(EXPAND_OVERLAY_MAX_HEIGHT_PX, viewportHeight - bottom - pad))
  return { left, top: null, bottom, width, maxHeight }
}

function computeExpandPlacementBelowCard(anchor, viewportWidth, viewportHeight) {
  const gap = EXPAND_OVERLAY_ANCHOR_GAP_PX
  const pad = EXPAND_OVERLAY_VIEWPORT_PAD_PX
  const { left, width } = expandHorizontalPlacement(anchor, viewportWidth)
  const top = Math.max(pad, anchor.cardRect.top + anchor.cardRect.height + gap)
  const maxHeight = Math.max(0, Math.min(EXPAND_OVERLAY_MAX_HEIGHT_PX, viewportHeight - top - pad))
  return { left, top, bottom: null, width, maxHeight }
}

function fallbackExpandPlacement(viewportWidth, viewportHeight) {
  const pad = EXPAND_OVERLAY_VIEWPORT_PAD_PX
  // 无锚点或上下均无可用空间时退回视口;极矮视口压缩留白,仍保留正高度
  const verticalPad = Math.min(pad, Math.max(0, (viewportHeight - 1) / 2))
  const width = Math.min(EXPAND_OVERLAY_MAX_WIDTH_PX, Math.max(0, viewportWidth - pad * 2))
  return {
    left: Math.max(pad, viewportWidth - width - pad),
    top: verticalPad,
    bottom: null,
    width,
    maxHeight: Math.min(EXPAND_OVERLAY_MAX_HEIGHT_PX, Math.max(0, viewportHeight - verticalPad * 2)),
  }
}

function sameExpandPlacement(previous, next) {
  if (previous === null || next === null) return previous === next
  return previous.left === next.left
    && previous.top === next.top
    && previous.bottom === next.bottom
    && previous.width === next.width
    && previous.maxHeight === next.maxHeight
}

function readExpandViewport() {
  const root = typeof document !== 'undefined' && document ? document.documentElement : null
  return {
    width: Math.max(0, (root && root.clientWidth) || window.innerWidth || 0),
    height: Math.max(0, (root && root.clientHeight) || window.innerHeight || 0),
  }
}

function useExpandPlacement(sessionId, open) {
  const [placement, setPlacement] = useState(null)
  useExpandLayoutEffect(() => {
    if (!open || !sessionId || typeof window === 'undefined' || typeof document === 'undefined') {
      setPlacement(null)
      return undefined
    }
    let disposed = false
    const observed = new Set()
    let resizeObserver = null
    let mutationObserver = null
    let mutationTarget = null
    let pendingFrame = null
    let pendingTimer = null

    function scheduleMeasure() {
      if (disposed || pendingFrame !== null || pendingTimer !== null) return
      if (typeof requestAnimationFrame === 'function') {
        pendingFrame = requestAnimationFrame(() => {
          pendingFrame = null
          measure()
        })
      } else {
        pendingTimer = setTimeout(() => {
          pendingTimer = null
          measure()
        }, 0)
      }
    }

    function cancelScheduledMeasure() {
      if (pendingFrame !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(pendingFrame)
      }
      pendingFrame = null
      if (pendingTimer !== null) clearTimeout(pendingTimer)
      pendingTimer = null
    }

    function syncMutationTarget(anchor) {
      if (typeof MutationObserver !== 'function') return
      const target = anchor !== null && anchor.seat !== null
        ? anchor.seat
        : (findExpandMutationTarget(sessionId) || document.body || null)
      if (target === mutationTarget) return
      if (mutationObserver === null) mutationObserver = new MutationObserver(scheduleMeasure)
      else mutationObserver.disconnect()
      mutationTarget = target
      if (target !== null) {
        mutationObserver.observe(target, { childList: true, subtree: true })
      }
    }

    function measure() {
      if (disposed) return
      const viewport = readExpandViewport()
      const anchor = findExpandComposer(sessionId)
      let next = anchor !== null
        ? computeExpandPlacement(anchor, viewport.width, viewport.height)
        : null
      // 上方仍有正高度时继续贴上方并内部滚动,不要把可用空间提前让给兜底
      if (next === null || !(next.maxHeight > 0)) {
        const below = anchor !== null
          ? computeExpandPlacementBelowCard(anchor, viewport.width, viewport.height)
          : null
        next = below !== null && below.maxHeight > 0
          ? below
          : fallbackExpandPlacement(viewport.width, viewport.height)
      }
      setPlacement((previous) => (sameExpandPlacement(previous, next) ? previous : next))
      // dock 弹层按需插拔不改变零高宿主尺寸,结构变化也必须触发重算
      syncMutationTarget(anchor)
      if (typeof ResizeObserver === 'function') {
        if (resizeObserver === null) resizeObserver = new ResizeObserver(() => measure())
        const targets = new Set()
        if (anchor !== null) {
          targets.add(anchor.card)
          if (anchor.seat !== null) targets.add(anchor.seat)
          for (const node of anchor.dockRoots) targets.add(node)
          let node = anchor.card.parentElement
          while (node && node !== document.body && node !== document.documentElement) {
            targets.add(node)
            node = node.parentElement
          }
        }
        for (const target of observed) {
          if (!targets.has(target)) {
            resizeObserver.unobserve(target)
            observed.delete(target)
          }
        }
        for (const target of targets) {
          if (!observed.has(target)) {
            resizeObserver.observe(target)
            observed.add(target)
          }
        }
      }
    }

    measure()
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', measure, true)
    document.addEventListener('scroll', measure, true)
    if (typeof ResizeObserver !== 'function') document.addEventListener('input', measure, true)
    const visualViewport = window.visualViewport
    if (visualViewport && typeof visualViewport.addEventListener === 'function') {
      visualViewport.addEventListener('resize', measure)
      visualViewport.addEventListener('scroll', measure)
    }
    return () => {
      disposed = true
      cancelScheduledMeasure()
      if (mutationObserver !== null) mutationObserver.disconnect()
      window.removeEventListener('resize', measure)
      window.removeEventListener('scroll', measure, true)
      document.removeEventListener('scroll', measure, true)
      document.removeEventListener('input', measure, true)
      if (visualViewport && typeof visualViewport.removeEventListener === 'function') {
        visualViewport.removeEventListener('resize', measure)
        visualViewport.removeEventListener('scroll', measure)
      }
      if (resizeObserver !== null) resizeObserver.disconnect()
    }
  }, [open, sessionId])
  return placement
}

function formatModelRef(value) {
  if (!value || typeof value.provider !== 'string' || typeof value.model !== 'string') return ''
  const provider = value.provider.trim()
  const model = value.model.trim()
  return provider !== '' && model !== '' ? provider + '/' + model : ''
}

function expandModelChoiceValue(value) {
  if (!value || typeof value.provider !== 'string' || typeof value.model !== 'string') return ''
  const provider = value.provider.trim()
  const model = value.model.trim()
  return provider !== '' && model !== '' ? JSON.stringify([provider, model]) : ''
}

function parseExpandModelChoice(value) {
  if (value === '') return { provider: '', model: '' }
  if (typeof value !== 'string') return null
  try {
    const parsed = JSON.parse(value)
    if (!Array.isArray(parsed) || parsed.length !== 2) return null
    const provider = typeof parsed[0] === 'string' ? parsed[0].trim() : ''
    const model = typeof parsed[1] === 'string' ? parsed[1].trim() : ''
    return provider !== '' && model !== '' ? { provider, model } : null
  } catch {
    return null
  }
}

function expandModelInCatalog(groups, value) {
  if (!Array.isArray(groups)) return false
  if (!value || typeof value.provider !== 'string' || typeof value.model !== 'string') return false
  const provider = value.provider.trim()
  const model = value.model.trim()
  if (provider === '' || model === '') return true
  return groups.some((group) => group && group.id === provider
    && Array.isArray(group.models) && group.models.some((entry) => entry && entry.id === model))
}

function countExpandCharacters(value) {
  const text = typeof value === 'string' ? value : ''
  let count = 0
  for (const _ of text) count += 1
  return count
}

async function copyTextToClipboard(text) {
  const nav = typeof window !== 'undefined' && window.navigator ? window.navigator : undefined
  if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
    try {
      await nav.clipboard.writeText(text)
      return true
    } catch { /* Clipboard API 不可用或被拒绝时尝试下一步 */ }
  }
  if (typeof document === 'undefined' || !document || typeof document.createElement !== 'function') return false
  const previous = document.activeElement
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.left = '-9999px'
  area.style.opacity = '0'
  area.style.pointerEvents = 'none'
  document.body.appendChild(area)
  let copied = false
  try {
    if (typeof area.select === 'function') area.select()
    copied = typeof document.execCommand === 'function' && document.execCommand('copy') === true
  } catch {
    copied = false
  } finally {
    area.remove()
    if (previous && typeof previous.focus === 'function') {
      try { previous.focus() } catch { /* 焦点恢复失败不影响复制 */ }
    }
  }
  return copied
}

// 扩写入口注入自身工具排;左侧插槽只渲染隐藏锚点,避免多输入框实例互相覆盖
function expandButtonIcon(doc) {
  const namespace = 'http://www.w3.org/2000/svg'
  const icon = doc.createElement('span')
  icon.className = 'cx-expand-btn__icon'
  icon.setAttribute('aria-hidden', 'true')
  const svg = doc.createElementNS(namespace, 'svg')
  svg.setAttribute('width', '16')
  svg.setAttribute('height', '16')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('focusable', 'false')
  const paths = [
    'M6.6 1.6 7.8 4.9 11.1 6.1 7.8 7.3 6.6 10.6 5.4 7.3 2.1 6.1 5.4 4.9 6.6 1.6Z',
    'M11.4 9.4 12.1 11.2 13.9 11.9 12.1 12.6 11.4 14.4 10.7 12.6 8.9 11.9 10.7 11.2 11.4 9.4Z',
  ]
  for (const d of paths) {
    const path = doc.createElementNS(namespace, 'path')
    path.setAttribute('d', d)
    path.setAttribute('fill', 'currentColor')
    svg.appendChild(path)
  }
  icon.appendChild(svg)
  return icon
}

// 在自身工具排插入入口:优先紧跟历史按钮,历史按钮不存在时紧跟最后一个官方添加按钮
function createExpandButton(doc, row, onClick) {
  const history = row.querySelector('[' + HISTORY_BTN_FLAG + ']')
  const adds = row.querySelectorAll('button[class$="_add"]')
  const anchor = history || adds[adds.length - 1]
  if (!anchor) return null
  const button = doc.createElement('button')
  button.type = 'button'
  button.className = 'cx-expand-btn'
  button.setAttribute(EXPAND_BTN_FLAG, '')
  button.addEventListener('click', onClick)
  button.appendChild(expandButtonIcon(doc))
  row.insertBefore(button, anchor.nextSibling)
  return button
}

// 只从本实例的隐藏锚点向上定位,多输入框同时挂载时各管自己的工具排
function findExpandToolsRow(anchor) {
  for (let node = anchor ? anchor.parentElement : null; node; node = node.parentElement) {
    if (typeof node.className === 'string' && node.className.endsWith(TOOLS_ROW_SUFFIX)) return node
  }
  return null
}

function syncExpandButton(button, state) {
  if (button.getAttribute('data-cx-expand-session') !== state.sessionId) {
    button.setAttribute('data-cx-expand-session', state.sessionId)
  }
  if (button.title !== state.title) button.title = state.title
  if (button.getAttribute('aria-label') !== EXPAND_SHORTCUT_TITLE) {
    button.setAttribute('aria-label', EXPAND_SHORTCUT_TITLE)
  }
  const disabled = Boolean(state.disabled)
  if (button.disabled !== disabled) button.disabled = disabled
}

function ExpandButton({ sessionId, controller, manager, useSession, useSessions, useInput, inputActions }) {
  const snap = useExpandSnapshot(controller)
  useEffect(() => { controller.ensureConfig() }, [controller])
  const selectSession = typeof useSession === 'function' ? useSession : () => false
  const selectSessions = typeof useSessions === 'function' ? useSessions : () => false
  const selectInput = typeof useInput === 'function' ? useInput : () => undefined
  const inputDraft = selectInput((value) => (value && typeof value.draft === 'string' ? value.draft : ''))
  const inputPhase = selectInput((value) => (value && typeof value.phase === 'string' ? value.phase : 'plain'))
  const inputAttachmentIds = selectInput((value) => (
    value && Array.isArray(value.attachmentIds) ? value.attachmentIds : undefined
  ))
  const subagentBySession = selectSession((value) => Boolean(value && value.subagent))
  const subagentByList = selectSessions((value) => Boolean(value && value.byId && value.byId[sessionId] && value.byId[sessionId].origin === 'subagent'))
  const inputAvailable = Boolean(
    inputActions
    && typeof inputActions.setDraft === 'function'
    && typeof inputActions.submit === 'function'
    && typeof useInput === 'function',
  )
  const inputPhaseValue = typeof inputPhase === 'string' ? inputPhase : 'plain'
  const composerRef = useRef({ draft: '', phase: 'plain', attachmentIds: [] })
  composerRef.current = {
    draft: typeof inputDraft === 'string' ? inputDraft : '',
    phase: inputPhaseValue,
    attachmentIds: Array.isArray(inputAttachmentIds) ? inputAttachmentIds : [],
  }
  const canOpen = Boolean(snap.enabled && sessionId && inputAvailable && inputPhaseValue === 'plain' && !subagentBySession && !subagentByList)
  const anchorRef = useRef(null)
  const triggerScanRef = useRef(null)
  const triggerOpenRef = useRef(() => {})
  const triggerVisibleRef = useRef(false)
  const triggerStateRef = useRef({ sessionId: '', title: EXPAND_SHORTCUT_TITLE, disabled: true })
  triggerVisibleRef.current = Boolean(
    snap.enabled && snap.buttonEnabled !== false
    && sessionId && inputAvailable && !subagentBySession && !subagentByList,
  )
  triggerStateRef.current = {
    sessionId,
    title: inputPhaseValue === 'plain' ? EXPAND_SHORTCUT_TITLE : EXPAND_BUSY_TITLE,
    disabled: !canOpen,
  }
  triggerOpenRef.current = () => {
    if (!canOpen) return
    controller.open(sessionId, {
      original: composerRef.current.draft,
      phase: composerRef.current.phase,
      inputActions,
      readComposer: () => ({
        draft: composerRef.current.draft,
        phase: composerRef.current.phase,
        attachmentIds: composerRef.current.attachmentIds,
      }),
    })
  }

  useEffect(() => {
    if (!manager) return undefined
    if (typeof manager.setActiveSession === 'function') manager.setActiveSession(sessionId)
    return () => {
      if (typeof manager.clearActiveSession === 'function') manager.clearActiveSession(sessionId)
    }
  }, [manager, sessionId])

  useEffect(() => {
    if (typeof controller.attachComposer !== 'function') return
    controller.attachComposer(sessionId, {
      inputActions,
      readComposer: () => ({
        draft: composerRef.current.draft,
        phase: composerRef.current.phase,
        attachmentIds: composerRef.current.attachmentIds,
      }),
    })
  }, [controller, sessionId, inputActions])

  useEffect(() => {
    if (snap.open) {
      controller.syncComposer(sessionId, {
        draft: inputDraft,
        phase: inputPhaseValue,
        attachmentIds: composerRef.current.attachmentIds,
      })
    }
  }, [controller, sessionId, snap.open, inputDraft, inputPhaseValue, inputAttachmentIds])

  // Alt+: 打开并带入草稿/聚焦当前编辑区;Alt+Enter: 主输入框一键扩写(打开并生成),
  // 已有结果时发送,等价于 Alt+: 后按 Ctrl/⌘+Enter
  useEffect(() => {
    if (!snap.enabled || !sessionId || !inputAvailable || subagentBySession || subagentByList) return undefined
    function onKeyDown(event) {
      if (isExpandSendShortcut(event)) {
        if (event.defaultPrevented) return
        const active = document.activeElement
        if (!isComposerInputFocused(active)) return
        event.preventDefault()
        event.stopPropagation()
        if (event.repeat) return
        const current = controller.getSnapshot()
        if (!current.open) {
          if (composerRef.current.phase !== 'plain') return
          if (controller.open(sessionId, {
            original: composerRef.current.draft,
            phase: composerRef.current.phase,
            inputActions,
            readComposer: () => ({
              draft: composerRef.current.draft,
              phase: composerRef.current.phase,
              attachmentIds: composerRef.current.attachmentIds,
            }),
          })) {
            controller.expand()
          }
          return
        }
        if (current.sessionId !== sessionId) return
        if (current.phase === 'result' || (current.phase === 'failed' && current.result.trim() !== '')) {
          controller.send()
        } else if (current.phase === 'draft' || current.phase === 'failed') {
          controller.expand()
        }
        return
      }
      if (!isExpandShortcut(event)) return
      const current = controller.getSnapshot()
      if (current.open) {
        const active = document.activeElement
        if (current.sessionId !== sessionId || !isExpandFocusArea(active)) return
        event.preventDefault()
        event.stopPropagation()
        if (active && active.id === EXPAND_ORIGINAL_ID) controller.focus('original')
        else if (active && active.id === EXPAND_RESULT_ID) controller.focus('result')
        else controller.focus()
        return
      }
      if (!isComposerInputFocused(document.activeElement)) return
      const composerState = composerRef.current
      if (composerState.phase !== 'plain') return
      event.preventDefault()
      event.stopPropagation()
      controller.open(sessionId, {
        original: composerState.draft,
        phase: composerState.phase,
        inputActions,
        readComposer: () => ({
          draft: composerRef.current.draft,
          phase: composerRef.current.phase,
          attachmentIds: composerRef.current.attachmentIds,
        }),
      })
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [controller, sessionId, snap.enabled, inputAvailable, inputActions, subagentBySession, subagentByList])

  // 工具排重建由共享扫描补注;开关/会话/能力/处理中状态变化时主动对账
  useEffect(() => {
    let injected = null
    function removeOwn() {
      if (injected === null) return
      injected.remove()
      injected = null
    }
    function sync() {
      if (!triggerVisibleRef.current) {
        removeOwn()
        return
      }
      const row = findExpandToolsRow(anchorRef.current)
      if (row === null) {
        removeOwn()
        return
      }
      if (injected !== null && injected.isConnected && injected.parentElement === row) {
        syncExpandButton(injected, triggerStateRef.current)
        return
      }
      removeOwn()
      injected = createExpandButton(document, row, () => triggerOpenRef.current())
      if (injected) syncExpandButton(injected, triggerStateRef.current)
    }
    triggerScanRef.current = sync
    const unsubscribe = subscribeMutationScan(sync)
    sync()
    return () => {
      triggerScanRef.current = null
      unsubscribe()
      removeOwn()
    }
  }, [])
  useEffect(() => {
    if (triggerScanRef.current) triggerScanRef.current()
  }, [snap.enabled, snap.buttonEnabled, sessionId, inputAvailable, subagentBySession, subagentByList, inputPhaseValue, canOpen])

  return h('span', {
    ref: anchorRef,
    [EXPAND_ANCHOR_FLAG]: '',
    hidden: true,
    'aria-hidden': 'true',
    style: { display: 'none' },
  })
}

function ExpandOverlay({ controller, useDocumentPortal }) {
  const snap = useExpandSnapshot(controller)
  const usePortal = typeof useDocumentPortal === 'function' ? useDocumentPortal : () => null
  const Portal = usePortal()
  const originalRef = useRef(null)
  const resultRef = useRef(null)
  const handledFocusSeqRef = useRef(0)
  const placement = useExpandPlacement(snap.sessionId, snap.open)
  const expanding = snap.phase === 'expanding'
  const [promptOpen, setPromptOpen] = useState(false)
  const promptToggleRef = useRef(null)

  useEffect(() => {
    if (!snap.open) setPromptOpen(false)
  }, [snap.open])

  // 打开、快捷键再次聚焦与流式完成时把焦点落到对应编辑区;
  // 打开聚焦必须等浮窗定位完成且目标可编辑, 同一聚焦请求只消费一次
  useEffect(() => {
    if (!snap.open) {
      handledFocusSeqRef.current = 0
      return
    }
    const focusSeq = snap.focusSeq
    if (handledFocusSeqRef.current === focusSeq) return
    if (placement === null) return
    const target = snap.focusTarget === 'result' ? resultRef.current : originalRef.current
    // 流式完成不打断正在编辑的用户
    if (snap.focusReason === 'result') {
      const active = document.activeElement
      if (isEditableElement(active)) {
        handledFocusSeqRef.current = focusSeq
        return
      }
      const inside = active && typeof active.closest === 'function' && active.closest('.cx-expand')
      if (!inside) {
        handledFocusSeqRef.current = focusSeq
        return
      }
    }
    // 打开聚焦只在目标文本区可编辑时落到其上, 定位后仍只读则跳过本次请求
    if (snap.focusReason === 'open' && !isEditableExpandField(target)) {
      handledFocusSeqRef.current = focusSeq
      return
    }
    if (!target || typeof target.focus !== 'function') return
    target.focus()
    if (typeof target.setSelectionRange === 'function') {
      const length = typeof target.value === 'string' ? target.value.length : 0
      try { target.setSelectionRange(length, length) } catch { /* 非文本控件 */ }
    }
    if (snap.focusReason !== 'open' || document.activeElement === target) {
      handledFocusSeqRef.current = focusSeq
    }
  }, [snap.open, snap.focusSeq, snap.focusTarget, snap.focusReason, placement])

  useEffect(() => {
    if (snap.open || snap.focusReason !== 'sent') return
    const active = document.activeElement
    if (!active || active === document.body || !active.isConnected) focusComposerInput()
  }, [snap.open, snap.focusReason, snap.focusSeq])

  useEffect(() => {
    if (!snap.open) return undefined
    function onKeyDown(event) {
      if (event.isComposing || event.defaultPrevented || event.key !== 'Escape') return
      if (!isExpandFocusArea(document.activeElement)) return
      event.preventDefault()
      event.stopPropagation()
      controller.close()
      focusComposerInput()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [snap.open, controller])

  useEffect(() => {
    if (!snap.open) return undefined
    function onSendShortcut(event) {
      if (event.defaultPrevented || !isExpandSendShortcut(event)) return
      const active = document.activeElement
      if (!isExpandFocusArea(active)) return
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat) return
      if (isComposerInputFocused(active)) {
        const current = controller.getSnapshot()
        if (current.phase === 'result' || (current.phase === 'failed' && current.result.trim() !== '')) {
          sendWithFocus()
        } else if (current.phase === 'draft' || current.phase === 'failed') {
          controller.expand()
        }
        return
      }
      sendWithFocus()
    }
    document.addEventListener('keydown', onSendShortcut, true)
    return () => document.removeEventListener('keydown', onSendShortcut, true)
  }, [snap.open, controller])

  useEffect(() => {
    if (!snap.open || snap.phase !== 'expanding') return
    const target = resultRef.current
    if (target && document.activeElement === target) target.scrollTop = target.scrollHeight
  }, [snap.open, snap.phase, snap.result])

  if (!snap.open) return null
  const composerReady = snap.composerPhase === 'plain'
  const style = normalizeExpandStyleOption(snap.style)
  const modelInfo = snap.model && typeof snap.model === 'object' ? snap.model : { status: 'unavailable' }
  const modelSession = formatModelRef(modelInfo.session)
  const modelEffective = formatModelRef(modelInfo.effective)
  const modelLoading = modelInfo.status === 'loading'
  const modelValue = modelLoading ? '加载中…' : modelSession || '暂不可用'
  let modelDetail = ''
  if (!modelLoading && modelEffective !== '') {
    if (modelInfo.source === 'override') modelDetail = '扩写使用 ' + modelEffective + '(自定义)'
    else if (modelInfo.source === 'history') modelDetail = '最近请求回退 ' + modelEffective
    else if (modelSession === '') modelDetail = '扩写模型 ' + modelEffective
  }
  const modelCatalog = snap.modelCatalog && typeof snap.modelCatalog === 'object'
    ? snap.modelCatalog
    : { status: 'idle', groups: [], error: '' }
  const modelGroups = Array.isArray(modelCatalog.groups) ? modelCatalog.groups : []
  const modelChoice = snap.modelChoice && typeof snap.modelChoice === 'object' ? snap.modelChoice : null
  const modelChoiceValue = expandModelChoiceValue(modelChoice)
  const modelCatalogLoading = modelCatalog.status === 'loading'
  const canChangeModel = !expanding && !snap.modelSaving
    && modelChoice !== null && !modelCatalogLoading
  const modelOptions = [
    h('option', {
      key: 'follow',
      value: '',
    }, modelSession === '' ? '跟随当前会话' : '跟随当前会话（' + modelSession + '）'),
  ]
  if (modelChoiceValue !== '' && !expandModelInCatalog(modelGroups, modelChoice)) {
    modelOptions.push(h('option', { key: 'custom', value: modelChoiceValue },
      formatModelRef(modelChoice) + '（自定义）'))
  }
  if (modelCatalog.status === 'loading') {
    modelOptions.push(h('option', { key: 'catalog-loading', disabled: true }, '模型目录加载中…'))
  } else if (modelCatalog.status === 'error') {
    modelOptions.push(h('option', { key: 'catalog-error', disabled: true }, '模型目录加载失败,请关闭后重试'))
  } else if (modelCatalog.status === 'unavailable') {
    modelOptions.push(h('option', { key: 'catalog-unavailable', disabled: true }, '模型目录不可用'))
  } else if (modelCatalog.status === 'ready' && modelGroups.length === 0) {
    modelOptions.push(h('option', { key: 'catalog-empty', disabled: true }, '模型目录暂无可用模型'))
  }
  for (const group of modelGroups) {
    modelOptions.push(h('optgroup', {
      key: 'provider:' + group.id,
      label: group.name || group.id,
    }, group.models.map((entry) => h('option', {
      key: group.id + ':' + entry.id,
      value: expandModelChoiceValue({ provider: group.id, model: entry.id }),
    }, entry.name || entry.id))))
  }
  const modelSelectTitle = snap.modelSaving
    ? '正在保存扩写模型'
    : modelChoice === null
      ? '扩写模型信息加载中'
      : modelCatalog.status === 'loading'
        ? '模型目录加载中'
        : modelCatalog.status === 'error'
          ? '模型目录加载失败: ' + (modelCatalog.error || '请关闭后重试')
          : modelCatalog.status === 'unavailable'
            ? '模型目录不可用'
            : modelCatalog.status === 'ready' && modelGroups.length === 0
              ? '模型目录暂无可用模型'
              : modelInfo.status === 'unavailable'
                ? '当前会话模型不可用,请选择扩写模型'
                : modelChoiceValue === ''
                  ? '跟随当前会话模型' + (modelSession === '' ? '' : ': ' + modelSession)
                  : '下次扩写使用: ' + formatModelRef(modelChoice)
  const selectModel = (event) => {
    const next = parseExpandModelChoice(event.target.value)
    if (next === null) return
    Promise.resolve(controller.setModel(next.provider, next.model)).then(
      (saved) => { if (!saved) toast('切换扩写模型失败', { kind: 'error' }) },
      () => toast('切换扩写模型失败', { kind: 'error' }),
    )
  }
  const canSend = snap.phase === 'result' && snap.result.trim() !== ''
    && !snap.composerChanged && !snap.composerResourcesChanged && composerReady
  const canExpand = !expanding && snap.original.trim() !== ''
  const canCopy = !expanding && snap.result.trim() !== ''
  const autoSendSeconds = snap.autoSendRemainingMs > 0 ? Math.ceil(snap.autoSendRemainingMs / 1000) : 0
  let status = ''
  if (expanding) status = '正在扩写…'
  else if (snap.stopped) {
    status = snap.resultStale && snap.result.trim() !== ''
      ? '原文已修改,结果可能已过期,编辑结果或重新生成后再发送'
      : snap.result.trim() === '' ? '已停止生成,可重新生成' : '已停止生成,可编辑结果后发送'
  } else if (snap.phase === 'failed') {
    status = snap.resultStale && snap.result.trim() !== ''
      ? '原文已修改,结果可能已过期,编辑结果或重新生成后再发送'
      : '扩写失败,可重试'
  } else if (snap.composerChanged) status = '输入框内容已变化,已停止自动发送'
  else if (snap.composerResourcesChanged) status = '输入框附件已变化,已停止自动发送'
  else if (!composerReady) status = '输入框正在处理中,暂不能发送'
  else if (snap.phase === 'result') {
    status = snap.resultStale
      ? '原文已修改,结果可能已过期,可重新生成'
      : autoSendSeconds > 0
        ? '即将自动发送,点「修改」可取消并编辑结果'
        : '已生成,点「发送」或按 Ctrl/⌘+Enter 或 ' + EXPAND_SEND_SHORTCUT.label + ' 发送'
  } else if (snap.showResult) status = '结果为空,可重新生成'
  else if (snap.original.trim() === '') status = '输入框为空,可直接在这里输入'
  const sendTitle = snap.composerChanged
    ? '输入框内容已变化,关闭后重新打开'
    : snap.composerResourcesChanged
      ? '输入框附件已变化,关闭后重新打开'
    : !composerReady
      ? '输入框正在处理中'
      : snap.phase === 'expanding'
        ? '正在扩写'
        : snap.stopped
          ? snap.result.trim() === '' ? '请先生成结果' : '编辑结果或重新生成后再发送'
          : snap.phase === 'failed'
            ? snap.result.trim() === '' ? '请先生成结果' : '编辑结果或重新生成后再发送'
            : snap.result.trim() === ''
              ? '请先生成结果'
              : autoSendSeconds > 0 ? '立即发送扩写结果' : '发送扩写结果'

  function closeWithFocus() {
    controller.close()
    focusComposerInput()
  }
  function sendWithFocus() {
    if (controller.send()) focusComposerInput()
  }
  function expandNow() {
    controller.expand()
  }
  function copyResult() {
    if (!canCopy) return
    copyTextToClipboard(snap.result).then((copied) => {
      if (copied) toast('已复制扩写结果')
      else toast('复制失败,请手动选择结果文本', { kind: 'error' })
    }).catch((error) => {
      toast('复制失败: ' + expandErrorText(error), { kind: 'error' })
    })
  }

  function savePromptConfig() {
    Promise.resolve()
      .then(() => controller.savePrompt())
      .then((result) => {
        if (result && result.ok) {
          toast('扩写配置已保存')
          return
        }
        toast('保存失败: ' + (result && result.error ? result.error : '未知错误'), { kind: 'error' })
      }, (error) => {
        toast('保存失败: ' + expandErrorText(error), { kind: 'error' })
      })
  }
  function cancelPromptConfig() {
    if (!controller.cancelPrompt()) return
    setPromptOpen(false)
    const toggle = promptToggleRef.current
    if (toggle && typeof toggle.focus === 'function') toggle.focus()
  }

  const originalSection = h('section', { className: 'cx-expand__section' },
    h('div', { className: 'cx-expand__label-row' },
      h('label', { className: 'cx-expand__label', htmlFor: EXPAND_ORIGINAL_ID }, '原文'),
      h('span', { className: 'cx-expand__hint' },
        countExpandCharacters(snap.original) + ' 字符 · Ctrl/⌘+Enter 生成'),
    ),
    h('textarea', {
      id: EXPAND_ORIGINAL_ID,
      ref: originalRef,
      className: 'cx-expand__text',
      value: snap.original,
      readOnly: expanding,
      placeholder: '输入原文…',
      'aria-label': '原文',
      onChange: (event) => controller.setOriginal(event.target.value),
      onKeyDown: (event) => {
        if (event.isComposing) return
        if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return
        event.preventDefault()
        expandNow()
      },
    }),
  )
  const resultSection = snap.showResult
    ? h('section', { className: 'cx-expand__section' },
      h('div', { className: 'cx-expand__label-row' },
        h('label', { className: 'cx-expand__label', htmlFor: EXPAND_RESULT_ID }, '扩写结果'),
        h('span', { className: 'cx-expand__hint' },
          countExpandCharacters(snap.result) + ' 字符 · Ctrl/⌘+Enter 或 '
          + EXPAND_SEND_SHORTCUT.label + ' 发送'),
      ),
      h('textarea', {
        id: EXPAND_RESULT_ID,
        ref: resultRef,
        className: 'cx-expand__text cx-expand__text--result',
        value: snap.result,
        readOnly: expanding,
        placeholder: expanding && snap.result === '' ? '正在生成…' : '扩写结果',
        'aria-label': '扩写结果',
        onChange: (event) => controller.editResult(event.target.value),
        onKeyDown: (event) => {
          if (event.isComposing) return
          if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return
          event.preventDefault()
          if (canSend) sendWithFocus()
        },
      }),
    )
    : null

  const styleRow = h('div', {
    className: 'cx-expand__control-row', role: 'group', 'aria-label': '扩写风格',
  },
    h('span', { className: 'cx-expand__control-label' }, '扩写风格'),
    h('div', { className: 'cx-expand__style-options' },
      EXPAND_STYLE_OPTIONS.map((option) => h('button', {
        key: option.id,
        type: 'button',
        className: 'cx-expand__pill' + (style === option.id ? ' cx-expand__pill--on' : ''),
        'aria-pressed': style === option.id,
        disabled: expanding,
        onClick: () => controller.setStyle(option.id),
      }, option.label)),
    ),
  )
  const promptLabel = promptOpen
    ? h('label', {
      id: EXPAND_PROMPT_LABEL_ID,
      className: 'cx-expand__control-label',
      htmlFor: EXPAND_PROMPT_ID,
    }, '扩写提示词')
    : h('span', {
      id: EXPAND_PROMPT_LABEL_ID,
      className: 'cx-expand__control-label',
    }, '扩写提示词')
  const promptRow = h('div', { className: 'cx-expand__control-row' },
    promptLabel,
    h('button', {
      ref: promptToggleRef,
      type: 'button',
      className: 'cx-expand__prompt-toggle',
      'aria-expanded': promptOpen,
      'aria-controls': promptOpen ? EXPAND_PROMPT_PANEL_ID : undefined,
      'aria-label': promptOpen ? '收起扩写提示词' : '编辑扩写提示词',
      title: promptOpen ? '收起扩写提示词' : '编辑扩写提示词',
      onClick: () => setPromptOpen(!promptOpen),
    }, promptOpen ? '收起' : '编辑'),
  )
  const promptPanel = promptOpen
    ? h('section', {
      id: EXPAND_PROMPT_PANEL_ID,
      className: 'cx-expand__section cx-expand__prompt-panel',
      'aria-labelledby': EXPAND_PROMPT_LABEL_ID,
    },
      h('textarea', {
        id: EXPAND_PROMPT_ID,
        className: 'cx-expand__text cx-expand__prompt-text',
        value: typeof snap.prompt === 'string' ? snap.prompt : '',
        readOnly: expanding || snap.promptSaving,
        onChange: (event) => controller.setPrompt(event.target.value),
      }),
      h('div', { className: 'cx-expand__prompt-actions' },
        h('button', {
          type: 'button',
          className: 'cx-expand__btn cx-expand__btn--ghost cx-expand__prompt-cancel',
          disabled: expanding || snap.promptSaving,
          onClick: cancelPromptConfig,
        }, '取消'),
        h('button', {
          type: 'button',
          className: 'cx-expand__btn cx-expand__prompt-save',
          disabled: expanding || snap.promptSaving,
          'aria-label': snap.promptSaving ? '保存扩写配置中' : '保存扩写配置',
          onClick: savePromptConfig,
        }, snap.promptSaving ? '保存中…' : '保存'),
      ),
    )
    : null
  const modelSelectRow = h('div', { className: 'cx-expand__control-row' },
    h('label', {
      className: 'cx-expand__control-label',
      htmlFor: EXPAND_MODEL_SELECT_ID,
    }, '扩写模型'),
    h('select', {
      id: EXPAND_MODEL_SELECT_ID,
      className: 'cx-expand__model-select',
      value: modelChoiceValue,
      disabled: !canChangeModel,
      title: modelSelectTitle,
      onChange: selectModel,
    }, modelOptions),
  )
  const modelTitle = modelDetail === '' ? modelValue : modelValue + ' ' + modelDetail
  const modelRow = h('div', { className: 'cx-expand__model', title: modelTitle },
    h('span', { className: 'cx-expand__model-label' }, '当前会话模型'),
    h('span', {
      className: 'cx-expand__model-value', title: modelValue, 'aria-live': 'polite',
    }, modelValue),
    modelDetail !== '' ? h('span', {
      className: 'cx-expand__model-detail', title: modelDetail,
    }, modelDetail) : null,
  )
  const placementStyle = placement === null
    ? { visibility: 'hidden' }
    : {
      left: placement.left + 'px',
      top: placement.top === null ? 'auto' : placement.top + 'px',
      bottom: placement.bottom === null ? 'auto' : placement.bottom + 'px',
      width: placement.width + 'px',
      maxHeight: placement.maxHeight + 'px',
      right: 'auto',
      visibility: 'visible',
    }
  const actionLabel = expanding ? '停止' : snap.showResult ? '重新生成' : '生成'
  const actionTitle = expanding
    ? '停止生成并保留已经生成的部分'
    : snap.original.trim() === '' ? '请先输入原文' : '生成扩写结果'
  const content = h('div', {
    className: 'cx-expand', role: 'dialog', 'aria-label': '提示词扩写', style: placementStyle,
  },
    h('div', { className: 'cx-expand__header' },
      h('div', { className: 'cx-expand__heading' },
        h('span', { className: 'cx-expand__title', title: snap.title }, '扩写 · ' + snap.title),
        h('span', { className: 'cx-expand__subtitle' }, '读取输入框草稿;生成完成后自动发送,可点「修改」取消'),
        modelRow,
      ),
      h('button', {
        type: 'button',
        className: 'cx-expand__close',
        title: '关闭 (Esc)',
        'aria-label': '关闭扩写窗口',
        onClick: closeWithFocus,
      }, '关闭'),
    ),
    h('div', { className: 'cx-expand__body' }, modelSelectRow, styleRow, promptRow, promptPanel, originalSection, resultSection),
    snap.error !== '' ? h('div', { className: 'cx-expand__error', role: 'alert' }, snap.error) : null,
    h('div', { className: 'cx-expand__footer' },
      status !== '' ? h('div', { className: 'cx-expand__status', 'aria-live': 'polite' },
        expanding ? h('span', { className: 'cx-expand__spinner', 'aria-hidden': 'true' }) : null,
        status) : null,
      h('div', { className: 'cx-expand__actions' },
        h('button', {
          type: 'button',
          className: 'cx-expand__btn cx-expand__btn--ghost',
          disabled: expanding ? false : !canExpand,
          title: actionTitle,
          onClick: expanding ? () => controller.cancel() : expandNow,
        }, actionLabel),
        h('button', {
          type: 'button',
          className: 'cx-expand__btn cx-expand__btn--ghost',
          disabled: !canCopy,
          title: canCopy ? '复制当前结果到剪贴板' : expanding ? '生成中,稍后可复制' : '暂无可复制结果',
          onClick: copyResult,
        }, '复制结果'),
        autoSendSeconds > 0 ? h('button', {
          type: 'button',
          className: 'cx-expand__btn cx-expand__btn--ghost',
          title: '取消自动发送并聚焦结果编辑',
          onClick: () => controller.cancelAutoSend(),
        }, '修改') : null,
        h('button', {
          type: 'button',
          className: 'cx-expand__btn',
          disabled: !canSend,
          title: sendTitle,
          onClick: sendWithFocus,
        }, autoSendSeconds > 0 ? '发送 (' + autoSendSeconds + 's)' : '发送'),
      ),
    ),
  )
  return Portal ? h(Portal, null, content) : content
}

// 启停开关行工厂:同一结构(受控 checkbox + cx-switch 形态),值存宿主 settings,
// 切换经本插件路由中转,变更刷新页面生效;field 指定接口字段,默认 enabled
function switchRow(url, label, title, okText, field = 'enabled') {
  function Row() {
    const [enabled, setEnabled] = useState(null)
    useEffect(() => {
      api(url)
        .then((payload) => setEnabled(payload ? payload[field] !== false : true))
        .catch(() => setEnabled(true))
    }, [])
    // 受控 checkbox:onChange 内同步落 state(异步确认会让 DOM 与渲染竞态,
    // 视觉慢一拍),服务端响应仅用于失败回滚
    const flip = (event) => {
      const next = event.target.checked
      setEnabled(next)
      api(url, { method: 'POST', body: JSON.stringify({ [field]: next }) })
        .then((payload) => {
          toast(okText + (payload && payload[field] !== false ? '已启用' : '已停用') + ',刷新页面后生效')
        })
        .catch(() => {
          setEnabled(!next)
          toast('切换失败', { kind: 'error' })
        })
    }
    return h('label', { className: 'cx-switch', title },
      h('input', { type: 'checkbox', checked: enabled !== false, onChange: flip }),
      h('span', { className: 'cx-switch__track' }, h('span', { className: 'cx-switch__thumb' })),
      h('span', { className: 'cx-switch__label', onClick: (event) => event.preventDefault() }, label),
    )
  }
  return Row
}

const HistorySwitchRow = switchRow(HISTORY_ENABLED_URL, '历史输入浮层(Alt+↑)', HISTORY_SWITCH_TITLE, '历史输入浮层')
const HistoryButtonSwitchRow = switchRow(HISTORY_BUTTON_ENABLED_URL, '输入框历史按钮', HISTORY_BUTTON_SWITCH_TITLE, '输入框历史按钮')
const SteerSwitchRow = switchRow(STEER_ENABLED_URL, '插话撤回', STEER_SWITCH_TITLE, '插话撤回')
const ForkSwitchRow = switchRow(FORK_ENABLED_URL, '对话 fork', FORK_SWITCH_TITLE, '对话 fork')
const ForkAutoResendSwitchRow = switchRow(FORK_AUTO_RESEND_URL, '分叉后自动重发', FORK_AUTO_RESEND_SWITCH_TITLE, '分叉后自动重发')
const CopySidSwitchRow = switchRow(COPY_SID_ENABLED_URL, '标题栏复制 sessionId', COPY_SID_SWITCH_TITLE, '标题栏复制 sessionId')
const CloneSwitchRow = switchRow(CLONE_ENABLED_URL, '克隆仓库按钮', CLONE_SWITCH_TITLE, '克隆仓库按钮')
const EXPAND_SWITCH_TITLE = '在输入框按 Alt+: 唤起提示词扩写悬浮窗(:; 键,Shift 与否均可),或点击输入框工具排历史按钮旁的扩写图标按钮;打开时读取输入框当前草稿,生成完成后自动发送,倒计时 ' + EXPAND_AUTO_SEND_SECONDS + ' 秒内可点「修改」取消并编辑结果;子会话不显示入口。停用后快捷键与按钮整体关闭;图标显示可在下方单独开关,刷新页面生效。'
const EXPAND_BUTTON_SWITCH_TITLE = '输入框工具排历史按钮旁的提示词扩写图标按钮;关闭仅隐藏图标,Alt+: 快捷键与悬浮窗不受影响;变更刷新页面生效。'
const ExpandSwitchRow = switchRow(EXPAND_CONFIG_URL, EXPAND_SHORTCUT_TITLE, EXPAND_SWITCH_TITLE, '提示词扩写')
const ExpandButtonSwitchRow = switchRow(EXPAND_CONFIG_URL, '输入框扩写图标', EXPAND_BUTTON_SWITCH_TITLE, '输入框扩写图标', 'buttonEnabled')

// 「插件」设置页卡片:与同槽位插件卡一致的折叠卡(header 展开/收起 + body);
// 采用 L1 卡形制(layer-1 底 + 0.5px 描边 + radius-md),不镜像官方卡的固定像素值
function ContextPanel() {
  const [open, setOpen] = useState(false)
  return h('div', { className: 'cx-card' + (open ? ' cx-card--open' : '') },
    h('button', { type: 'button', className: 'cx-card__header', 'aria-expanded': open, onClick: () => setOpen(!open) },
      h('span', { className: 'cx-card__head-text' },
        h('span', { className: 'cx-card__name' }, '对话增强'),
        h('span', { className: 'cx-card__description' }, '历史输入、对话操作、会话与工作区、提示词扩写的启停'),
      ),
      h('span', { className: 'cx-card__chevron', 'aria-hidden': 'true' },
        h('svg', { width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none' },
          h('path', { d: 'M3.5 5.25L7 8.75L10.5 5.25', stroke: 'currentColor', strokeWidth: '1.2', strokeLinecap: 'round', strokeLinejoin: 'round' }),
        ),
      ),
    ),
    open && h('div', { className: 'cx-card__body' },
      h('span', { className: 'cx-panel__hint' }, '开关变更刷新页面后生效。'),
      h('div', { className: 'cx-group' },
        h('h4', { className: 'cx-group__title' }, '历史输入'),
        h('div', { className: 'cx-group__rows' }, h(HistorySwitchRow)),
        h('div', { className: 'cx-group__children' }, h(HistoryButtonSwitchRow)),
      ),
      h('div', { className: 'cx-group' },
        h('h4', { className: 'cx-group__title' }, '对话操作'),
        h('div', { className: 'cx-group__rows' }, h(SteerSwitchRow), h(ForkSwitchRow)),
        h('div', { className: 'cx-group__children' }, h(ForkAutoResendSwitchRow)),
      ),
      h('div', { className: 'cx-group' },
        h('h4', { className: 'cx-group__title' }, '会话与工作区'),
        h('div', { className: 'cx-group__rows' }, h(CopySidSwitchRow), h(CloneSwitchRow)),
      ),
      h('div', { className: 'cx-group' },
        h('h4', { className: 'cx-group__title' }, '提示词扩写'),
        h('div', { className: 'cx-group__rows' }, h(ExpandSwitchRow)),
        h('div', { className: 'cx-group__children' }, h(ExpandButtonSwitchRow)),
      ),
    ),
  )
}

    return {
      // 主 inject 只声明历史/撤回/设置卡/克隆/扩写共用的服务面;fork 的
      // remote.session、模型目录的 remote + remote.models 放进 apply 内独立的
      // ctx.inject 子面——旧宿主缺对应 namespace 时只有对应能力降级,其余照常工作
      inject: ['slots', 'sessions', 'workspaces', 'uiWorkspace'],
      apply(ctx) {
        const uiWorkspace = ctx.get('uiWorkspace')
        const sessions = ctx.get('sessions')
        const workspaces = ctx.get('workspaces')
        let remoteModelCatalogLoader = null
        // 扩写目标会话的输入面:保留会话作用域与输入壳(含浏览器附件),
        // 切会话/隐藏悬浮窗后仍可写稿并提交;旧宿主缺服务时退回当前插槽输入面
        const acquireExpandInput = (sessionId) => {
          let reference = null
          if (sessions && typeof sessions.retain === 'function') {
            try {
              reference = sessions.retain(sessionId, { source: 'context-manager.expand', connection: false })
              if (reference && reference.ready && typeof reference.ready.catch === 'function') {
                reference.ready.catch(() => {})
              }
            } catch (error) {
              console.warn('[context-manager] 保留扩写目标会话失败', error)
              reference = null
            }
          }
          let scope
          let conversation
          try {
            scope = sessions && typeof sessions.scope === 'function' ? sessions.scope(sessionId) : undefined
            conversation = scope && typeof scope.get === 'function' ? scope.get('conversation') : undefined
          } catch {
            conversation = undefined
          }
          let input
          try {
            input = scope && conversation && conversation.input && typeof conversation.input.for === 'function'
              ? conversation.input.for(scope)
              : undefined
          } catch {
            input = undefined
          }
          if (!input) {
            if (reference && typeof reference.release === 'function') {
              try { reference.release() } catch { /* 无可用输入时释放限制引用 */ }
            }
            return { input: null }
          }
          return {
            input,
            release: () => {
              if (reference && typeof reference.release === 'function') reference.release()
            },
          }
        }
        const expandManager = createExpandManager({
          createController: () => createExpandController({
            sessions,
            modelUrl: EXPAND_MODEL_URL,
            loadModelCatalog: () => (remoteModelCatalogLoader === null ? null : remoteModelCatalogLoader()),
            acquireInput: acquireExpandInput,
          }),
        })
        ctx.effect(() => () => expandManager.dispose(), 'context-manager expand controllers')
        // 插件启动时会话目录与输入面服务可能尚未就绪:就绪后为已恢复的后台会话补接输入框
        ctx.effect(() => {
          const list = sessions && sessions.list
          if (!list || typeof list.subscribe !== 'function' || typeof list.getSnapshot !== 'function') {
            return undefined
          }
          let knownIds = ''
          const onListChange = () => {
            const snapshot = list.getSnapshot()
            if (!snapshot || snapshot.phase !== 'ready') return
            const ids = Array.isArray(snapshot.ids) ? snapshot.ids : []
            const key = ids.join('\n')
            if (key === knownIds) return
            knownIds = key
            expandManager.reattachAll()
          }
          const off = list.subscribe(onListChange)
          onListChange()
          return typeof off === 'function' ? off : undefined
        }, 'context-manager expand restore watcher')
        ctx.inject(['conversation'], () => {
          expandManager.reattachAll()
        })
        // 分叉动作通道:分叉本体只依赖 sessions.fork;open 仅是分叉成功后打开
        // 子会话的收尾动作(失败单独吞掉,警告日志),缺失时条件执行——各代宿主
        // client 面均无 sessions.open(FIND-020-2:双函数在场探测致 fork dock
        // 整体静默缺失),放宽探测为只要求 fork。
        const forkService = (sessions && typeof sessions.fork === 'function')
          ? (opts) => sessions.fork(opts).then((childId) => {
            if (typeof sessions.open === 'function') {
              try {
                Promise.resolve(sessions.open(childId)).catch((error) => {
                  console.warn('[context-manager] 分叉子会话已创建,但打开失败', error)
                })
              } catch (error) {
                console.warn('[context-manager] 分叉子会话已创建,但打开失败', error)
              }
            }
            return childId
          })
          : null

        // 样式挂载在宿主文档级:设置页未打开时面板不存在,
        // 样式若随面板注入则面板裸样式渲染
        ctx.effect(() => {
          const style = document.createElement('style')
          // 自带 data-plugin:缺失时宿主 claimStyles 会把它归属给后续材质化插件,其 HMR 重建即误删
          style.setAttribute('data-plugin', '@mzzsfy/dsh-context-manager')
          style.textContent = CSS
          document.head.appendChild(style)
          return () => style.remove()
        }, 'context-manager styles')

        // 设置卡片:注册进官方「插件」设置页的可配置插件区(keyed slot,
        // key = 本插件 settings namespace),不占独立设置导航项。
        // 0.1.7-rc.1+ 该槽被宿主移除,卡片换形注册进插件管理页包详情配置槽
        // (plugins.bundle.config,key = 包名,管理页 ledger.bundles 判定在场);
        // 两代槽位并存注册:inject 是声明生命周期效应,错误世代宿主永不声明
        // 该槽,回调挂起不执行,零成本
        ctx.slots.inject('settings.plugin.item', () =>
          ctx.slots.register(
            { name: 'settings.plugin.item', id: 'context', key: 'context' },
            () => React.createElement(ContextPanel),
          ))
        ctx.slots.inject('plugins.bundle.config', () =>
          ctx.slots.register(
            { name: 'plugins.bundle.config', key: PKG_ID },
            () => React.createElement(ContextPanel),
          ))

        // 历史输入回溯入口:官方 conversation.input.dock 插槽(dsh-client-ui-goal 同构)。
        // 宿主缺该插槽时 inject 挂起不注册(声明生命周期效应),本功能静默缺席
        try {
          ctx.slots.inject('conversation.input.dock', () =>
            ctx.slots.register(
              { name: 'conversation.input.dock', id: 'context-manager-history', order: 90 },
              HistoryDock,
            ))
        } catch (error) {
          console.warn('[context-manager] 历史输入入口未注册(宿主无 conversation.input.dock 插槽)', error)
        }

        // 插话撤回入口:未应用的插话撤回到输入框重新编辑。RPC 走会话绑定面
        // binding.session.updateQueue(RemoteResult 不抛错,与官方 conversation 服务
        // 无耦合);行集由 inbox 投影 face 订阅驱动(组件内 getSnapshot+subscribe),
        // 会话面缺失或无 updateQueue(旧宿主)返回空 props,组件不渲染
        try {
          ctx.slots.inject('conversation.input.dock', () =>
            ctx.slots.register(
              {
                name: 'conversation.input.dock',
                id: 'context-manager-steer',
                order: 25,
                inject: (sessionId) => {
                  const binding = sessions.binding(sessionId)
                  const session = binding && binding.session
                  const updateQueue = session && session.updateQueue
                  if (typeof updateQueue !== 'function') return {}
                  const projections = session.projections
                  // 附件恢复通道(可选):conversation 服务缺失或旧宿主无 createDrafts
                  // 时只回填文本;readAttachment 仅新宿主有,缺失按该附件恢复失败处理
                  let conversation
                  try {
                    const scope = typeof sessions.scope === 'function' ? sessions.scope(sessionId) : undefined
                    conversation = scope && typeof scope.get === 'function' ? scope.get('conversation') : undefined
                  } catch (error) {
                    conversation = undefined
                  }
                  const createDrafts = conversation && typeof conversation.createDrafts === 'function'
                    ? (files) => conversation.createDrafts(
                      sessionId,
                      files,
                      Boolean(session.getSnapshot && session.getSnapshot().subagent === null),
                    )
                    : null
                  const releaseDrafts = conversation && typeof conversation.releaseDraftAttachments === 'function'
                    ? (drafts) => conversation.releaseDraftAttachments(drafts)
                    : null
                  const readAttachmentFile = (item) => {
                    const attachment = item && item.attachment
                    if (!attachment) return Promise.reject(new Error('附件引用缺失'))
                    if (item.kind === 'image') {
                      if (typeof session.readAttachment !== 'function') {
                        return Promise.reject(new Error('图片附件读取通道不可用'))
                      }
                      return Promise.resolve(session.readAttachment(attachment)).then((result) => {
                        if (!result || !result.ok || !result.value || !result.value.data) {
                          const reason = result && result.error && result.error.message
                          throw new Error(reason || '图片附件读取失败')
                        }
                        return new File([result.value.data], steerAttachmentFileName(attachment), { type: attachment.mediaType })
                      })
                    }
                    return readFileAttachment(attachment)
                  }
                  return {
                    updateQueue: (itemId, action) => session.updateQueue(itemId, action),
                    inboxFace: projections && typeof projections.faceOf === 'function'
                      ? projections.faceOf(INBOX_STEER_KEY)
                      : undefined,
                    createDrafts,
                    releaseDrafts,
                    readAttachmentFile,
                  }
                },
              },
              SteerRecallDock,
            ))
        } catch (error) {
          console.warn('[context-manager] 插话撤回入口未注册(宿主无 conversation.input.dock 插槽)', error)
        }

        // 对话 fork 入口:锚点映射经 remote.session.follow 开场帧一次拉取
        // (开场帧自带回溯窗口内的全部事件与 seq,取到即断开订阅,不做 live 消费),
        // 分叉动作经 sessions 服务面;分叉服务面缺失即整体不注册(干净禁用)。
        // inputActions 由插槽宿主按会话绑定注入,子会话挂载时消费重试草稿。
        // remote.session 单独点分注入:namespace 异步 $mount,旧宿主缺失时只停 fork。
        // 插槽注册必须挂在 inject 子 fiber(scopeCtx)上:remote.session 服务重启会让
        // 注入回调重跑,挂外层 ctx.slots 的注册不随子 fiber 回收,重跑一次就多一份
        // fork 入口(重复按钮)
        const registerFork = (scopeCtx, remoteSession) => {
          if (!forkService) return
          // 自动重发通道:开启开关时分叉后以该轮原输入 prompt 子会话;
          // remote.session 缺 prompt(旧宿主/部分 stub)时返回 null,降级为仅回填;
          // 请求形态与官方 client face 同源:content 为 text 分段数组(宿主
          // hasPromptContent 校验),mode=queue(无进行中轮即直接开跑)
          const submitPrompt = typeof remoteSession.prompt === 'function'
            ? ({ sessionId: targetId, text }) => remoteSession.prompt({
                requestId: (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()),
                sessionId: targetId,
                mode: 'queue',
                content: [{ type: 'text', text }],
                clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
              })
            : null
          try {
            scopeCtx.slots.inject('conversation.input.dock', () =>
              scopeCtx.slots.register(
                {
                  name: 'conversation.input.dock',
                  id: 'context-manager-fork',
                  order: 24,
                  inject: (sessionId) => ({
                    forkSession: forkService,
                    cancelSession: (typeof remoteSession.cancel === 'function')
                      ? (opts) => remoteSession.cancel(opts)
                      : null,
                    submitPrompt,
                    loadTurnEnds: (options) => forkAnchorLoaderFor(remoteSession, sessionId)(options).then((records) => {
                      // 轮号 → { 结束 seq, 该轮首问文本, open }:上个 turn/end 之后首条
                      // 携带非空文本的 user 本人消息即该轮首问(轮内纯图消息跳过,
                      // 后续文本插话可补位);turn/end 落账并重置;
                      // 流末尾文本已累积而无 turn/end 的轮是进行中轮:seq=null +
                      // open=true 登记(分叉锚点取其前一个闭合轮,分叉后可停原会话);
                      // data 缺 turn 号时按出现顺序计数
                      const map = new Map()
                      let ordered = 0
                      let turnText = null
                      for (const record of records) {
                        const event = record && record.event
                        if (!event) continue
                        if (event.type === 'user/message') {
                          if (turnText === null) turnText = forkRetryText(event.data)
                          continue
                        }
                        if (event.type !== 'turn/end') continue
                        const turn = event.data && Number.isInteger(event.data.turn) ? event.data.turn : ordered
                        map.set(turn, { seq: event.seq, text: turnText, open: false })
                        turnText = null
                        ordered += 1
                      }
                      if (turnText !== null) {
                        const turn = map.size > 0 ? Math.max(...map.keys()) + 1 : 0
                        map.set(turn, { seq: null, text: turnText, open: true })
                      }
                      return map
                    }),
                  }),
                },
                ForkDockWithBootstrap,
              ))
          } catch (error) {
            console.warn('[context-manager] 对话 fork 入口未注册(宿主无 conversation.input.dock 插槽)', error)
          }
        }
        ctx.inject(['remote.session'], (sessionCtx) => {
          const remoteSession = sessionCtx && sessionCtx.remote ? sessionCtx.remote.session : undefined
          if (remoteSession) registerFork(sessionCtx, remoteSession)
        })

        // 扩写模型目录:宿主模型选择器的权威目录;remote.models 缺失或未挂载时,
        // 悬浮窗保留跟随会话与既有覆盖,不阻断其余扩写能力
        ctx.inject(['remote', 'remote.models'], (modelsCtx) => {
          const remoteModels = modelsCtx && modelsCtx.remote ? modelsCtx.remote.models : undefined
          if (!remoteModels || typeof remoteModels.catalog !== 'function') return
          remoteModelCatalogLoader = async () => {
            const result = await remoteModels.catalog()
            if (!result || !result.ok) {
              throw new Error(result && result.error && result.error.message
                ? result.error.message
                : '模型目录不可用')
            }
            return result.value
          }
          expandManager.activateActive?.()
        })

        // 标题栏复制 sessionId 入口:官方 conversation.session.header.actions 插槽
        // (list,order -9 紧随官方 agent-preset 标签 -10,即「标准模式」右侧);
        // sessionId 由该插槽 standardProps 自动下发(与官方 agent-preset 标签同源),
        // 组件缺失时自行判空不渲染。宿主缺该插槽时仅禁用本功能,不阻塞其余能力
        try {
          ctx.slots.inject('conversation.session.header.actions', () =>
            ctx.slots.register(
              { name: 'conversation.session.header.actions', id: 'context-manager-copy-sid', order: -9 },
              CopySidButton,
            ))
        } catch (error) {
          console.warn('[context-manager] 复制 sessionId 入口未注册(宿主无 conversation.session.header.actions 插槽)', error)
        }

        // 提示词扩写:左侧插槽只承载会话状态桥,可见入口由组件注入历史按钮旁
        // (官方左侧槽渲染在模式控件之后,无法满足紧邻),悬浮窗挂帧级 overlay
        try {
          ctx.slots.inject('conversation.input.left', () =>
            ctx.slots.register(
              {
                name: 'conversation.input.left',
                id: 'context-manager-expand-entry',
                inject: (sessionId) => ({ controller: expandManager.forSession(sessionId), manager: expandManager }),
              },
              ExpandButton,
            ))
        } catch (error) {
          console.warn('[context-manager] 提示词扩写会话桥未注册(宿主无 conversation.input.left 插槽)', error)
        }
        try {
          ctx.slots.inject('shell.overlay', () =>
            ctx.slots.register(
              {
                name: 'shell.overlay',
                id: 'context-manager-expand',
                order: 50,
                inject: () => ({ controller: expandManager }),
              },
              ExpandOverlay,
            ))
        } catch (error) {
          console.warn('[context-manager] 提示词扩写悬浮窗未注册(宿主无 shell.overlay 插槽)', error)
        }

        // 克隆仓库入口:全局 DOM 注入官方「添加工作区」浏览目录弹窗(非插槽,该洞
        // 为 single 已被目录选择 flow 占用)。开关读取失败按启用兜底(与 CopySidButton
        // 一致);uiWorkspace 走 inject 声明(services 与 slots/sessions 同代际,
        // 实测 ctx.get 懒取不可用,服务面缺声明不可达),克隆成功后 startSession
        // 直接落入新工作区空会话
        const openCloneWorkspaceDeps = { workspaces, uiWorkspace, toast }
        const submitCloneDeps = {
          fetch: (url, init) => fetch(url, init),
          doc: document,
          ...openCloneWorkspaceDeps,
        }

        // 父目录来源:点击克隆按钮时经官方「编辑路径」输入态读取弹窗当前目录
        // (读取即收起浏览弹窗,代价见 readBrowseCurrentPath 注释),回退上次克隆
        // 位置(localStorage)
        const handleCloneOpen = async () => {
          const card = findBrowseDialog(document)
          const fromDialog = card ? await readBrowseCurrentPath(card, document) : null
          const parentDir = fromDialog || readMemory(CLONE_PARENT_MEMORY_KEY) || ''
          openCloneModal(document, {
            parentDir,
            onSubmit: (payload) => submitClone(payload, submitCloneDeps),
          })
        }
        ctx.effect(() => {
          const enabledRef = { current: true }
          let disposeScan = () => {}
          let cancelled = false
          api(CLONE_ENABLED_URL)
            .then((payload) => {
              enabledRef.current = payload ? payload.enabled !== false : true
            })
            .catch(() => {})
            .finally(() => {
              if (cancelled) return
              disposeScan = setupCloneInjection(document, {
                enabledRef,
                onOpen: () => {
                  // 点击复核(F24):注入与点击间开关可能已翻停用,停用即不弹
                  if (enabledRef.current === false) return
                  void handleCloneOpen()
                },
              })
            })
          return () => {
            cancelled = true
            disposeScan()
          }
        }, 'context-manager clone injection')
      },
    }
  },
})
