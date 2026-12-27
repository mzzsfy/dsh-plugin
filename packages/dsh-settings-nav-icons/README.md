# @mzzsfy/dsh-settings-nav-icons

DeepSeek Harness 纯前端插件：按设置分区名称替换默认齿轮，为 dsh-market 市场卡片提供语义图标。**图标可以重复，分区以按钮名称为准。** 点击名称或图标，或聚焦按钮后按回车，仍由宿主打开对应分区。插件不改按钮、焦点、选中状态和导航目标；名称变化时按新名重新选图。

## 预览

![设置导航图标](https://raw.githubusercontent.com/mzzsfy/dsh-plugin/main/assets/screenshots/dsh-settings-nav-icons/settings-nav.png)

## 行为

| 场景 | 行为 |
|---|---|
| 分区当前是官方齿轮 | 改写官方 svg 内部内容为专属图形(第三方供给/官方图标 → 声明 → 内置映射 → 分类关键词 → 稳定哈希) |
| 分区当前非齿轮(官方原生图标 / 第三方插件供给的图标) | 不干预,映射或声明命中也不例外;dshmarket 的 `data-dsh-market-nav-icon` 等外部供给标记优先 |
| 左侧导航分区溢出(弹窗高度不足) | 列表区域滚动,标题固定;官方无滚动机制,溢出被弹窗裁剪致底部分区不可达。列表由插件自有标记 + 样式表补偿,不依赖宿主类名 |
| 客户端形态:Web / 桌面版(Electron) | 同一套锚点(渲染器的 `settings.section.icon` slot 锚点 + 齿轮 svg 判据),与客户端 bundle 编出的 CSS Modules 哈希前缀无关 |
| 市场卡片头像槽(有名称锚) | 按插件名取图替换作者头像/字母色块 |
| 语言切换导致 label 变化 | 已改写的分区按新 label 重新取图改写;双语分区声明按等价组跨语言命中 |
| 面板关闭后重新打开 / 会话切换 | 新渲染的齿轮自动再改写 |
| 声明变更(注册新值/撤销) | 受影响分区 svg 内容就地重写,头像槽重新取图 |
| 插件卸载 | 观察器随 `ctx.effect` 销毁,重载页面即恢复官方默认 |

改写采用**内容制**:直接替换官方齿轮 svg 的内部内容,不新建节点——节点、class、宽高等呈现属性与 DOM 位置全部保持官方原样(只就地增删 `data-navic` 记账、`data-navic-orig` 官方原样备份、`data-navic-yield` 让位记账三条 `data-*`,见「实现要点」),其他插件针对官方图标的 CSS(如按 `> svg:first-child` 隐藏、伪元素 mask 叠加)照常作用于改写结果,不会出现双图标。

## 取图优先级

```
第三方供给图标(dshmarket data-*-nav-icon 等)
  > 官方原生非齿轮图标
  > 外部声明(register)
  > 内置映射(ICONS)
  > 分类关键词(NAME_RULES)
  > 稳定哈希备用池(FALLBACK)
```

- **第三方供给 / 官方图标优先**:dshmarket 已用 `data-dsh-market-nav-icon` 等公开标记接管自己的行,本包直接让位;DSH 官方给官分区下发非齿轮图标时同样不碰。两者都不覆盖。
- **外部声明**:其他插件运行时注册自己的 label/插件名 → 图标,优先级最高(见下节)。
- **内置映射**:官方分区与未自供给的第三方分区(兜底接管;已声明供给权的分区让位,见实现要点「兜底边界」)。查表只认自有键:分区 label 恰为 `constructor`/`toString` 等原型链成员时落关键词/哈希,不取继承值。
- **分类关键词**:插件名/分区名整词命中语义关键词得主题图(git→分支、im→机器人、search→放大镜、usage→图表、wallet→钱包、dash→表盘、扩展/插件→魔方、Agent/智能体→星芒等 23 组规则);整词边界匹配,`im` 不误伤 `important`。中文 `扩展`/`插件` 与 `Agent`/`智能体` 也参与分类,示例:`Agent 扩展` 取魔方,`Agent 管理` 取星芒。
- **备用池**:星芒/层叠/标签/网格四个中性图形,按名称稳定哈希取一个——同一名称永远同一图形,重渲染不闪动。dsh-market 目录内全部插件(含下载量前 1000)至此都有图标。

## 图标声明机制(其他插件接入)

设置分区或市场插件自定义图标,在 client 半区加载后调用:

```js
// 方式一:nav-icons 已就绪时直接注册
window.__navicIcons.register({ '消息通知': 'bell' })

// 方式二:nav-icons 未就绪时入队,由其启动时排空
;(window.__navicIconQueue ??= []).push({ '消息通知': 'bell' })
```

- 键:分区显示文本(设置导航)或插件名(dsh-market 卡片)。两域共用一张表,同名时以先命中者生效,键请取不易与官方分区撞名的插件名。官方双语分区按等价组解析:任一语言 label 作键,两种语言下均命中(消除语言切换的声明键漂移)。
- 值:内置 glyph 名(`tune/theme/bot/market/cube/mcp/shield/cards/plan/bell/wrench/archive/spark/layers/tag/grid/git/search/term/chart/code/doc/db/flow/globe/lock/image/zap/wallet/gauge`)或完整 16×16 `<svg>` 字符串。svg 字符串过**四重白名单安全门**(标签门 + 属性门 + 颜色值门 + 文法门):
  - 标签门:只认 `svg/path/circle/rect/line/polyline/polygon/ellipse/g/defs/linearGradient/radialGradient/stop/title/desc`;`script`/`style`(内联样式全文档生效且 @import 可外联)/`foreignObject`/`use`/`image`/`a`/`template` 与 SMIL 动画(`animate`/`animateTransform`/`set`/`discard`)等载体一律拒收。
  - 属性门:表现层属性(`fill`/`stroke`/`stroke-width`/`stroke-linecap`/`stroke-linejoin`/`stroke-dasharray`/`opacity`/`transform`/`class`/`id`/`aria-hidden`/`aria-label` 等)按全局表,标签专有属性(`d`/`points`/`cx`/`viewBox`/`offset`/`gradientUnits`/`data-navic` 等)按标签表逐项放行;其余属性(含 `style`、`href`、`xlink:href`、`attributeName`/`attributeType`/`from`/`to`/`values`/`begin`/`dur` 等 SMIL 属性、`filter`/`clip-path`/`mask`/`marker-*` 等引用型属性、任何 `on*` 事件属性)不在任何白名单内即拒收。
  - 颜色值门:`fill`/`stroke`/`color`/`stop-color` 只认颜色字面量(`none`/`currentColor`/字母命名色/`#hex`/`rgb()`/`hsl()` 系)与指向**本值内已定义 id** 的 `url(#id)`;外部 URL、协议相对地址、`data:`、`url(#id) red` 兜底色语法、`var()`、`expression()` 一律拒收(官方 sprite 与页面其他 id 不可达)。关键字/十六进制/函数名大小写不敏感,`url(#id)` 的片段是 DOM id,大小写敏感、按原样与 `id` 属性比对。
  - 文法门:严格子集解析——唯一 `svg` 根且根外无内容、双引号属性、开闭标签严格配对、嵌套深度有上界;实体引用(`&`)、注释、CDATA、处理指令、DOCTYPE、命名空间前缀(`xmlns:xlink`/`xlink:href`)、未加引号属性值一律拒收(这些形态在浏览器解析下语义可变,不作兼容猜测)。长度 ≤4096 字符;glyph 名查表只认自有键(`Object.hasOwn`),原型链成员不可达。
  - 图元门:必须含至少一个非退化图元——`path` 的 `d` 至少一条非零长度段(只有 moveto、原地指令、退化弧的 `d` 不画)、`polyline`/`polygon` 的 `points` 至少两对坐标,`circle` 的 `r`、`ellipse` 的 `rx`+`ry`、`rect` 的 `width`+`height` 为正,`line` 任一坐标非零;`defs`/`title`/`desc`/渐变容器内的图元不参与渲染,不计入。空壳 `<svg/>`、只有 `defs`/`title`/`desc` 或渐变、几何缺失、尺寸为 0、零长度段与单点折线的声明不是图标,一律拒收:零绘制内容写进官方 `innerHTML` 等于把齿轮清空(记账后还会因幂等比较而永久空白)。
- 声明值经归一化后写入注册表;同值重复注册幂等短路;非法值(未知 glyph/被安全门或图元门拒绝/非字符串)撤销该键声明,该分区回到内置映射或关键词/哈希默认管线,已改写的 nav svg 内容就地重写。
- 声明持久化在 `window.__navicIconDeclarations`:本插件 client 半区热重载会重跑工厂而生产者不重发注册,持久层让重装实例恢复声明,页面刷新随 window 释放。
- 污染面收敛在 `window.__navicIcons` 单一命名空间,插件卸载时移除 API、取消已排定的重绘、队列恢复数组形态——卸载后生产者按上方「方式二」入队等待下一实例,不再驱动 DOM 改写;重载页面后全部还原为官方图标。

本仓库走此机制显式声明的插件包共 17 个(含本包自画像),不依赖关键词/哈希推导;仅插件配置卡(`plugins.bundle.config`)而无导航分区的 dsh-bug-perf、dsh-keep-working 与库 dsh-common-tools 不声明(其市场卡片按关键词/哈希兜底取图)。键为「分区 label + 市场短名」双形态:usage-panel(账号余额、dsh-usage-panel → wallet)、usage-dash(使用统计/Usage、dsh-usage-dash → gauge)、turn-notify(消息通知、dsh-turn-notify → bell)、maintain(版本与运维、dsh-maintain → wrench)、session-manager(会话归档、dsh-session-manager → archive)、cron-board(dsh-cron-board → plan)、think-expand(dsh-think-expand → spark)、auto-trust-all(dsh-auto-trust-all → shield)、llm-pi-gateway(dsh-llm-pi-gateway → globe)、settings-nav-icons(dsh-settings-nav-icons → tune)、boss-simulator(公司管理、dsh-boss-simulator → plan)、shell-select(Shell 管理 → term)、tool-gate(工具懒加载 → layers)、tunnel(dsh-tunnel → globe)、context-manager(dsh-context-manager → git)、stock-assistant(股票 → 内联 SVG)、run-dashboard(运行看板 → 内联 SVG);仅 host 半区的 auto-trust-all 为声明专设最小 client 半区(llm-pi-gateway 的 client 另有指纹检测 UI)。注册样板由本包测试做契约锁定(清单自动发现,新增生产者即纳入)。

## 内置映射表

| 分区显示文本 | 图形 |
|---|---|
| 通用设置 / General | 调节滑杆 |
| Theme / 外观 | 明暗对比 |
| IM机器人 | 机器人 |
| 插件市场 | 店面 |
| Agent Plugins 市场 | 六边形魔方 |
| MCP 服务 | 服务器堆叠 |
| 认证 | 盾+勾 |
| 侧边卡片 | 分栏面板 |

图形为 16×16 stroke 1.5 轮廓,currentColor,与官方 IconOutline16 视觉节奏一致。模型 / 插件 / Agent 预设是官方专属图标、使用统计(usage-statistics-panel)自带柱状图,均不收录。

分类兜底(非精确映射,按语义取大分类图标):扩展 / 插件 / extension / plugin → 魔方;Agent / 智能体 / 助手 → 星芒;IM / 机器人 / bot → 机器人。精确映射优先于分类;第三方供给与官方非齿轮图标优先于本包任何兜底。

## 实现要点

- 导航滚动补偿:官方 navList 高度随内容撑开,弹窗(overflow hidden)裁掉溢出且无滚动途径,分区一多底部不可达。插件启动时向 head 注入一条样式规则(navList `flex:1 1 0 + min-height:0 + overflow-y:auto + scrollbar-width:thin`),样式表形态对弹窗关闭重开等任意 React 重渲染持续生效;卸载即移除,零残留。列表选择器只认插件打在列表元素上的自有属性 `data-navic-list`(标记即状态,列表节点重建后随下一次扫描重新标记),宿主类名与构建哈希完全不进 CSS;`@media (min-width:768px)` 门控保留,窄屏仍交还宿主的横向导航。
- 宿主适配与匹配锚点(Web / 桌面版同一套):导航格定位用宿主渲染器为 `settings.section.icon` 槽输出的 `data-slot` 锚点(取最近 `button` 祖先),**不使用任何 CSS Modules 哈希类名**——桌面版(Electron)把同一设置弹窗模块编进 app.asar 时会生成另一套前缀(报告者实测 `AnXs9G_*`),写死前缀在任一端都可能失配。分区 label 取格子最后一个元素子节点(宿主 navCell 的 label span)的文本——图标槽在首个子节点内且声明值允许带 `<title>` 等文本,不能用整格 `textContent` 拼 label;label 一律 trim 后匹配,空白 label 直接跳过。导航列表 = 图标格的父元素(宿主 navList 容器),由插件打自有标记后供滚动样式匹配。齿轮判据仍是三代官方默认形态(sprite `use[href^="#dsw-icon-settings-outline"]` / 两代内联齿体),非默认图标一律不动——锚点变稳,识别精度不放宽。
- 已知限制:宿主渲染器若不再输出 `settings.section.icon` 的 `data-slot` 锚点、或导航格不再以 `button` 承载,本包静默停用(不接管、不抛错),需按宿主新结构重新校准锚点;若导航列表不再是图标格的直接父元素,滚动补偿会打在错误容器上(图标改写不受影响)。桌面版与 Web 的这层结构由同一渲染器输出,报告者 0.2.2-rc.5 实测格子 svg 与齿轮判据一致;真机 Electron 的结构差异仍以本包 `兼容性测试.md` 的「桌面版(Electron)适配」节与 D03/D04 为准。
- 实现边界:`settings.*` 子槽位的声明权与渲染权均被原版 `dsh-client-ui-settings-general` 条目占用——`renderSlot` 只授予声明了 `children` 的条目(dsh-client-ui-renderer),而 Slot 声明全局唯一、重复声明即 `already declared`,因此任何插件都无法在保留设置页内容的前提下接管 Shell 重绘导航。DOM 观察是唯一不依赖官方契约变更的路径(dream-skin 与 dsh-better-sidebar 各自内置了同原理的一次性 hack)。
- 内容改写制:决策只对官方齿轮(三代齿轮识别:0.1.x 内联 `M14.0861` / 0.1.7 起 primitives IconSettingsOutlineMedium 齿体 `M13.0107 7.79377` / 0.2.2 起 sprite 引用 `use[href^="#dsw-icon-settings-outline"]`;官方分区语义图标非齿轮一律不动,插件注册分区走齿轮 fallback)生效,`applyDecision` 写官方 svg 的 `innerHTML` 并把记账(`data-navic` = label)与官方原样备份(`data-navic-orig`)落在官方 svg 自身;不新建节点、不改官方呈现属性(class/width/位置等原样)、不驱动 style,官方 svg 上只增删这三条 `data-*` 记账(让位格另落 `data-navic-yield`)。React 安全性依据:官方 nav 图标是静态子树,重渲染前后 element 引用相等即 bailout,改写内容稳定存活(0.1.x 的 NotFoundError 仅源于 remove 节点本身);升级残留的旧注入节点(`data-navic="1"`)在每个单元格裁决之前**无条件**清除(外部供给格/让位格虽不产生决策同样清,首个 svg 是官方节点本身故豁免;只清 primary 之外的直接兄弟,图标内容里的嵌套 svg 不动)。改写后的 svg 非齿轮且带记账,与"未处理的官方原生非齿轮 svg"靠记账区分——因此声明变更不删记账,由 `registerIcons` 对命中键的 nav svg 以 `resolveForLabel` 全链(声明 → 内置映射 → 关键词 → 哈希)就地重写内容,头像槽(非 svg 节点)仍走清账重贴。记账相等不直接等价于已完成改写:内容须仍含渲染树内的可绘制图元,旧版本把零绘制声明(空串、仅 `defs`、仅 `title`)写进过 `innerHTML`,这类格子按同一取图链重写而自愈。
- 兜底边界(非默认 icon 一律不管):插件对**自己的**分区自行供图是合法形态(如 dshmarket 对自己行的 mask 插头),本包是兜底层,供给权已被声明的格子不碰——识别 cell 上的他包公开声明标记(`data-*-nav-icon`)即让位;若本包旧代已改写该格(残留),自动回退:恢复官方原样(`data-navic-orig` 备份优先,`data-icon` sprite 重建兜底)、清记账、落 `data-navic-yield` 让位记账永不重入;两条线索都不在场则零动作(不猜官方原样,留给下一轮重试)。yield 格的图标呈现完全归外部供给方,其自身对官方 DOM 演进的适配自负(案例:dshmarket `> svg` 直子选择器在 0.2.2 navCell span 包裹下失效致双图,dsh-market/dsh-market#1104)。
- 市场卡片头像槽记账为插件名,IMG/DIV 同构处理:原节点以行内 `display:none` 隐藏(hidden 属性是 UA 样式,会被市场卡自有类规则压过致双图标)、注入图标跟随(不触碰 React 受管子树),换名重贴按父容器范围清理旧注入、不误删外来兄弟。幂等须三件齐备:记账相等、行内隐藏在场、紧随槽体之后的那个注入节点内容仍可绘制——React 重渲染摘掉注入节点或旧版本注入过零绘制空壳时同样重贴自愈;判据锚定槽的下一元素而非父容器任意节点,同一行里两个槽共用父容器时缺图的槽不会被另一槽的注入满足。
- 生命周期:单个 `MutationObserver` 常驻 `document.body`(`childList` + `subtree` + `characterData` + `attributes`(仅 `style` 属性域);childList 通道放行元素级变更，纯文本节点替换与 characterData 通道均按目标域精确放行——label 与市场卡片名所在行内的文本改写才唤醒,流式正文等域外文本变更不唤醒,attributes 通道仅头像槽的 style 变更放行——行内隐藏被外部清除(如 React 重渲染)后的自愈重贴入口,变更去抖到 `requestAnimationFrame` 扫描,单元格与头像槽合并为单次全文档遍历,扫描结束 `takeRecords` 消除自产写入回波;`ctx.effect` 持有,卸载即断开并取消已排定帧,已停止实例的注册入口短路、不驱动 DOM。观察器句柄、在途帧与滚动样式元素挂 window 代际槽(HMR 重评估先拆上一代三者,滚动样式对旧版槽缺字段宽松判空),帧句柄与槽同步(跨代取消真实可达)。常驻全文档观察是已知性能取舍:装饰性插件的目标域(设置弹窗/市场卡片)无稳定根锚点,两级观察的回归风险大于收益。
- 纯逻辑层(映射表 + 改写决策)在 `src/logic.mjs`,`src/client.js` 内嵌同源实现,`node --test` 以同一套场景对两份实现做 parity 验证(全表 deepEqual + 安全门文法常量与正则逐项对表 + 决策函数逐函数源码对比),另有编排层契约测试(注册校验/队列三态与时序/生命周期/头像槽编排/异常隔离)与生产者样板契约测试(清单自动发现,见下)。

## 安装

```sh
dsh plugin --profile web add @mzzsfy/dsh-settings-nav-icons
```

开发安装(仓库工作副本以 NTFS junction 挂进 profile,改代码刷新页面即生效,无需发版):

```sh
node scripts/dev-link.mjs dsh-settings-nav-icons
```

前提:profile `package.json` 的 dependencies 有本包 semver 行、`dsh.profile.bundles` 有本包名(未发布包 registry 拉取会失败,junction 覆盖 node_modules 物理目录后启动只走 realpath)。junction 会被 `pnpm install` / `dsh plugin add` 抹掉,之后重跑本脚本即可。

重启 dsh 后设置面板即生效,无独立设置页。

## 升级 / 卸载

```sh
dsh plugin --profile web add @mzzsfy/dsh-settings-nav-icons      # 升级到最新发布版本
dsh plugin --profile web remove @mzzsfy/dsh-settings-nav-icons   # 卸载
```

插件无 Host 端状态、无持久化副作用,卸载后重载页面即恢复官方默认齿轮。

## 测试

```sh
cd packages/dsh-settings-nav-icons
npm test           # 顶层单元与契约测试,不启动浏览器
npm run test:e2e   # Playwright 无头浏览器夹具,不启动宿主
```

覆盖:上表全部行为场景(齿轮强补 / 非齿轮不动 / svg 记账幂等与 label 重写 / trim 与空 label / 无 svg 降级 / 内容改写与不建节点 / 裁决入口无条件清 0.1.x 残留(外部供给格与让位格同样清、官方首节点豁免、图标内嵌套 svg 保留)/ 外部供给格回退路径(`data-navic-orig` 优先、`data-icon` 重建兜底、两条线索皆无则零动作、回退后只留 yield)/ 声明安全门四重白名单矩阵:标签矩阵 + 属性矩阵 + 颜色值门(含 camelCase/大写 id 的 `url(#id)` 本地引用)+ 文法矩阵与合法边界(本地 `url(#id)` 渐变、`currentColor`)/ 撤销回退取图链 / 关键词边界 / 头像槽 img+div / 导航滚动样式注入与卸载 / 官方 sprite 重建的 `data-icon` 形态门)、映射表契约、双实现全量同源 parity(标签/属性白名单表逐表 deepEqual + 安全门文法常量与六条文法正则(四条颜色 + id/sprite 名)逐项对表,并含"只改 client 侧 SVG_MAX_DEPTH/正则必须变红"的突变负向验证)、README 契约(逐字解析 README 的 glyph 清单、规则组数与内置映射表并与实现逐项对表)、client.js 注册 id 守卫、编排层契约(注册校验 / 属性级载荷经真实注册入口拒收 / 就地重写 / 队列三态 / 生命周期 / 异常隔离 / 持久层恢复)、别名等价查询(lookupWithAlias / aliasKeysOf)、原型链键不取继承成员(内置映射 label 与 glyph 查表均只认自有键,含 Object.prototype 全键与原型字符串用例)、生产者样板契约(monorepo 布局下自动发现全部含声明样板的包,逐包校验入口探测/数组态入队/队列初始化三样板)。

构建哈希回归留在 `npm test`:源码门禁止 `VOzbGW` 及任何 `*_navCell/navLabel/navList/navIcon` 字面量。`npm run test:e2e` 默认使用系统 Chrome,设置 `PLAYWRIGHT_BROWSER_CHANNEL=chromium` 可使用已安装的 Playwright Chromium。浏览器以桌面版实测前缀 `AnXs9G_*` 构造夹具加载 client 全文,断言齿轮格全部改写、滚动补偿计算样式(`overflow-y:auto` + `flex-grow:1` + `flex-basis:0` + `scrollbar-width:thin`)、16 格长列表 `scrollHeight > clientHeight` 且可滚到底、非导航 button(含齿轮 svg 与不含齿轮各一)与导航格内官方非齿轮图标零动作、图标 `<title>` 文本不污染分区名、窄屏(<768px)门控不启用、卸载后样式与 `data-navic-list` 标记清除。

## License

MIT

## dsh 版本兼容

按仓库动态窗口验证(scripts/compat/window.mjs),不预置任何固定版本槽:主测 = 渠道 dist-tag 最新 rc,完全适配口径;基线 = npm latest,不崩溃底线口径;主测与基线同版时收敛单槽。兼容面以窗口实测为准,不逐版本承诺。逐轮实测结论见 `docs/兼容性测试/逐包测试进度.md`(本地维护,不入库)与本包 `兼容性测试.md`。
