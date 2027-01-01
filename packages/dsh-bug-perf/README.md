# dsh-bug-perf

宿主缺陷兜底与性能补丁集合。补丁大多在浏览器半区执行;宿主半区含会话列表瘦身、历史窗口收敛、终端输出合并、终端快照瘦身与终端空闲自动交还(`listSlim` / `sessionWindow` / `terminalCoalesce` / `terminalSnapshot` / `terminalAutoHandBack`;分别包装 `sessionController.list`、`sessionController.follow/page/events`、`BrowserTerminal#output`、终端序列化器与终端输入流),浏览器半区含会话列表投影通知节流(`listProjectionQuiet`;包装官方 `SessionManager.handleControlFrame`、`manager.notifier.markDirty` 及其批量列表投影/重连入口)与常驻动画降频(`lowMotion`;停掉装饰性无限 CSS 动画,运行状态点保留旋转并按步进降频),同时负责配置分发,并接收/落盘浏览器上报的采样。每个功能独立开关、独立失败,结构不匹配时记录原因或静默失效/静默等待,不影响页面与其它补丁。

定位:官方修复落地前的运行期兜底,不是宿主行为的替代实现。升级 dsh 后应复核宿主版本是否已修复,再决定是否保留。

## 预览

![设置页](https://raw.githubusercontent.com/mzzsfy/dsh-plugin/main/assets/screenshots/dsh-bug-perf/settings.png)
![设置页（续）](https://raw.githubusercontent.com/mzzsfy/dsh-plugin/main/assets/screenshots/dsh-bug-perf/settings-2.png)
![设置页（续 2）](https://raw.githubusercontent.com/mzzsfy/dsh-plugin/main/assets/screenshots/dsh-bug-perf/settings-3.png)

## 功能

| 功能 | 配置节 | 兜底对象 | 行为 |
|------|--------|----------|------|
| session/follow 重建合并 | `restartCoalesce` | discussion #11272:每次 assistant rebaseline 都全量重建 `session/follow` | 包装 `RemoteStream.prototype.restart`,同一 stream 在窗口内的多次重启只保留一次尾随执行;`restart()` 无参数,最新一次可代表期间全部重建请求 |
| 终端输出看门狗 | `terminalWatchdog` | discussion #11271:并发 `terminal/attach` 流释放后 UI 输出冻结 | 监控 `webTerminals` 视图;本端曾持有写权、输出停滞超过阈值且仍持有 attach 流时调用 `view.connect()` 重连,冷却期内不重复;终端进程已退出或失败时不再重连 |
| 终端输出合并 | `terminalCoalesce` | 宿主对每个 PTY chunk 广播一帧、客户端逐帧 ack 并逐帧提交渲染,吞吐被单帧成本锁死(实测 `seq 1 20000` 仅约 182 行/秒,且内容越多越慢) | 宿主半区包装 `BrowserTerminal#output`:有订阅者时把连续小块按窗口(默认 8ms)合并成一次广播,累积到 32KB 立即刷出;无订阅者直通;开关在每次派发读取,运行中关闭立即排空并直通、重新开启无需重装;启动时关闭也会先装好现有终端,无终端时低频探测补装;进程退出与卸载前排空;逐帧 ack 的根因仍在宿主 |
| 终端快照瘦身 | `terminalSnapshot` | 切回终端时宿主 `BrowserTerminal.attach` 用 `SerializeAddon.serialize()` 重建整屏与滚动历史;历史含逐格 SGR/光标移动时快照可达数 MB,传输、解析与 xterm 恢复都压在主线程 | 宿主半区在终端首次 attach 前包装该实例的序列化器:完整快照超过预算(默认 512KiB)且存在滚动历史时,把可视区外的历史降为纯文本(关闭自动换行、逐行 CRLF,留在回滚缓冲),再清可视区并追加 `serialize({ scrollback: 0 })` 恢复可视区样式、光标与模式;无历史、优化后不更小或读取异常时回退完整快照。实时输出与输入路径不变;历史样式、超链接与软折行标记会被丢弃 |
| 终端字宽测量代理 | `terminalWidthMeasure` | 切回带终端的会话时 xterm 重建宽度缓存,逐字写入测量文本再读 `offsetWidth` 会强制布局 | 仅虚拟化 `.xterm-char-measure-element` 的测量文本。先查页面和跨刷新缓存；未命中时，普通等宽样式下的可见 ASCII 和基本汉字经同源 iframe 校验后使用原生 Canvas。复杂字素、校验不符或 Canvas 不可用时使用镜像，镜像无法模拟的排版走原生 DOM。空闲时分片预热常见字符，不预热全量汉字 |
| 终端空闲自动交还 | `terminalAutoHandBack` | Agent 打开的终端被用户键入接管后,需要再点一次「交还给 Agent」才能继续输入;用户在终端里停下来后,Agent 仍只能读取 | 宿主半区包装 `BrowserTerminal#consumeInput`,只把用户键入写入的空闲计时重置;Agent 打开、未释放、仍运行且当前由用户控制的终端,连续无用户输入达到阈值后调用宿主 `handBack(false)`。前台仍是 shell 时自动交还;有其他程序或前台不可观察时宿主返回 `needs-confirmation`,本补丁不代为确认,保留手动交还。每个空闲窗口最多自动尝试一次,新的用户键入开启下一窗口;开关与阈值由周期检查热读,配置保存后无需刷新页面或重启宿主 |
| 会话流保活 | `socketKeepAlive` | 公网/反代链路下,宿主短周期心跳把仍可用的连接判为失联 | 在 `/api/remote.mux` 连接空闲(客户端自己没有上行帧)时发送一条随机 streamId 的 `item` 帧;宿主对任意入帧刷新存活标记,未知 streamId 的 item 被忽略;仅覆盖补丁安装之后新建的连接,发过保活帧的连接被协议级关闭码关闭时累计,累计两次即熔断、健康存活后清零 |
| 任务状态流上限 | `jobStreamLimit` | 会话行、会话头、文件夹运行标记和子会话树等会订阅 `job/list`，同一会话共享流；大量会话同时推送会占用主线程 | 默认窗口先到先得，放行未归档会话前 `base` 条；当前视图及点击放行不占窗口，仍受 `max` 限制。满时优先淘汰最早的普通窗口条目，跳过当前视图。未显示标记不代表没有任务。 |
| 会话停滞自愈 | `stuckSession` | 连接重建期间会话停在 loading 且长时间无任何进展 | 会话流无有效消息行且直接子节点是加载提示时进入停滞计时;计时期间节点数、有效行数或最后一行文本长度任一变化都视为进展并重新计时,页面不可见或定时器被挂起时作废本轮计时;持续无进展超过阈值才调用宿主 `connection.reconnect()` 主动重建连接(中止当前 generation 并立即重试,不刷新页面、不丢草稿),重建后重新计时;连续多次无效才显示提示条与刷新入口 |
| 会话列表瘦身 | `listSlim` | 会话多时 `session/list` 枚举和投影开销大;恢复同一会话也会发布多次 `api-session/added` | 宿主半区包装 `sessionController.list`:无请求不预热,首次真实请求按需构建,并发共享;仅保留 `KEEP_PROJECTIONS` 中的列表投影。已有会话按宿主摘要更新,队列变化时撤回该行的过期提示。非 owner、关闭时直接调用宿主原方法。 |
| 会话列表投影通知节流 | `listProjectionQuiet` | 官方 `SessionManager.handleControlFrame` 对每个非 baseline 投影帧都经 `store.apply` 触发 `subscribeAny` 并调用 `manager.notifier.markDirty()`;`buildListSnapshot()` 把整个 `projectionStore.values()` 放进每个列表项,任意投影键变化都会换新列表项与列表快照并触发 React 重算,高频统计投影也会每帧重建整张列表。baseline 播种所有会话、重连清空投影和 `refreshList` 批量应用列表投影时,每个会话的 `subscribeAny` 回调也会各触发一次整表重建 | 浏览器半区包装 `manager.handleControlFrame` 与 `manager.notifier.markDirty`:高频信息投影帧(含未知键)照常写入投影 store,当前会话 `useProjection` 保持实时,帧内及微任务传播期的 `markDirty` 被抑制并改为 trailing `windowMs` 合并,窗口结束补发一次;标题、`sessionListMetadata`、`subagentCatalog`、`forkLineage`、`inbox`、`agentPreset`、`agentPresetSelectable`、`agentTeam`、`modelSelection`、`workingDirectory`、`subagent` 等列表结构/元数据键和 baseline 帧整帧立即通知并取消待触发定时器。baseline、`handleConnected` 清空 store 与 `applyListBlock` 批量应用时,把同一操作内的逐会话通知合并为一次立即刷新;`applyListBlock`/`handleConnected` 不存在时只保留控制帧节流。关闭、形状不符或卸载时恢复宿主原方法 |
| 常驻动画降频 | `lowMotion` | 运行状态点旋转、文本流光、时间线流动等无限动画是 `animation-iteration-count: infinite`,`transform`/`mask` 每帧都要重新算样式、绘制与合成,运行中会话越多动画越多;`prefers-reduced-motion` 只覆盖官方已适配的部分,仓库插件与第三方插件的无限动画不受控 | 浏览器半区向 `document.head` 注入一条带归属标记的样式:全局 `*,*::before,*::after { animation-iteration-count: 1 !important }` 让无限动画只播一轮即停在终态;运行状态点(`[class*="_spinnerRotor"]`)按 `keepSpinner` 恢复无限循环,但用 `animation-timing-function: steps(spinnerSteps, end)` 降频,视觉上仍连续转动而帧数大幅减少。有限次提示、一次性过渡与滚动驱动动画(`animation-timeline`)保持原样;只压迭代次数与时间函数,不改动画时长、过渡、布局或 `will-change`;卸载时移除样式 |
| 历史窗口收敛 | `sessionWindow` | 宿主首屏与重连窗口固定为 500 条消息 / 至少 2 轮(`HISTORY_PAGE_OPTIONS`),工具密集的会话一轮就有上千事件:实测首屏可达 17MB(含 context-manager 的 fork 预取,当时 2000 条/页、现 100 条/页)、上万事件,客户端一次渲染 55 个条目、4176 个节点,打开与重连出现 1.3–2.1s 长任务 | 宿主半区包装 `sessionController.follow` / `page` / `events`,把带 `maxMessages` 的请求预算与轮边界下限按配置收敛(只降不升),并保证下发请求的 `minMessages ≤ maxMessages`;带预算请求的 `maxMessages` 是硬上限,超长单轮也不能越过;不带预算的请求不注入上限,只收敛轮边界字段;默认配置的 `maxMessages` 与 `minMessages` 同为 30 条;请求身份字段不动,关闭、形状不符或读取配置抛错时透传原请求 |

这些补丁的根因仍在宿主内部(terminal-controller 队列交错、终端输出逐帧 ack 与逐帧渲染、终端快照不区分历史样式与可视区渲染、assistant rebaseline 状态机、会话流心跳判死与重建成本叠加、列表投影无按需裁剪),本插件只消除用户可观察到的后果,不改变根因。`cancellableStream` 已每轮新建取消 Promise,其同 tick 丢值不再作为本插件的兜底根因。

终端会话切换卡顿的复现、测量与宿主侧根因见 [终端会话切换卡顿排查](docs/终端会话切换卡顿排查.md)。

## 配置

每个功能一个独立开关;阈值同时可在设置页调整。设置卡片以官方插件详情页为外壳,注册到插件管理页的 bundle 配置槽 `plugins.bundle.config`(键为包名;`settings.plugin.item` 不在当前宿主槽位契约里,不注册),卡片内容自绘;未保存的修改有提示,保存成功就地回显,不新增独立设置页或导航项。

```yaml
- id: bug-perf
  name: '@mzzsfy/dsh-bug-perf'
  config:
    configVersion: 3
    restartCoalesce:
      enabled: true
      windowMs: 100
    terminalWatchdog:
      enabled: true
      checkMs: 2000
      stallMs: 8000
      cooldownMs: 60000
    terminalCoalesce:
      enabled: true
      windowMs: 8
    terminalSnapshot:
      enabled: true
      budgetKiB: 512
    terminalWidthMeasure:
      enabled: true
    terminalAutoHandBack:
      enabled: true
      idleMs: 10000
    socketKeepAlive:
      enabled: true
      intervalMs: 1500
    jobStreamLimit:
      enabled: true
      base: 32
      max: 48
    stuckSession:
      enabled: true
      checkMs: 3000
      stallMs: 60000
      reconnect: true
      maxReconnectAttempts: 2
      reconnectIntervalMs: 120000
    listSlim:
      enabled: true
    listProjectionQuiet:
      enabled: true
      windowMs: 1000
    sessionWindow:
      enabled: true
      maxMessages: 30
      minMessages: 30
      minTurns: 2
    diag:
      enabled: false
      reportEvery: 12
```

| 字段 | 默认 | 说明 |
|------|------|------|
| `configVersion` | `3` | 配置版本;缺省视为旧版,读取时把字段值仍等于旧默认值的字段复写为当前默认值并补上当前版本;显式改成其他值的字段保留,显式写成旧默认数值本身无法与默认区分,会一起迁移 |
| `restartCoalesce.enabled` | `true` | 关闭后不改写 `RemoteStream.restart` |
| `restartCoalesce.windowMs` | `100` | 合并窗口(毫秒);0 表示关闭合并,每次重启都立即执行;上限 2000 |
| `terminalWatchdog.enabled` | `true` | 关闭后不包装终端视图 |
| `terminalWatchdog.checkMs` | `2000` | 检查周期(毫秒);下限 250,上限 60000 |
| `terminalWatchdog.stallMs` | `8000` | 输出静默多久判定停滞;下限 1000,上限 600000 |
| `terminalWatchdog.cooldownMs` | `60000` | 同一视图两次自愈的最小间隔;下限 1000,上限 3600000 |
| `terminalCoalesce.enabled` | `true` | 关闭后已安装的包装保留但每次输出直通,重新开启无需重装;启动时关闭也会先装好现有终端,无终端时低频探测补装 |
| `terminalCoalesce.windowMs` | `8` | 合并窗口(毫秒);窗口越大帧数越少,代价是输出延迟;下限 4,上限 500 |
| `terminalSnapshot.enabled` | `true` | 关闭后已安装的序列化器包装保留但每次快照直通,重新开启无需重装 |
| `terminalSnapshot.budgetKiB` | `512` | 完整快照预算(KiB);未超过时原样保留样式,超过时只把可视区外的滚动历史降为纯文本;下限 64,上限 8192 |
| `terminalWidthMeasure.enabled` | `true` | 关闭后不安装浏览器半区字宽代理,终端测宽走原生;页面加载时读取配置,修改后刷新页面生效 |
| `terminalAutoHandBack.enabled` | `true` | 关闭后停止排定和触发空闲自动交还,手动「交还给 Agent」不受影响;周期检查会在重新开启后为已空闲终端排定计时 |
| `terminalAutoHandBack.idleMs` | `10000` | 用户最后一次键入后连续无输入多久自动交还(毫秒);下限 1000,上限 600000;阈值可热更,周期检查会按新阈值重排当前空闲窗口 |
| `socketKeepAlive.enabled` | `true` | 关闭后不包装 `WebSocket`,不发送任何保活帧 |
| `socketKeepAlive.intervalMs` | `1500` | 空闲多久发一条保活帧;下限 500,上限 60000 |
| `jobStreamLimit.enabled` | `true` | 关闭后不限制 `job/list` 订阅数 |
| `jobStreamLimit.base` | `32` | 默认窗口:只给未归档会话放行的条数,归档会话、当前视图与点击过的会话不占;下限 4,上限 256,且不超过 `max` |
| `jobStreamLimit.max` | `48` | 硬上限:当前视图与点击过的会话可越过默认窗口加入,到上限后淘汰最先加入的一条;下限 4,上限 512 |
| `stuckSession.enabled` | `true` | 关闭后不检测停滞、不请求重连 |
| `stuckSession.checkMs` | `3000` | 停滞检查周期;下限 250,上限 60000 |
| `stuckSession.stallMs` | `60000` | 加载态持续多久**且期间无任何进展**才重建连接;下限 1000,上限 600000 |
| `stuckSession.reconnect` | `true` | 是否调用宿主 `connection.reconnect()` 主动重建 |
| `stuckSession.maxReconnectAttempts` | `2` | 连续重建次数上限,用尽后才显示提示;下限 1,上限 20 |
| `stuckSession.reconnectIntervalMs` | `120000` | 两次重建之间的最小间隔(需大于一次重建加重新加载的耗时);下限 500,上限 600000 |
| `listSlim.enabled` | `true` | 关闭后包装保留,每次列表调用透传原方法(不裁剪、不缓存) |
| `listProjectionQuiet.enabled` | `true` | 关闭后不安装浏览器半区通知节流;页面加载时读取配置,修改后刷新页面生效 |
| `listProjectionQuiet.windowMs` | `1000` | 高频信息投影帧的列表通知合并窗口(毫秒);窗口内至多一次通知,窗口结束补发一次;下限 1,上限 5000 |
| `lowMotion.enabled` | `true` | 关闭后不注入降频样式,无限动画照宿主原样运行;页面加载时读取配置,修改后刷新页面生效 |
| `lowMotion.keepSpinner` | `true` | 保留运行状态点旋转(按 `spinnerSteps` 步进);关闭后与装饰动画一起停帧,收益最大但运行状态点不再转动 |
| `lowMotion.spinnerSteps` | `8` | 状态点旋转一个周期内的步数;越小越省,越大越平滑,非法或低于下限回退默认,高于上限收敛;下限 2,上限 60 |
| `sessionWindow.enabled` | `true` | 关闭后包装保留,每次历史调用透传原请求 |
| `sessionWindow.maxMessages` | `30` | 单次历史页的消息硬上限,仅对请求自带 `maxMessages` 的调用方生效;消息数达到即截断,单个超长轮也不能越过;请求预算更小时保持调用方值,不再放大;无预算请求不注入该上限,只收敛轮边界;带预算请求的首屏由本值与轮边界条件中先触发者决定;下限 20,上限 500 |
| `sessionWindow.minMessages` | `30` | 轮边界下限:消息数达到它且跨过 `minTurns` 个轮起点才在轮边界收口,本身不是上限;默认与 `maxMessages` 相等,因此带预算的默认请求首屏最多 30 条消息;插件只降不升,请求值更小时保持调用方值,配置调大只对请求下限更高的调用方生效;调大时须同时保证 `maxMessages` 不小于它;下限 5,上限 200 |
| `sessionWindow.minTurns` | `2` | 宿主轮边界下限的覆盖值:只向下调整,配置大于 2 不生效;仅在轮边界主导切窗时减少带回的轮数;下限 1,上限 50 |
| `diag.enabled` | `false` | 开启后按采样次数把性能摘要写入宿主数据文件;关闭并刷新后内存采样仍运行,但无 diag 上报请求与落盘 |
| `diag.reportEvery` | `12` | 每多少次采样上报一次(每次采样间隔固定);下限 1,上限 720 |

客户端补丁的配置在页面加载时读取一次,修改保存后刷新页面生效;宿主半区提供 `GET/POST /api/dsh-bug-perf/config`:GET 返回归一化(含版本迁移)后的配置视图但不写回 profile,POST 才先按节深合并(只改一个字段不会重置同节其它字段)再归一化写回当前 profile 的行配置(经 `configEditor`)。`listProjectionQuiet` 与 `lowMotion` 在浏览器半区执行,安装时读取页面加载到的该节配置,修改后刷新页面生效;`listSlim`、`sessionWindow`、`terminalCoalesce`、`terminalSnapshot` 与 `terminalAutoHandBack` 在宿主半区执行,开关与阈值由对应服务方法、快照调用或终端输入/周期检查每次读取行配置,设置保存即热更(其中 `sessionWindow` 的新窗口只在后续历史请求生效:当前页面已经载入过的会话不会自动缩减,需刷新页面重新取首屏;未在当前页面载入的会话在下一次历史请求即使用新值);`terminalCoalesce` 对已有终端会预先装好包装,无终端时由低频探测在首个终端出现时补装;`terminalSnapshot` 在终端首次 attach 时为其序列化器加包装,同样由低频探测等待首个终端;`terminalAutoHandBack` 在首个终端出现时包装输入入口并为安装时已由用户接管的 Agent 终端排定计时,周期检查按当前开关与阈值刷新空闲窗口。配置路由不设自有认证,路由首行经共享 route-gate 回问宿主 `webserver/authorize` 事件复用宿主闸门(无 cookie 401;`ctx.bail` 缺失的精简上下文放行)。

迁移说明:旧版 `dsh-session-manager` 的 `listSlimEnabled` 不再读取;开关现在是本插件配置表单中的 `listSlim.enabled`,默认 `true`(之前关闭过该功能的用户升级后会重新开启)。`dsh-session-manager` 0.10.0 及更早版本仍带丢失调用方上下文的列表包装,必须与本次发布同批升级到 0.11.0;只升级本插件不能消除旧包装的鉴权绕过。

本次发布把配置版本提升到 3,并调整 `sessionWindow.maxMessages` 的默认值(200 → 30,与 `minMessages` 同值),避免单个超长轮在轮边界前把多达 200 条消息、数千事件带进首屏。配置路由与宿主半区运行期读取旧版配置时都按版本迁移,依据是字段值是否仍等于旧默认值:等于旧默认值的字段会复写为当前默认值(显式写成旧默认数值本身无法与默认区分,也会迁移),显式改成其他值的字段保留。旧版 `maxMessages` 仍为旧默认、且显式 `minMessages` 高于新默认上限时,迁移会把 `maxMessages` 抬到该下限,避免配置形成 `maxMessages < minMessages`;实际请求仍只降不升,轮下限取调用方请求值与配置值的较小者(见 `minMessages` 字段)。设置页保存一次后会写入当前版本号,之后不再复写;直接改 profile 恢复更大的 `maxMessages=200` 时,要同时把 `configVersion` 改为 3,或在设置页保存,否则下次读取仍会按旧默认迁移。`GET` 只返回迁移后的视图,不写回文件。此前版本把 `stuckSession` 的默认值调整为 60 秒/2 次/120 秒,其迁移继续生效。需要恢复更大历史窗口时,把 `maxMessages` 调大(且不小于 `minMessages`)。默认场景不需要手动处理。

## 跨版本失效策略

- 缺 `@deepseek-ai/dsh-api-gateway/client` 或 `RemoteStream.restart`:跳过重启合并,记录 `reason`。
- 缺 `webTerminals` 服务:跳过看门狗,记录 `reason`。
- 缺 `WebSocket` 构造器:跳过保活,记录 `reason`。补丁只包装安装之后创建的连接;页面在补丁安装前已建立的会话流连接不受保活保护,`installed: true` 只表示包装已装上,不代表该连接被覆盖。
- 缺 `connection` 服务:有注入能力时等待其就绪,等待期间不安装停滞自愈;无注入能力且 `connection` 缺席时退化为只显示提示条,不主动重建连接。
- 缺 `sessionController` 服务:静默等待服务就绪,期间不接管列表;服务在场但没有 `list` 方法:记录原因并跳过。
- 缺 `sessions` 服务:有注入能力时等待其就绪,等待期间不安装通知节流;服务在场但 `sessions.manager`、`manager.handleControlFrame` 或 `manager.notifier.markDirty` 缺失,或方法不可写时:记录原因并保持宿主原方法,不崩页面。
- 历史窗口收敛的目标方法只在类原型上查找实现;`follow` / `page` / `events` 任一缺失时只跳过该入口,全部缺失才记录原因并跳过装载。关闭装载时删除实例上的同名属性,回到原型实现。
- 列表接口返回形状不符(`items` 不是数组):本次原样透传,不缓存。
- 单条投影 `values` 形状不符:该条原样返回,其余条目照常裁剪并缓存。
- **没有任务状态标记不等于没有任务**。窗口外、已归档或被淘汰的行可能未订阅；点击或打开会话后再查看。主会话和各级子代理按各自 id 订阅，不合并数量。限制只影响状态可见性，不取消或阻止后台任务。
- 默认窗口按 `watchRows` 调用顺序(先到先得,调用方可能是侧边栏行、会话头、文件夹运行标记或子会话树)放行,不保证正好是可见行;当前视图的会话不占窗口额度,额度按"占窗口且不是当前视图"实时计算,某行成为当前视图即让出。窗口不按会话活跃度重排。`base` 和 `max` 按整条截断，默认窗口不得超过总上限。
- 到达 `max` 后淘汰最老的条目,优先淘汰占窗口的条目,当前视图的会话不被淘汰。
- 归档判定依赖 `workspaces` 服务快照的 `archivedSessionIds`,并且只在快照 `phase` 为 `ready` 时生效;服务缺失、快照未就绪或读取抛错时一律按未归档处理(只受 `base` 限制)。会话来源不再是判定依据:子 agent 会话与主会话同等计入默认窗口。
- 归档集合变化由 `workspaces.list` 推送后合并到一次微任务回收已归档会话的自动放行流,点击放行与当前视图的流保留;某个订阅在判定当时被拒后由调用方重新挂载或用户点击再订阅,补丁不代调用方重试。
- 当前视图的会话靠 `uiSession.isMain` 判定,每次订阅尝试都重新取;官方会话头在会话进入主视图之后才订阅,所以窗口饱和不影响打开会话的任务入口;宿主缺这个服务或方法时该行按普通行处理。
- 宿主把保活帧当协议错误(以 1002/1003/1007/1008/1009/1011 关闭):在发过保活帧的连接上累计两次后补丁自行禁用、恢复原始构造器,并把原因写回 `window.__dshBugPerf.features.socketKeepAlive`;连接健康存活 10 个间隔后累计清零。普通断线(1000/1001/1006)与未发过保活帧的连接不计入。
- 宿主没有 `webServer` 服务:本行声明 `inject: ['webServer']` 为硬依赖,插件行不会激活,配置/采样路由、设置保存、列表瘦身与历史窗口收敛都不会装载,客户端补丁也不会运行;web profile 必有该服务,这不是降级路径。
- `diag` 上报遇到 fetch 缺失、抛错或宿主路由失败:静默丢弃本次上报;内存采样继续运行,不影响页面。
- 路由注册失败/路由表冻结:记录日志,不影响宿主。
- 安装点包在 try/catch 内:客户端安装失败只进入 `window.__dshBugPerf.features`;宿主半区装载失败走宿主 `[dsh-bug-perf]` warn。运行期错误走浏览器 console 的 `[dsh-bug-perf]` 日志,不阻断页面渲染。
- 客户端补丁都有还原句柄:apply 把各补丁的 `dispose` 收进一个 `ctx.effect`,插件卸载/HMR 重建时逆序还原(定时器、`PerformanceObserver`、`error` 监听、`RemoteStream.prototype.restart`、`webTerminals.view`、`jobs.watchRows`、停滞提示条与两类样式);同页重放时还会先摘掉上一代(`window[Symbol.for('@mzzsfy/dsh-bug-perf/dispose')]`),因此不会按代数叠加定时器与监听。据此 `already installed` 只出现在同代重复安装,不再是跨代残留的表现。
- 缺 `HTMLElement.offsetWidth` 访问器、`Node.textContent` 访问器、`getComputedStyle`、`document.body` 或同源 iframe 创建失败:字宽代理跳过安装,或只记录一次原因并回退原生测宽;已安装的代理异常后按原生路径继续,不影响终端与页面其它元素。字宽持久化在 `localStorage` 不可用、读取/解析/写入异常或配额不足时跳过持久缓存或停止更新,测宽继续由页面内存缓存承担;空闲预热失败或中止时同样回退或停止,不阻断终端。

## 排查问题

按“补丁是否装上 -> 采样曲线 -> console 与宿主日志 -> 根因判定”的顺序走。不要先改配置,否则无法区分“补丁没生效”和“补丁生效但宿主仍有问题”。

### 1. 顺序化排查

1. 打开 DevTools Console,执行 `window.__dshBugPerf`。对象不存在:client 半区没有加载、被宿主禁用或页面不是 dsh 页面;先查插件列表与页面 console 的装载错误。
2. 对象存在,先看 `features`。每节都有 `installed` 与(失败时的)`reason`;`features.applyError` 非空表示 apply 整体抛错,后面的功能都不可信。
3. 看 `diag.samples` 的趋势,而不是单个点。重点看 `heapMB`、`nodes`、`liveSockets`、`activeStreams`、`opened/closed` 是否单调上升。
4. 看 console 的 `[dsh-bug-perf]` 日志和宿主日志。`listSlim` 只在宿主半区,客户端 `features` 里没有它,必须看宿主日志。
5. 最后判定:先排除配置关闭导致的 `installed: false`;其余补丁全部 `installed: true`、曲线也符合预期但症状仍在,说明根因在宿主或本插件未覆盖的路径;非关闭原因的 `installed: false` 或 `reason` 指向结构缺失,才是插件失效。判定前同时看文末 [已知限制](#已知限制)。

### 2. 自检入口 `window.__dshBugPerf`

| 字段 | 含义 | 怎么看 |
|------|------|--------|
| `config` | 服务端归一化后、页面实际使用的配置 | 确认 `diag.enabled` 与各节开关;刷新后才重新读取 |
| `features.<功能>.installed` | 该补丁是否装上 | `true` 只表示包装/监听已建立,不保证宿主结构一定命中 |
| `features.<功能>.reason` | 跳过原因 | `disabled`、`already installed`、`waiting for ...`、`... unavailable`、`webTerminals.view missing`、宿主日志里的 `未启用`、模块/结构错误 |
| `features.applyError` | apply 阶段未捕获错误 | 非空时先修装载问题,不要继续看曲线 |
| `features.diag` | 上报是否启动 | `installed: true` 表示定时器已按配置启动;关闭时为 `reason: "disabled"` |
| `features.jobStreamLimit.state` | 任务流准入计数 | `windowUsed` 占默认窗口的条数(占窗口且当前不是主视图,实时派生);`active` 本补丁持有的订阅数，不保证已收到数据;`current` / `clicked` 定向放行新建条数;`rejected` / `rejectedArchived` 被拒次数;`evicted` 到上限淘汰条数;`reclaimed` 归档回收条数;`archived` 归档集合大小(未获取权威快照为 `null`);`keys` 当前持有流的会话键(准入顺序) |
| `features.jobStreamLimit.state.roster(sessionId)` | 按需核对单个会话 | `unwatched` 本补丁未持有订阅；`unknown` 已订阅但快照无可核对列表；`observed` 只在快照明确含数组时给出 `count`，空数组才是已知空。主测宿主空帧和断流都会移除键，缺键无法确认空。诊断不发请求。 |
| `features.listProjectionQuiet.state` | 列表投影通知节流计数 | `quietFrames` 高频帧数;`immediateFrames` 结构/baseline 帧数;`suppressed` 被抑制的 `markDirty` 调用次数(含高频帧、baseline/结构帧、重连清空和批量应用产生的微任务回调);`delayedFlushes` 窗口后合并补发次数;`immediateFlushes` 实际放行的立即 `markDirty` 次数(已合并的 baseline/结构帧/重连/批量应用各只计一次)。计数只增不减,刷新页面清零 |
| `diag.enabled` | 当前实际上报状态 | 默认 `false`;配置开启并刷新后为 `true` |
| `diag.samples` | 内存采样序列 | 每项 `{t, heapMB, nodes, sockets, liveSockets, activeStreams, messages, sent}` |
| `diag.sockets` | 连接统计 | 环形缓冲只保留最近 64 条;`closed` 标记连接已关闭 |
| `diag.longTasks` | 主线程长任务 | 近期 `{t, ms}`;与 `blockedMs` 一起看 |
| `diag.blockedMs` / `diag.blockedAt` | 事件循环阻塞时长/时刻 | `blockedMs` 为最近一次超过阈值的探测延迟;仅作诊断,`stuckSession` 不再以阻塞作为停滞或重连依据 |
| `diag.errors` | 最近捕获的错误消息 | 只有 `message`(截断),没有完整堆栈;重复项比单条更有意义 |
| `diag.totals` | 累计计数 | `opened` / `closed` / `messages` / `sent` |
| `actions.reconnect()` | 手动触发一次连接重建 | `stuckSession` 安装流程完成后存在(与 `stuckSession.enabled` 无关);等待 `connection` 服务期间不存在;`connection` 缺席时调用无效果;关闭该开关只停自动检测,手动 action 仍会真实重连 |

Console 常用写法:

```js
window.__dshBugPerf
JSON.stringify(window.__dshBugPerf.features, null, 2)
copy(JSON.stringify(window.__dshBugPerf, null, 2)) // Chrome DevTools 的 copy
console.table(window.__dshBugPerf.diag.samples.slice(-30))
```

要把曲线带走,复制采样数组到表格工具画图:

```js
copy(JSON.stringify(window.__dshBugPerf.diag.samples))
```

`diag.samples` 最多保留固定数量,长时间页面不会无限增长;需要更早的历史,在复现前先打开上报并保存数据文件。

### 3. 采样通道

内存采样始终运行:每 5 秒记录一次堆、DOM、连接和流计数,每 2 秒探测一次事件循环阻塞,并记录 longtask 与最近错误。采样与停滞判定相互独立:`stuckSession` 只看会话加载态是否停滞,主线程长任务与阻塞只进入采样,不作为重连依据。

上报默认关闭;默认不产生 `/api/dsh-bug-perf/diag` 上报请求、不写采样文件(配置路由仍会请求一次)。需要留档时,在行配置中显式开启:

```yaml
- id: bug-perf
  name: '@mzzsfy/dsh-bug-perf'
  config:
    diag:
      enabled: true
      reportEvery: 12
```

保存后刷新页面生效;配置热改不会重启已存在的上报定时器,与其它客户端开关一致。

开启后,每 `reportEvery` 次采样发一次 `POST /api/dsh-bug-perf/diag`(JSON 请求体);每次采样间隔固定,`reportEvery` 以采样次数计,不是秒数。上报落地为宿主数据目录下的单行 JSONL,按宿主 home 隔离,同一台机器上的多个宿主/测试实例各写各的文件;宿主重启不会主动清理该文件,后续上报继续追加(轮转行为由 L1 用例覆盖,宿主重启持久化未单独实测):

| 平台 | 默认路径 |
|------|----------|
| 所有平台 | `<DSH_HOME 或 ~/.dsh>/dsh-bug-perf/diag-<port 或 pid>.jsonl` |

路径覆盖(测试与多实例隔离同样适用):`DSH_BUG_PERF_DIAG_FILE` 指定完整文件路径,优先级最高;`DSH_BUG_PERF_DIAG_DIR` 指定目录并使用其中的 `diag.jsonl`;两者都缺省时从 `DSH_HOME`(未设置用 `~/.dsh`)派生,文件名按宿主监听端口(未监听时用进程 id)区分。

文件超过 2 MB 时轮转为同名的 `.1` 文件,只保留这一份旧文件;轮转成功后当前文件从空开始。轮转失败(文件被占用、权限不足等)不会跳过当前样本,只保留旧文件并继续追加。读取最近几条:

```powershell
Get-ChildItem "$env:DSH_HOME\dsh-bug-perf\diag-*.jsonl"
Get-Content (Get-ChildItem "$env:DSH_HOME\dsh-bug-perf\diag-*.jsonl" | Select-Object -Last 1) -Tail 3
# DSH_HOME 未设置时用 $env:USERPROFILE\.dsh\dsh-bug-perf\
```

```bash
tail -n 3 "${DSH_HOME:-$HOME/.dsh}"/dsh-bug-perf/diag-*.jsonl
```

单行 JSON 的字段:

| 字段 | 含义 |
|------|------|
| `at` | 上报时的客户端时间戳(毫秒) |
| `path` | 页面路径,用于区分工作区/会话 |
| `totals` | 累计 `opened` / `closed` / `messages` / `sent` |
| `last` | 最近几次采样,字段同 `diag.samples` |
| `blockedMs` | 最近一次事件循环阻塞时长;没有阻塞时为 0 |
| `longTasks` | 最近几条长任务 `{t, ms}` |
| `errors` | 最近几条错误消息 |

数据只写本机磁盘,不上传外部服务;默认不采集到磁盘。开启后文件可能包含页面路径与错误文本,对外分享前先脱敏。

### 4. 判定表

| 症状 | 先看哪个读数 | 结论与排除 |
|------|--------------|------------|
| 页面越用越慢,`heapMB` 持续上升而 `nodes` 平稳 | `diag.samples` 的 `heapMB` 与 `nodes` | JS 堆在增长,优先怀疑监听器、回调或对象未释放;DOM 节点数平稳可排除“DOM 累积导致”的解释 |
| `nodes` 持续上升,`heapMB` 不一定同步 | `nodes`、`messages` | DOM 未回收,常见于消息列表/历史记录累积;若 `messages` 不增而 `nodes` 增,查其它动态节点与未卸载视图 |
| `liveSockets` 或 `activeStreams` 只增不降 | `liveSockets`、`activeStreams`、`totals.opened/closed` | 连接或流泄漏;若 `opened` 增长而 `closed` 不增长,先查连接关闭路径,不要先归因于渲染 |
| `longTasks` 密集或 `blockedMs` 偶发 | `longTasks`、`blockedMs` | 主线程被同步任务占满,属 `jobStreamLimit` 的目标场景;网络慢只会让等待变长,不会制造密集的 longtask。该读数只用于诊断,不会触发重连 |
| `totals.opened` 增长而 `closed` 不增长 | `totals` | 连接没有被正常关闭;结合 `liveSockets` 看是否为持续建立新连接;健康重连应同时增加 `opened` 与 `closed` |
| `errors` 反复出现同一条消息 | `errors` | 固定异常源在重复触发;只有消息没有堆栈,需回到 console 找同文案的抛出点,单次偶发错误不能据此下结论 |
| `heapMB` 缺失 | `samples[].heapMB` | 浏览器没有 `performance.memory`(非 Chromium 常见);改用 `nodes`、连接计数与 longtask,不能把缺失当成 0 |

### 5. 各功能为什么不生效

逐节读 `features`,不要只看总开关:

- `features.<功能>.installed === false` 且 `reason === "disabled"`:该节 `enabled` 为 false;看 `window.__dshBugPerf.config` 是否是刚保存的配置,必要时刷新页面。
- `reason === "already installed"`:包装已存在,通常是 HMR/重复装载;不是功能失效。
- `reason` 含 `waiting for webTerminals`:终端视图尚未创建;打开一次终端再看。
- `reason` 含 `webTerminals.view missing`:终端视图服务存在但缺少 `view` 入口,通常是宿主版本结构变了;`webTerminals unavailable` 则是整个服务都不在场,两者都不要靠改阈值绕过。
- `reason` 含 `gateway client unavailable` 或模块错误:模块表/宿主导入链问题;先修宿主加载,再谈补丁。
- `listSlim` 不在 `window.__dshBugPerf.features`;看宿主输出的 `[dsh-bug-perf] 列表瘦身 已装载`。出现 `sessionController.list 不可用,跳过` 或 `装载失败` 时,按同一条日志的 reason 处理。
- `sessionWindow` 同样不在客户端 `features`;宿主侧装载成功时输出 `[dsh-bug-perf] 历史窗口 已装载 (follow,page,events)`,但该行走 `ctx.logger`,是否进 stdout/日志文件取决于宿主日志配置(隔离工位实测 stdout 不含 logger.info)。可靠判据是行为:打开同一会话后 DOM 条目数与下行事件数应下降。窗口只在宿主侧收敛,浏览器抓包看到的上行请求仍是客户端原始参数(500 条 / 2 轮),不能用上行帧判断是否生效。宿主内所有调用方都受同一份配置约束,排查某个功能取不到更早历史时先看这里。
- `installed: true` 但目标行为仍不出现:补丁已装上但结构没命中,或宿主已改变协议;按 L3 的场景重跑,不要把“装上”当成“生效”。

### 6. 日志前缀约定

客户端与宿主统一用 `[dsh-bug-perf]`:

| 日志 | 含义 |
|------|------|
| `[dsh-bug-perf] applied {...}` | 客户端配置到达并完成各节安装;后面 JSON 是各节状态 |
| `[dsh-bug-perf] terminal watchdog installed` | 看门狗已挂到终端视图 |
| `[dsh-bug-perf] terminal stalled, reconnecting` | 终端输出停滞,正在重连 |
| `[dsh-bug-perf] session stalled, requesting reconnect #N` | 会话停滞,发起第 N 次重建 |
| `[dsh-bug-perf] session recovered after N reconnect attempt(s)` | 重建后恢复 |
| `[dsh-bug-perf] socket keepalive disabled: ...` | 保活被熔断或主动关闭,原因在冒号后 |
| `[dsh-bug-perf] watchdog tick failed: ...` / `apply failed: ...` | 运行期/装载期异常;先处理它 |
| `[dsh-bug-perf] terminal width proxy disabled: ...` | 字宽代理创建 iframe 或测宽失败后已回退原生,原因在冒号后 |
| `[dsh-bug-perf] 列表瘦身 已装载 (keep=... ttl=...ms)` | 宿主列表瘦身装载成功 |
| `[dsh-bug-perf] 列表瘦身 ... 跳过/装载失败 ...` | 宿主结构不匹配或装载异常 |

日志是线索,不是错误等级;`warn` 也可能只是宿主结构不匹配后的正常降级。

### 7. 隐私与安全

- `diag` 是写磁盘的副作用路由,与 `config` 一样不自建认证层:首个处理行经共享 route-gate 回问宿主 `webserver/authorize` 闸门(无 cookie 401、不可信 Host 403),写请求再叠同源 `Origin`↔`Host` 与 JSON content-type;非 POST 先挡跨源(GET 跨源 403、同源 405)且不触达磁盘;`ctx.bail` 缺失的精简上下文放行。通过闸门的同源 POST 可以向数据文件追加一行,这是默认关闭的原因之一。
- 写入量受轮转上限约束,但单个文件仍可被写入到上限;不要在不可信网络暴露宿主端口。
- 上报只走本机数据文件,不向外部服务上传;文件内容含页面路径与错误消息,分享前先检查。
- payload 放在 POST JSON 请求体中,不进入 URL 与访问日志;不要把敏感内容写进页面路径或错误消息。
- 关闭 `diag.enabled` 并刷新后只停止上报,内存采样继续运行并保留在 `window.__dshBugPerf.diag`,供现场排查使用;停滞判定不依赖采样。

## 已知限制

- 看门狗只恢复客户端消费链的卡死,不修复宿主侧丢帧;自愈会断开旧 attach 流,冻结期间的输入本来未生效。
- 看门狗只对运行中的终端自愈:已退出/失败的终端不再 `connect()` 重放,避免在切回已退出终端后多出一次重连与快照。
- 只读旁观视图(本端从未持有写权)不触发自愈,避免多客户端场景抢控制权。
- 会话切换到带终端的会话会卸载并重新挂载终端;`terminalSnapshot` 只去掉可视区外滚动历史的样式,可视区本身仍按原样渲染。可视区逐格密集着色时 xterm 的 DOM 渲染成本仍在(隔离夹具实测可占总长任务的大部分),这部分需宿主保留终端实例或换渲染器才能消除;历史快照的体积、传输与解析成本由本补丁降低。测量与取舍见[终端会话切换卡顿排查](docs/终端会话切换卡顿排查.md)。
- `terminalAutoHandBack` 只在宿主 `handBack(false)` 的规则内自动交还:前台有其它程序或无法观察前台时宿主返回 `needs-confirmation`,本补丁不代为确认;一次空闲窗口超时后不会在程序运行期间反复探测,要等用户再次键入开启下一窗口或手动交还。用户创建的终端、已 `agentReleased` 的终端和已退出的终端不参与;周期检查存在低开销后台定时器,卸载后清理,功能关闭后只保留探测而不触发交还。
- 字宽缓存先查页面内存，再按计算样式、设备像素比、文档语言和文本哈希查 `localStorage`。命中时无需创建镜像或调用 Canvas。两级容量有界，持久化不存终端原文，写入节流并在 pagehide/卸载时同步落盘；存储不可用、损坏或超配额时仍可用内存缓存。字体加载事件使已加载的旧宽度失效。系统字体文件在两次访问之间更换且样式签名不变时仍可能命中旧值；多个标签页并发写入以最后一次快照为准。
- 前台和空闲预热共用冷测量逻辑。仅当 xterm 按单字重复测量、样式符合要求时，分别对可见 ASCII 和基本汉字用隐藏 iframe 核对首个字符与代表字。整组等宽且与 `OffscreenCanvas` 逐项一致后，后续字符仍逐个测量，只有宽度等于校验值才采用。抽样不能证明每个回退字体的所有字形都等价。未知宽度、组合字符、表情、特殊间距和 Canvas 异常使用镜像；自定义 `@font-face`、不支持的布局及镜像异常沿用原生 DOM。镜像仍可能触发页面布局，优化不消除终端挂载和渲染耗时。
- 合并窗口内的重复重建被折叠为“首次立即执行 + 窗口内一次尾随执行”,20 次间隔 5ms 的 `restart()` 实测产生约 2-3 次 attach。
- 保活帧只在会话流连接上发送,且不替代宿主心跳;链路真正断开时仍会走宿主重连流程。
- 保活补丁只覆盖安装之后新建的连接,且每个被覆盖的连接常驻一条检查定时器;关闭开关后恢复原始 `WebSocket`,已存在但不被覆盖的连接本来就没有保活。
- 停滞判定要求会话流容器里没有任何有效消息行(按宿主口径排除分组行、过程行、空行与隐藏子树),且加载提示文本与宿主文案完全一致(中文「载入历史…」与英文「Loading history…」);宿主更换文案或结构时提示不再出现,但不会误报,终端等其它区域的输入框不影响判定。
- 停滞计时期间,行数、节点数或正文长度任一变化都会重置计时;大历史会话正常渲染不会被打断。页面不可见(切到后台标签页)时暂停判定并作废本轮计时,避免后台节流造成的时间差被误读为停滞。主线程长任务与事件循环阻塞只进入 `diag` 采样,不作为重连依据:同步解析大历史同样占满主线程,按阻塞重连会打断正常加载。
- 列表瘦身的白名单是当前列表行消费面的快照:宿主新增列表行字段时需要同步 `KEEP_PROJECTIONS`,不会自动降级为未裁剪;被裁字段仍可经会话详情接口取回,但任何直接读取列表投影的第三方插件会看到裁剪后的值。`subagentCatalog` / `subagentTiming` / `subagent` / `forkLineage` 常驻保留:宿主 client 用列表 block 播种投影 store(未打开的会话无详情刷新),裁掉会让子会话行、徽标与分支血缘消失。
- 列表缓存只服务 owner 与本地调用;非 owner Remote 主体不读写缓存、不裁剪。宿主恢复会话时重复发布的摘要按会话合并,在返回列表时仅更新已存在且来源、父会话和目录一致的行,按 `updatedAt` 重排,不延长 TTL:带投影的摘要按 `asOfSeq` 水位合并(列表行水位更高时保留原行),不带投影的摘要(宿主投影计算失败或冷缓存为空)只刷新运行状态等标量字段、保留行内已有投影。无法匹配的新增行不自行插入:构建中继续共享当次结果但不缓存,下次请求由宿主重新枚举。未知形状(含 `formatStatus: 'migration-required'`)或 `api-session/removed` 使缓存失效,不把释放实时会话等同于删除。
- `agent/inbox/spliced` 只撤回相应行的旧 `inbox` 提示,不塞入空队列、不重放变更、不改写 `asOfSeq`。提示缺失表示未知,队列由后续宿主摘要、实时控制流、详情或缓存过期后的列表对账;此补丁不操作队列本身。其余未推送的元数据仍可能滞后一个 TTL。
- 缓存未按 `request` 建键:当前宿主 `session/list` 的 request 无分页参数;宿主引入分页或新增列表顶层字段时,需要改为按 request 建键或缓存完整响应。
- 首个真实 owner 请求仍承担一次宿主列表构建,复用首个请求的调用上下文;各等待者独立取消,全部取消或插件卸载时中止构建。同一服务重复装载会跳过新实例,先装载实例卸载后需刷新页面/重载插件恢复瘦身。
- 列表瘦身包装的是宿主 `sessionController` 服务面;宿主将该方法移入其他服务或改变返回协议时,补丁表现为不再裁剪(形状不符原样透传),不会崩页面,但需要按 `兼容性测试.md` 的 L3 重新核对。
- 列表投影通知节流只合并宿主列表重建通知,不改 WebSocket 协议,也不裁剪宿主下发的投影;高频信息投影的列表行展示最多滞后一个 `windowMs`,当前会话详情的 `useProjection` 与投影 store 仍即时更新。结构键集合是当前官方列表消费面的快照,宿主新增列表可见投影键时需同步 `LIST_PROJECTION_STRUCTURAL_KEYS`,否则新键会按高频处理。依赖官方 `sessions.manager.handleControlFrame`、`manager.notifier.markDirty` 以及 `projectionStore.subscribeAny -> markDirty` 传播路径;`manager.applyListBlock`、`manager.handleConnected` 存在时一并包装,缺失时仅保留控制帧节流,宿主改结构时补丁 fail-open 并记录原因。
- 主动重建复用宿主 `connection` 服务:它中止当前 generation 并立即重试,订阅由宿主重新下发,不刷新页面、不丢输入;用尽重建次数后才显示提示条,刷新按钮只是最后手段。有注入能力但 `connection` 服务未就绪时等待,等待期不安装停滞自愈;无注入能力且 `connection` 缺席时才退化为只显示提示。
- 历史窗口收敛只下调请求预算与轮边界下限,不改变宿主的分页与补齐语义:首屏变小后向上滚动会多出几次 history 分页往返;按 `throughSeq` 跳转到旧消息时,客户端会继续向前翻页直到覆盖目标,功能正确但往返次数增加。在当时的夹具与默认 200/30/2 下,首屏条目从 55 降到 32 时长任务从 2136ms 降到 1316ms(-38%);同一夹具继续降低首屏条目没有进一步下降,剩余开销来自客户端固定渲染成本。
- 带 `maxMessages` 的历史请求,窗口由消息硬上限与 turn 边界中先触发者决定:宿主在消息数达到 `maxMessages` 时立即按消息截断,否则在"消息数达到 `minMessages` 且跨过 `minTurns` 个轮起点"时按轮起点收口;不带预算的请求不注入 `maxMessages`,只收敛轮边界字段。旧默认 200/30/2 下单个超长轮可以把首屏带到 200 条消息;默认改为 30/30/2 后超长轮最多带出 30 条消息。本轮隔离页面只复核了结构:真实超长轮快照首屏条目 476→85、DOM 节点 11,629→3,504;未做长任务耗时和分布对照,不能据此单独宣称卡顿时长下降。历史目标会话(46,314 事件)实测首屏 559 事件 / 841KB,把 `minMessages` 调到 30 后为 358 事件 / 372KB。
- 包装是宿主进程级的,对宿主内所有调用方生效:`dsh-boss-simulator` 的 session-adapter 用 `maxMessages: 100` 翻页,配置低于 100 时它的往返次数会上升(它不带预算的 `follow` 不受影响);`dsh-context-manager` 为 fork 锚点发 `maxMessages: 100` 的 follow,配置低于 100 时其翻页往返次数会上升(近轮不受影响)。默认上限 30 低于这两处调用,因此默认配置会减少它们单页带出的消息数、增加往返;如果更在意 fork 预取速度,可把 `maxMessages` 调高。
- 依赖官方内部结构(`RemoteStream`、`webTerminals.view/views/connect`、会话流协议帧格式与 `/api/remote.mux` 路径、`[data-chat-flow]` 容器与加载提示文本、`sessionController.list` 与列表投影形状、`sessionController.follow/page/events` 的请求字段与原型方法位置、`BrowserTerminal#attach` 与序列化器/屏幕缓冲、`ctx.invocation.peer.principal` 主体判定),宿主升级后需按 `兼容性测试.md` 的 L3 重新验证。
- `listProjectionQuiet` 依赖官方 client 的 `sessions.manager.handleControlFrame`、`manager.notifier.markDirty`、`projectionStore.subscribeAny -> markDirty` 传播路径,以及可选的 `manager.applyListBlock`、`manager.handleConnected`;宿主升级后需按 `兼容性测试.md` 的 L3 重新验证,形状不符时保持原行为并记录原因。
- `lowMotion` 靠全局 `!important` 规则压 `animation-iteration-count`,对 CSS 动画生效;JS/WAAPI 动画、`transition` 与 `animation-timeline` 滚动驱动动画不受影响。自带 `!important` 或内联样式的无限动画仍会运行;装饰性无限动画停在终态(文本流光、时间线流动只播一轮),运行状态点按 `keepSpinner` 保留旋转并以 `spinnerSteps` 步进,其余插件里依赖"无限循环持续可见"的装饰动画都只在首轮可见。样式带 `data-plugin`/`data-style` 归属标记,插件卸载时移除。实测保留状态点旋转会增加部分 GPU 开销(见 `兼容性测试.md`),追求最低负载可关闭 `keepSpinner` 或调低 `spinnerSteps`。
- `diag` 默认关闭;开启后每 `reportEvery` 次采样发一次 JSON POST,payload 全部放在请求体;不重试、不补发,页面关闭时未发送的样本会丢失。内存采样始终运行,关闭上报不等于关闭采样。2 MB 轮转由 L1 用例覆盖;宿主重启后继续追加按实现语义描述,尚未单独实测。

## dsh 版本兼容

- `hostMin`: `0.2.1-rc.2`(依赖的 client 内部形态与宿主 `sessionController.list` 面在该版本起可用)。
- `jobStreamLimit` 的准入判定读 `workspaces.list` 与 `uiSession.isMain`;两个服务都按使用点软读,缺失时退化为"按未归档放行/先到先得",不影响其他功能。
- 历史验证版本(2026-11 前后):`0.2.1-rc.2`(旧两功能完整功能面)、`0.2.2-rc.1`(旧两功能完整功能面;新增功能见下)。
- 2026-11-09 及之前的窗口记录:`socketKeepAlive` / `stuckSession` 当轮只在 `0.2.2-rc.1` 隔离工位验证;`jobStreamLimit` 已完成生产页面实测(2026-11-09,旧判定按"非子 agent 会话")与 0.2.2-rc.1 隔离工位复测(未归档会话 + 当前视图放行,见 `兼容性测试.md` 状态表与 #24/#24b);当轮 `dshReleases` 的既有条目不含这几个功能,升级宿主后须按 `兼容性测试.md` 重新核对。
- `listSlim` 从 `dsh-session-manager` 迁入,依赖宿主 `sessionController` 服务与 `ctx.invocation` 主体判定;迁移后完成宿主接线、配置归一化与 L1 单元验证,仓库 `node scripts/smoke-load.mjs` 当时全包通过,0.2.2-rc.1 隔离 boot 页面/激活通过,隔离宿主进程内同构 invocation 多主体取证通过(#33/#34;真实 Liveshare server 未部署);旧包 0.10.0 共存实测确认 viewer 泄漏。当轮 `dshReleases` 未单独登记该功能。`dsh-session-manager` 已同批发布 0.11.0(旧包装的鉴权绕过随之消除)。
- 现行兼容窗口(2026-12-26 实算):主测 0.3.0-rc.5(full PASS)、基线 0.3.0-rc.4(crash-only PASS);另 `DSH_COMPAT_VERSIONS=0.4.0-alpha.1` 实测 full PASS,manifest 已登记 `dsh.compatibility.dshReleases["0.4.0-alpha.1"]="compatible"`。本包保留旧宿主路径,`hostMin` 维持 `0.2.1-rc.2`;以上 0.2.x 条目为历史实测记录,功能面逐格复验以 `兼容性测试.md` 的 L3 断言为准。
- 兼容性细节与逐版本证据见 [兼容性测试.md](兼容性测试.md)。

## 安装

```sh
dsh plugin add @mzzsfy/dsh-bug-perf
```

或在 profile 的 `cordis.patch.yml` 插入 `- id: bug-perf` 行并安装包。
