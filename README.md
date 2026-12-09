# dsh-plugin

DSH(DeepSeek Harness)插件维护主仓库(monorepo)。

## 仓库结构

```
dsh-plugin/
├── packages/         # DSH 插件包
├── DEVELOPMENT/      # 开发规约(AGENTS.md 拆分主题)
├── scripts/          # 发版/开发态链接/CI 聚合测试、compat 与 echo-upstream 工位、perf 性能基准
├── tests/            # 仓库级测试(聚合器/compat 判定/dev-link/publish/echo-upstream 等)
├── .github/          # CI workflows(test/compat)
└── docs/             # 本地资料(除注明外不入库)
```

> npm 发行的包统一使用`@mzzsfy/*`格式

## 插件一览

| 名称 | 功能 | 简单原理 | 类型 |
| --- | --- | --- | --- |
| @mzzsfy/dsh-usage-panel | 多平台 LLM 账号余额与额度面板:七类 provider(DeepSeek/OpenRouter/Kimi/智谱/MiniMax/NewApi/自定义端点)定期自动查询并画趋势图,用量/余额阈值与窗口重置多通道通知 | 定时调用各平台查询接口并存快照(统一查询间隔 + 指数退避防风控),快照分档留存,面板自绘 SVG 画余额/额度趋势;通知经公共 WS 总线分发,多窗口 IndexedDB 认领 | DSH 双端插件(settings 槽位 + web 路由) |
| @mzzsfy/dsh-usage-dash | 用量统计面板:天/小时/分钟三粒度 token 与请求统计、26 周活跃热力图、会话底栏官方数据后追加增强项与回合费用芯片、多条件分时段定价费用估算;复刻自 [HaoyueQin/dsh-usage-statistics-panel](https://github.com/HaoyueQin/dsh-usage-statistics-panel),致谢原作者 | host 端订阅会话事件采集用量落存储域,web 路由供面板查询;client 端设置面板 + 底栏追加与官方动作行回合费用芯片;定价规则按精确/通配与时段/星期/号段多条件匹配 | DSH 双端插件(storage 域 + web 路由 + 槽位注入) |
| @mzzsfy/dsh-maintain | 版本与运维:自动发现新版本、受管 A/B 宿主升级、宿主与目标组合满足条件时可用的冷安全模式(可勾选本次白名单并预览停用名单，健康落地后逐项恢复)、安全重启 | A/B 切槽前验证候选依赖树和 CLI；冷安全模式保留宿主自带、官方、受保护入口和白名单等，只在切槽锁内原子更新启动 bundle 清单并强制重启；在线更新插件仍拒绝(409) | DSH 双端插件(settings 槽位 + web 路由) |
| @mzzsfy/dsh-think-expand | 流式思考自动展开:始终显示最新一条思考,手动操作优先,打开会话仅展开最后一条,卸载无残留 | 纯前端观察流式渲染,新思考出现即收起上一条;设置卡提供「仅思考(默认)/全部消息」模式开关(localStorage 持久),可选开启独立的工具行展开机;默认形态安装即生效 | DSH 纯前端插件(client 模块,DOM 观察) |
| @mzzsfy/dsh-turn-notify | 回合事件通知:声音 / 系统弹窗 / 页内提示 / webhook / IM / 宿主桌面通知多通道,六类事件独立开关,多窗口只响一次 | host 端观察回合状态,client 端发声;多窗口经公共 WS 总线快照 + IndexedDB 原子认领唯一呈现;系统弹窗不可用(非回环/未授权)降级标题闪烁 | DSH 双端插件(host 观察投影 + client 发声) |
| @mzzsfy/dsh-session-manager | 会话生命周期管理:超期会话自动归档(阈值/周期可配)、归档面板(取消归档 / 删除进系统回收站或插件回收区 / 台账一键重挂载)、归档推送提示 | host 三路触发同一幂等归档评估(timer 软依赖缺失自动降级);取消归档后 10 分钟内评估短路防误归档;删除三次确认,系统回收站不可用自动降级插件回收区,台账承载重挂载 | DSH 双端插件(host 自动归档 + client 面板) |
| @mzzsfy/dsh-keep-working | 持续工作:回合未声明结案就静默结束时自动补一条用户消息把 AI 拉回,直到 present 交付、末行 `TASK_DONE` 或 `TASK_BLOCKED: 原因`;接管中断恢复与重启扫描,可替代 dsh-client-auto-continue | host 端订阅 session/event,按 turn/end 原因判定(结案凭据 + 失败分类 + 无可见输出),按 grace/冷却/退避节奏 followup 一条 user 消息;冷启动扫存储会话按同一判据恢复并重新武装 goal;宿主预检拒绝记下的 `blocked` 与中断同口径恢复(归档会话与子会话除外),预检拒绝打成 `blocked` 的目标重新武装;结案强制(必须 TASK_DONE/TASK_BLOCKED 或 present)可在设置面板关闭,系统提示词不变 | DSH 双端插件(host 恢复引擎 + client 设置面板) |
| @mzzsfy/dsh-llm-pi-gateway | 为官方 PiAiAdapter 提供会话标记增强:Anthropic 注入 `metadata.user_id`,Chat 补会话亲和头(`session_id` / `x-client-request-id`);官方 `llm-pi-ai` 保持启用并继续自服务 | 仅装饰官方 namespace 注册且结构匹配的 adapter;OpenAI 请求透传;不接管或注册 provider | DSH host 端插件(adapter 装饰器) |
| @mzzsfy/dsh-settings-nav-icons | 设置导航分区图标:把千篇一律的齿轮换成各分区专属图形,并为插件市场卡片头像槽提供插件图标,重载页面即恢复官方图标 | 观察设置导航 DOM 与市场卡片 DOM,按分区显示文本贴图;插件面板可声明自己的图标;取图链 声明→内置→关键词→哈希 | DSH 纯前端插件(DOM 观察) |
| @mzzsfy/dsh-auto-trust-all | 动态信任所有实际到达的 Host:泛域名等无法枚举的入口免改启动命令即可达,监听绑定归部署层,认证层(原生 cookie 与会话闸门)不动 | 包装 webServer 全部路由把 Host 头实时注册进 `connection.trustedHosts`(0.2.0 线 `webRuntime` 镜像);容量 maxHosts 默认 100 按 LRU 淘汰,注册/淘汰 console 直出可作入口审计 | DSH host 端插件(bundle patch + 路由包装) |
| @mzzsfy/dsh-shared-terminal | 共享交互式终端:AI `terminal` 单工具(open/list/read/write/wait/close)与 DSH 官方 Sidebar xterm 共用 Session terminal,用户可输入并查看当前屏幕 | 通过 DSH 官方 terminalController 管理终端;read 走私有 owner lookup 与 xterm active viewport;0.2.1-rc.2 起写入改自持 attach 泵(用户可随时接管) | DSH 双端插件(官方 terminal controller + Session result renderer) |
| @mzzsfy/dsh-stock-assistant | 股票工作台:沪/深 A 股、港股、美股 NYSE/NASDAQ、日经、韩证、伦敦八市场的自选、搜索、行情与 K 线图,支持分组/置顶/别名/价格标记、悬浮盯盘与数据源能力路由;页面状态不随会话切换销毁 | 根作用域 main + 左导航入口;Provider 按市场/能力路由,报价同源归一;专用 stock_assistant 数据域保存自选与配置,K 线/分时缓存只在内存,K 线经 lightweight-charts 渲染;悬浮窗用实时报价补分时点并按分钟校准,Host 侧合并重叠报价与重复分时请求;通知走公共 common-tools(已装 turn-notify 时由其呈现) | DSH 双端插件(storage 域 + web 路由 + 全局工具页) |
| @mzzsfy/dsh-cron-board | 定时任务看板:环境变量集中管理(多值展开/dotenv 导入导出)+ cron 定时任务(一条任务可挂多条表达式),执行体支持本地脚本与 dsh 会话任务(fresh 每次新建 / pinned 固定会话,可指定模型) | host 端 croner 解析 cron 触发,多表达式合并取最早触发点,全局并发闸门与超时收尾;支持内联时区后缀 `T±N`;pinned 会话任务忙时自动跳过;会话任务经 sessionController 投递,投递即终态 | DSH 双端插件(web 路由 + settings 槽位) |
| @mzzsfy/dsh-common-tools | 公共依赖库:按插件空间隔离的 WebSocket 订阅/推送总线与 toast,两端 `setupCommonTools(ctx)` 自动绑定当前插件 | 插件就是通道,subscribe/publish 共享单条页面 WS;host 提供 presence,client 提供 toast;每个消费插件自带装载行,宿主合并成单份 client;连接首帧 hello 协商帧协议 | 普通 npm 依赖非插件(不单独成卡,仅在所属插件详情页出现只读部件行);兼容窗口同 minor,只准 patch |
| @mzzsfy/dsh-context-manager | 对话增强:历史输入浮层(`Alt+↑` 唤起,四范围导航与即时搜索,常用提示词收藏)、插话撤回、对话分叉(重写式 fork,原输入回填供编辑重发)、标题栏复制 sessionId、克隆仓库打开工作区 | Host 聚合工作区历史缓存(`~/.dsh/historyPrompt/`)经 `/api/context/*` 供浮层查询;分叉走宿主 sessions 服务面 fork+open;克隆注入官方浏览目录弹窗 | DSH 双端插件(host 路由 + client 注入) |
| @mzzsfy/dsh-boss-simulator | 公司管理模拟器:以老板身份安排任务,授权后派发给部门自治执行,只接受汇报;任务列表 + 中断恢复 | 面板可直接新建/授权/派发任务(`POST /api/boss-simulator/task`),不依赖 AI 可用性;管理员预设会话作为可选助手澄清方案与调度,实施与独立验收派发到标准会话,报告经 durable 会话事件归并;GUI 任务列表 + 助手对话 + 侧边栏入口 | DSH 双端插件(host 角色行 + client 面板) |
| @mzzsfy/dsh-shell-select | Windows shell 接管:替换默认 pwsh 工具为可配置多客户端 shell 工具(git bash/WSL/cmd/pwsh,自定义路径,默认客户端,模型按名选择);命令 deny 黑名单,接管失败自动回退官方 pwsh 链 | 工具接管 + 配置校验管线(volatile ref 解箱 + 执行面 strict);bash 候选多锚位探测;web 行提供设置页与 POSIX 形态声明 | DSH host 端插件(工具接管 + 设置页) |
| [工具懒加载（@mzzsfy/dsh-tool-gate）](packages/dsh-tool-gate/README.md) | 按需加载工具说明，节省输入 token，给聊天记录和文件内容留出更多空间 | 在「设置 → 工具懒加载」勾选常用工具。支持按需加载或折叠的模型连接先提供常用工具的完整说明，其余可用工具用到时再查 | DSH 双端插件（工具加载策略与设置页） |
| @mzzsfy/dsh-tunnel | 穿透隧道:在 dsh 宿主进程内把端口反向代理出去(`/p/<name>` 子路径或 `<name>.*` 子域名;默认本机, 也可指向内网任意 IP/主机名映射其它设备的端口),ai 经 `tunnel_open`/`tunnel_list`/`tunnel_ports`/`tunnel_close`/`tunnel_logs` 五工具自管 | 进程内反代,不引入 nginx/caddy 等外部反代;HTTP 前缀 strip 转发 + 监听层 Host/路径分发(任意 WS 路径),子域名全路径透传;设置 > 穿透隧道分区管理已开放隧道、发现本机端口、一键开放与访问地址,并查看最近请求日志(内存环形缓冲);有隧道开放时窗口底部 `shell.bottom` 常驻单行状态条,点击打开内嵌管理弹窗,无隧道不占高度,持久化随 `DSH_HOME`;状态条落点可选 `statusBarPosition`(`bottom` 默认 / `float` 收成左下角可拖动悬浮胶囊),让出宿主独占的底栏给其它插件 | DSH 双端插件(web 路由 + client 设置分区与底部状态条) |
| @mzzsfy/dsh-bug-perf | 宿主缺陷兜底与性能补丁:session/follow 重建合并、终端输出看门狗、会话流保活、会话加载停滞兜底、任务状态流上限、会话列表瘦身,每个功能独立开关(诊断上报默认关闭),跨版本结构不匹配只记录原因或静默失效不影响宿主 | host 端提供配置读写路由与官方槽设置卡片,并包装官方 `sessionController.list`(列表投影白名单裁剪与缓存);client 端包装官方 `RemoteStream.restart`(窗口内合并)、`webTerminals.view`(停滞自愈)、`WebSocket`(会话流空闲保活)、会话加载态(停滞提示与自愈刷新)与任务状态流订阅窗口,配置缺失退回内联默认值 | DSH 双端插件(host 配置路由/设置卡片与列表瘦身 + client 补丁) |
| @mzzsfy/dsh-run-dashboard | 运行看板:管住所有正在跑的服务(多实例各自生命周期、日志可切换可并排对比、运行库可选、先编译后运行、扫描项目自动生成配置、代码详情页一键运行当前文件),进程归 host 全局、切会话不中断,ai 可感知可操作 | host 端 `/api/run-dashboard` 路由面,运行实例经 `ctx.subprocess.spawnTerminal` 真 PTY 启停、双份输出(内存 2000 行环形 + 全量落盘),日志经公共 bus 的 WS 单连接多路复用、断线按 REST `since` 补齐;client 端 `shell.overlay` 单条目承载悬浮球/快速浮层/侧滑窗(最多 3 扇并排);另注册 4 个 Agent 工具与 `agent/created` 系统提示段;缺 `spawnTerminal` 能力或 `shell.overlay` 槽时干净禁用 | DSH 双端插件(web 路由 + shell.overlay 悬浮层 + Agent 工具面) |

## 商店展示

插件在 DSH 商店(dshmarket 与官方 Discover)的图片分两层:

- **48px 图标**(列表卡片):`assets/icons/*.svg` 与 `assets/icons/png/`(180px)是商店/文档用图标资产(SVG 由 `scripts/generate-icons.mjs` 生成,PNG 为同源 180px 光栅版;来源两类——nav-icons 内置 glyph,或插件无导航入口时脚本内声明的商店专属图形;不保证与各插件运行时导航图标逐像素一致)。上游收录条目以 `icon` 字段指向 PNG 直链,展示于 dshmarket 商店卡片;截至 2026-11-09 官方 catalog 索引生成器仍不透传 `icon`,官方 Discover 列表显示默认占位。
- **详情页效果截图**:仓库 `assets/screenshots/<包名>/` 收录各插件真实界面截图,展示于 awesome-dsh-plugin.com 与 dshmarket 商店(卡片与详情同源数据);官方 Discover 详情不承载截图字段。上游取图方式是读取作者仓库中**条目目录**旁的 `screenshots.json`(monorepo 即 `packages/<包名>/screenshots.json`;最多 8 条,GitHub https 直链或包目录内的相对路径),探活后随站点构建收录——新增或替换截图只需提交本目录图片与对应 `screenshots.json`,不需要单独的截图 PR。上游收录条目草稿在任务工作区,随条目 PR 一并提交。

## 安装与更新:缩短 pnpm 宽限期

pnpm 的 `minimumReleaseAge` 是新包发布后的安装宽限期(防供应链投毒)——刚发版的插件会因此装不上或装到旧版。建议永久改为 6 小时:

```sh
pnpm config set --global minimumReleaseAge 360
```

单位为分钟(6h = 6*60 = 360),写入全局 pnpm 配置,对所有项目生效。刚发版想立刻安装,可单次绕过:`pnpm install --config.minimum-release-age=0`。本仓库 `node scripts/dev-link.mjs all` 会把各已发布包线上最新版精确并集写入 profile 的 `minimumReleaseAgeExclude`(自家包装时不被拦;兜底参数 `--allow-fresh` 见 DEVELOPMENT/profile-link.md),故此建议只影响 profile 之外的场景。

## 开发与测试

要求 Node >= 22(各包 engines 字段;其中 dsh-stock-assistant 因 undici@8 为 >=22.19,dsh-settings-nav-icons 为 >=20)。各包 manifest 以 `dsh.compatibility.dshReleases` 逐版本声明 DSH 完整版本兼容性(实测过的版本记 `compatible`,未经实测验证的版本声明 `unknown`,以各包 manifest 为准)。

- 包内测试:20 个包全部含 test/ 目录,统一 `npm test` 入口(多数包为 `node --test "test/*.test.mjs"`;cron-board/tunnel/turn-notify/usage-panel 四包经 `--experimental-test-module-mocks --import ./test/_mocks.common-tools.mjs` 预载公共依赖桩;shared-terminal 为自定义入口 `node test/run.mjs`,以各包 scripts.test 为准)
- CI 测试(`.github/workflows/test.yml`):push 按改动范围收敛(全部改动落在 `packages/<X>/` 只测 X + 冒烟与仓库根测试;触及非包路径回退全量),每 3 天定时与手动触发为全量;amd64/arm64 双架构并行,各跑 10 轮(smoke-load + 全部含 test/ 目录的包自动发现 + 仓库根 tests/ + 公共模拟器 scripts/echo-upstream 测试单元;测试文件按平台过滤,`*.linux.test.mjs`/`*.win.test.mjs` 专属,CI 只跑 linux 侧;宿主 peer 以钉版包装入仓库根 node_modules 作解析桥,包间依赖以 @mzzsfy 符号链接解析、不经 registry,均不入库)
- CI 兼容性测试(`.github/workflows/compat.yml`):每 3 天定时 + 手动触发,真实 dsh 宿主双槽窗口逐版本全家桶 boot(主测完全适配判定 + 基线不崩溃判定,均阻塞);不被 push 触发,方法见 docs/兼容性测试/测试与隔离方法.md(本地维护,不入库)

### 宿主兼容性

兼容性目标策略(2026-09-27 起):双槽窗口——主测 = 各渠道 dist-tag 指向版本中最新的 rc(渠道全无 rc 时取各渠道指向版本中语义化版本最大者;与基线同版本则窗口缩为单主测),完全适配(阻塞);基线 = dist-tag `latest` 指向版本,不崩溃底线(阻塞);三版本完全兼容不再执行(难度与收益不成比例)。窗口唯一规则实现为 `node scripts/compat/window.mjs`(实算随 dist-tag 滑动,本节版本号仅为写作日快照,与脚本输出不一致时以脚本为准):2026-11-14 实算 0.2.2-rc.3(主测)/0.2.2-rc.1(基线)。各包 manifest `dsh.compatibility.dshReleases` 为逐版本登记(compatible=实测通过,unknown=未测;存档非承诺,兼容面以窗口实测为准),`dsh.hostMin` 由 compat 装载层按包过滤低于该代际的宿主(声明包:auto-trust-all/boss-simulator/bug-perf/keep-working/llm-pi-gateway/run-dashboard/session-manager/shared-terminal/shell-select/tool-gate)。逐包测试进度与兼容性检查总纲见 [docs/兼容性测试/](docs/兼容性测试/)(本地维护,不入库,干净 clone 不可见):检查维度(D01-D15)、20 包适用矩阵与项目级验收门槛见 [兼容性检查总纲](docs/兼容性测试/兼容性检查总纲.md),逐包断言与证据要求见各包 `兼容性测试.md`。

以下为 2026-09-27 Round 30 实测记录(历史留档,当时窗口仍为三版本:0.1.2-rc.1 基线 / 0.1.5-rc.3 主测 / 0.1.7-rc.2 完全兼容目标;其中 dsh-shell-select 预设架构当时要求 ≥0.1.7-rc.1,对当时基线不可安装——该例外随窗口滑动已不再成立,hostMin 过滤现由装载层通用承载):

- **0.1.7-rc.2(完全兼容)**:宿主 SettingsForms 形态(settings 无 register/get)下,六包(context-manager/cron-board/session-manager/turn-notify/usage-dash/usage-panel)settings 读/写循环端到端可用——双形态适配:legacy 方法面(settings.register+update)与 0.1.7 静态 Config(volatile schema)+ configEditor.edit 写入并存,运行期以 `register && update` 双在检测分派。真机验收:六包 HTTP 写读闭环 + profile cordis.patch.yml 逐字段落盘 + Playwright UI 分区渲染(含 usage-dash 定价表格回读、turn-notify 深合并芯片态)。
- **0.1.5-rc.3 / 0.1.2-rc.1(不崩溃底线,实测通过)**:同套代码 legacy 分支回归,六包写读经宿主 settings.yaml 命名空间段,行为与适配前一致(双形态检测在旧宿主恒走原路径,零行为漂移)。
- 例外:dsh-shell-select 预设架构要求 ≥0.1.7-rc.1(`@deepseek-ai/dsh-agent-preset` 依赖),0.1.2-rc.1/0.1.5-rc.3 上不可安装(peerDependencies 已声明门槛;bundle patch 的 preset 行在旧宿主 import 失败会阻断 boot,隔离夹具以 `--only` 白名单排除该包);0.1.7-rc.2 全家桶全装。

## 开发态链接(dev-link)

```sh
node scripts/dev-link.mjs all          # 归一 profile 依赖行(^线上最新)+ 对账 dsh.profile.bundles + 挂工作副本 junction
node scripts/dev-link.mjs <包名>       # 单包模式
node scripts/dev-link.mjs all --unlink # 恢复纯 registry 版本
node scripts/dev-link.mjs all --allow-fresh # pnpm install 仍被 minimumReleaseAge 拦截时的兜底(仅限自家刚发的包)
```

- 开发态合法形态:已发布包依赖行 = `^线上最新`,未发布包(线上 404)依赖行 = `file:<仓库>/packages/<包>`(dev-link 自动写入,出版本后重跑自动归一);工作副本挂载一律 = junction;公共依赖包无表层依赖行(残留行由 dev-link 删除),由消费插件 dependencies 声明随装 + dsh fallback 补链兜底
- `dsh.profile.bundles` 由 dev-link 对账(镜像官方 `dsh plugin` reconcilePlugins 语义):清单内插件包且依赖行已声明即入层,公共依赖包或无依赖行即出层;装载层变化不走热重载,重启 dsh 后生效
- link 时在 home 补丁层(~/.dsh/cordis.patch.yml)维护 hmr 覆盖行:仓库 packages 保存即热重载(host 半区约 5 秒防抖窗口,client 半区刷新页面),卸链时移除
- 各包 dependencies 的外部依赖(非 @mzzsfy,如 ws / croner / lightweight-charts)由 dev-link 补进**仓库根解析桥**:工作副本经 junction realpath 解析时 Node 沿仓库树向上查找,根 `node_modules` 是唯一稳定锚点;包内 `node_modules` 处于 profile pnpm 与宿主插件安装的重建/剪除路径上,不作依赖来源。根桥只补不覆盖(缺失项装进临时目录后并入,不重排既有布局),根 `package.json` 同步声明并集供 CI 与新 clone 一次装齐

dsh-usage-panel 的无 IO 纯逻辑层(`src/parsers.mjs`)由其 npm test 覆盖。包元数据:dsh-usage-panel peerDependencies 为 `@deepseek-ai/dsh-settings`(>=0.1.2-alpha.2)、`@deepseek-ai/schemastery`(>=3.18.0)与 `react`(^18.2.0);@mzzsfy/dsh-maintain 为 `@deepseek-ai/schemastery`(>=3.18.4,`volatile` 引入线)与 `react`(^18.2.0),settings/configEditor 经服务注入使用不占 peer。peer 不落盘(profile pnpm `autoInstallPeers: false`),开发态由目录逐级兜底解析到 dsh 本体全局安装目录,CI 无 dsh 本体时以钉版包装入仓库根 node_modules 作解析桥。

## 发布

唯一入口是 `node scripts/publish.mjs <包名...|all> [--bump patch|minor|major]`。用空格分隔一个或多个 `packages/` 下的目录名，重复名称只处理一次。脚本仅在选中范围内按依赖优先排序。要选全仓，单独传 `all`。

```sh
node scripts/publish.mjs dsh-usage-panel  # 单包
node scripts/publish.mjs all              # 全仓

# 库和消费方都需要升 patch 时，先预览，再按相同参数正式发布
node scripts/publish.mjs dsh-usage-panel dsh-common-tools --bump patch --dry-run
node scripts/publish.mjs dsh-usage-panel dsh-common-tools --bump patch
```

显式 `--bump` 对范围内每个本地版本等于线上版本的包强制升同一位，即使上次 tag 后没有改动。各包升位不同时，先分别提交目标版本，再按原范围运行且不带 `--bump`。首发或本地版本高于线上时使用已提交的版本，低于线上则拒绝。

1. **先准备整批。** 脚本检查发布范围已提交并查询线上版本。显式指定的每个待发包都须有有效的 `npm test` 并通过。`all` 先运行全仓聚合，再对有测试脚本的待发包逐个测试。随后按需提交各包版本，打包并保留 `.tgz` 与 `release.json`。任一准备步骤失败，本次零上传，但可能已有本地版本提交。修复失败项后，逐包核对哪些仍需升位。
2. **再连续上传。** 在交互终端按 npm 提示完成网页认证。同一 IP、同一凭据下，npm 网页可选择在五分钟内记住操作。能否复用以及期间可发多少包由 npm 决定。脚本依次上传准备好的原 `.tgz`，每包成功即将本地 tag 打在该包打包时记录的 commit 上，整批上传结束后才回读 registry。
3. **上传中断时续发。** 上传或写 tag 失败即停止，已上传的包保留。若已知上传成功或线上已有同版本，但缺本地 tag，等该版本在线可读后，用 `release.json` 核对 registry tarball 的 SHA-512，确认打包时记录的 commit 后恢复 tag。若已有该版本的本地 tag，registry 仍显示旧版本或 404，等该版本在线可见。然后按原范围**不带 `--bump`** 重跑，已成功且 tag 后无改动的包会跳过。

测试豁免、版本判定与 tag 推送见[发布规约](DEVELOPMENT/structure-and-release.md)。

## License

MIT,见 [LICENSE](LICENSE)。
