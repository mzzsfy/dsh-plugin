# 运行看板

管住所有正在跑的服务:多实例各自生命周期、日志可切换可并排对比、运行库可选、先编译后运行、扫描项目自动生成配置、代码详情页一键运行当前文件。**进程归 Host,UI 只是观察者**——运行实例挂在宿主进程内,切换会话不中断,任何视图被卸载都不影响进程。

入口:client 侧 `shell.overlay` 单个条目(悬浮球 → 快速浮层 → 侧滑窗,root 作用域,不随会话重建);host 侧 `/api/run-dashboard` 路由面。数据落插件数据目录(缺省 `<DSH_HOME>/dsh-run-dashboard`,可用 `DSH_RUN_DASHBOARD_DATA_DIR` 覆盖)。不做交互式输入(stdin/REPL)、断点调试、文件树/编辑器、任务 DAG 编排,也不单独占 `main` 主面板(侧滑窗可拖宽至全屏,重复)。

> **当前进度到 M10**:M1 骨架、M2 执行面(配置、实例生命周期、日志落盘与字节游标)、M3 多服务并行与 WS 传输(全局并发上限 + 单配置实例上限 + FIFO 排队、运行库池、bus 帧广播、断线靠 REST 补齐)、M4 悬浮球三态 UI、M5 侧滑窗多开并排、M6 编译链与项目扫描、M7 运行库探测与管理、M8 代码详情页一键运行当前文件、M9 Agent 工具面(4 个工具 + 系统提示注入)、M10 配置管理面板(扫描勾选、增删改复制、分组折叠与搜索、启动前任务)与工作区解析修正。

## 预览

![悬浮层与侧滑窗](https://raw.githubusercontent.com/mzzsfy/dsh-plugin/main/assets/screenshots/dsh-run-dashboard/board.png)

截图尚未纳入仓库,在此之前该直链为空。

## 宿主要求

| 项 | 要求 | 缺失时行为 |
|---|---|---|
| `webServer` 服务与 `register` | 必需(host 半区注册路由的前提) | 不注册任何东西,打日志返回(干净禁用) |
| `ctx.get('subprocess')` 与 `spawnTerminal` | 执行通道(真 PTY 分配,M2 起的硬前提) | 健康路由如实回报 `capabilities.spawnTerminal=false`,业务面不注册 |
| client `slots` 服务与 `shell.overlay` 槽 | 悬浮层落点 | 打日志不注册,不抛错(干净禁用) |
| 宿主 React 模块 | client 半区渲染 | factory 返回空模块,整面板禁用 |
| `@mzzsfy/dsh-common-tools` | 公共 client 依赖(`dsh.client.external`) | 装载层报告具体依赖错误 |

不用 `ctx.shell` 启动进程,不静态 import 版本脆弱的模块级导出,不判宿主版本号硬编码——能力探测走服务形状。

## 降级形态

- **host**:`apply` 内探测 `webServer.register` 缺失即 `warn + return`,不注册任何路由、不留半套。
- **执行通道缺失**:只打一条告警,路由面仍保留只读健康探测(`enabled: false`),业务面在 M2 之后同样按此口径不注册。
- **client**:槽服务形状不符或宿主无 `shell.overlay` 槽时 `warn + return`,已注册的条目经 `ctx.effect` 的 disposer 回收;样式注入按 id 幂等复用并始终补 `data-plugin`。
- 上述三种降级都不抛错、不阻塞宿主启动;宿主升级即自愈。

## 配置位置

| 位置 | 内容 |
|---|---|
| `<dataDir>/` | 插件数据目录。缺省 `join(DSH_HOME ?? ~/.dsh, 'dsh-run-dashboard')`,env `DSH_RUN_DASHBOARD_DATA_DIR` 优先 |
| `<dataDir>/settings.json` | 插件设置(全局并发上限 `maxConcurrent`、单配置实例上限 `instanceLimit`) |
| `<dataDir>/runs/<runId>.log` | 每次运行的全量输出落盘(内存侧另有 2000 行环形缓冲供 UI) |
| `<workspace>/.dsh/run/configs.json` | 工作区运行配置(JSONC,跟随仓库) |
| `~/.dsh/run/runtimes.json` | 运行库池(跨项目);env `DSH_RUN_DASHBOARD_RUNTIME_FILE` 可覆盖 |

隔离宿主自测时 `scripts/compat/run.mjs` 与 `boot-keep.mjs` 已注入 `DSH_RUN_DASHBOARD_DATA_DIR`,避免写进生产 home。

### 设置与生效时机

`<dataDir>/settings.json` 是并发上限的唯一真源,优先级:**已存设置 > 插件 options > 内置默认**。

| 项 | 默认 | 范围 | 作用 |
|---|---|---|---|
| `maxConcurrent` | 8 | 1-32 | 宿主同时背住的真 PTY 条数,超出即排队 |
| `instanceLimit` | 1 | 1-16 | 单配置默认实例上限,配置自身可覆盖 |

- **读回宽容**:文件缺失按默认值;字段越界或类型不对只让该字段回默认,不让整份设置不可用;文件不是合法 JSON 时按默认值处理,原文另存 `<settingsFile>.corrupt` 备查,首次写入随即覆盖。
- **写入严格**:越界、非整数、未知键一律 400 并指到字段,不做静默夹取——夹取会让"我明明改了却没效果"无从排查。
- **生效时机**:闸门在注册表创建那一刻固定上限,换值需要重建注册表,而重建会带走真 PTY 与日志游标。所以写入只落盘,新值在**下次装配执行面**(宿主重启或本插件重新激活)时生效;`GET/POST /settings` 的 `active` 回报运行期生效值,`applied` 表明落盘值是否已生效。

## 使用

单手势循环,三种形态互斥:

```
① 球 ──单击──► ② 快速浮层 ──点服务行──► ③ 侧滑窗
 ▲                │                        │
 └────单击─────────┴────────单击球──────────┘
```

- **① 球**:44px 圆形,底色随状态走槽位(绿=有在跑、黄=只有编译/排队、红=有失败、灰=全停),数字是在跑实例数(红态报失败数);`aria-label` / `title` 同时给出失败数与在跑数。可拖动(位移超过阈值才算拖,不是单击),松手后夹回视口并贴边吸附(离边不足 100px 贴死 8px),落点按视口归一化存进 `localStorage`,刷新后原样恢复,窗口缩放时按象限贴回原边。
- **② 快速浮层**:锚在球旁边(视口不够放就翻到另一侧),每实例一行(名称 + 状态点 + 时长 + ▶/■),底部 `+ 新建` / `⟳ 扫描` / `☰ 配置`。
- **③ 侧滑窗**:从右侧滑入,默认 540px,拖左边缘调宽,上限 90% 视口、下限 360px;无遮罩、背景可交互;窗内是服务名 + 状态点 + 时长 + 日志体(ANSI 已剥离、2000 行环形)+ 工具条(停止 / 重启 / 清空 / 搜索 / 自动滚动开关)。
- 形态与窗宽存 `sessionStorage`,刷新后回到原形态;日志游标在内存里按页补齐,断线重连靠 REST `since` 补,不靠重订阅。

样式整体注入到一条 `style[data-plugin="@mzzsfy/dsh-run-dashboard"]` 里,只用 `--dsw-alias-*` 令牌;槽位缺失或宿主 React 缺失时打日志不注册,不抛错。

### 配置面板(增删改复制)

`☰ 配置` 打开面板,三种视图共用同一个壳:配置树(`tree`)/ 扫描勾选(`scan`)/ 表单(`form`)。

- **配置树**:按 `group`(未声明时按 `type`,都没有进「未分组」)折叠分组,组头显示「组名 · 条数」+ `aria-expanded`;组内每行是「名称 + 命令摘要」,行尾三个操作——编辑 `✎` / 复制 `⧉` / 删除 `✕`。顶部搜索框按名称、id、命令摘要过滤,空组自动收起。
- **扫描勾选**:调 `POST /scan`,按类型分组,每条显示「名称 / 命令 / 目录」,**默认全不勾**,已落盘的项标「已存在」且开关禁用;`truncated=true` 时摘要里直接写「结果被截断, 建议缩小扫描范围」。勾完点「保存选中的 N 条」走 `POST /configs`(同名不覆盖),成功后回落到配置树。
- **表单**:名称、`id`、`type`、`group`、命令(结构化 `command`+`args[]` 与整行 `shellCommand` 二选一)、`cwd`(支持 `${workspace}` / `${userHome}`,留空视为 `${workspace}`)、环境变量键值对、运行库、`readyPattern`、`instanceLimit`、`isService`、`build`、`beforeRun`。校验在本地先做一遍(与服务端同口径),错误就地显示在底部。
- **删除**是两步:树里点 `✕` 出现确认条,再点「确认删除」才落盘;取消后磁盘逐字节不变。
- **复制**直接落一条副本(`<id>-copy`、`<id>-copy2`…,名字追加 `(副本)`),toast 报出新的 id。

### 启动前任务(beforeRun)

与 IDEA 的 Before launch tasks 同构:在编译之前**串行**执行,是独立于 `build` 的数组。

```json
"beforeRun": [{ "command": "node", "args": ["scripts/gen.js"], "name": "生成", "timeoutMs": 120000, "continueOnError": false }]
```

- 字段白名单:`command` / `args` / `shellCommand` / `cwd` / `timeoutMs`(默认 120000)/ `continueOnError` / `name`;与 `build` 的区别是**允许失败后继续**(`continueOnError: true`)。
- 全部通过才进编译与启动;某条失败且未声明 `continueOnError` → 实例落 `build_failed`,`error.segment='beforeRun'`,`error.name` 是任务名,服务进程从未 spawn。
- 声明了 `continueOnError` 的失败不阻断,但失败事实保留在 `build.before[]` 里(UI 据此标黄)。
- 日志前缀 `[before]`,与 `[build]`、运行段同流。
- `cwd` 指向不存在的目录时在入口就拒(`config/before-run-cwd`),不进注册表。

### 先编译后运行

配置里声明 `build` 时,启动先走编译段:

```
queued ─► building ─► starting ─► running ─► stopping ─► stopped
             │            │            │                    │
             └► build_failed          └────► failed ◄──────┘
```

- 编译命令与运行命令**走同一套命令行构造**(结构化 `command`+`args[]` 优先;含引号的整行落临时 `.bat` 载体,绕开 `cmd /s` 剥引号)
- `build.timeoutMs` 默认 600000,超时按停止阶梯中止编译进程
- 编译失败 → 实例落 `build_failed`,**不会 spawn 运行进程**
- 编译期间点停止 → 落 `stopped`(不是 `build_failed`),服务不会启动
- 编译输出混在同一个日志流里,每行带 `[build]` 前缀区分
- `build.outputs` 是声明式字段,不自动推导产物路径

### 项目扫描

`POST /api/run-dashboard/scan` 有界遍历工作区,**只读不落盘**,返回建议列表由用户勾选,再由 `POST /configs` 落盘(同名不覆盖)。

| 类型 | 探测 |
|---|---|
| node | `package.json` 的 scripts,每条一个配置 |
| java | `pom.xml`/`build.gradle` + `**/*Application.java` |
| python | `pyproject.toml` + `**/__main__.py` |
| go | `go.mod` + `**/main.go` |
| cargo | `Cargo.toml` |
| dotnet | `*.csproj` |

边界:`maxDepth=8`、`maxProjects=2000`(候选工程上限)、`maxDirs=20000`(遍历兜底);跳过 `node_modules`/`.git`/`target`/`dist`/`.venv` 以及 `.next`/`.gradle`/`__pycache__`/`.idea` 等构建与缓存目录;超出候选工程数如实报 `truncated`。

> **配额按候选工程计,不按文件条目。** 早期实现用「文件与目录总条目 2000」做闸门,在一台真实工作目录上实测:字母序靠前的某个仓库带大量 `.wav` 构建产物,把预算耗尽在其后的 35 个仓库之前,结果 145 条全为 node、14 个 Go 与 13 个 Java 工程一个都没扫到。改为按候选工程计数、并且只收集 manifest 与入口文件名之后,同一目录产出 443 条(node 250 / java 158 / go 24 / cargo 4 / dotnet 7),`truncated: false`。
>
> 深度取 8 而非更小的值:典型 Java 工程入口 `src/main/java/com/demo/Application.java` 就是 6 段,深度 4 会让 Java 探测永远命中不了。

### 代码详情页「运行当前文件」

代码详情页头部、官方「在应用中打开」旁边有一个 `▶运行` 按钮(`sidebar.right.tab.document.actions` 槽)。

点一下即按文件类型起服务并自动打开侧滑窗:

| 扩展名 | 生成命令 |
|---|---|
| `.js` `.mjs` `.ts` | `node <file>` |
| `.java` | `java -cp <推测类路径> <mainClass>`(`mainClass` 从源码根推导) |
| `.py` | `python <file>` |
| `.go` | `go run <file>` |

不支持的类型按钮仍在场但禁用,`title` 说明可运行的类型。

### Agent 工具面

只有一个工具 `run_dashboard` 注册进模型可见集合,按 `action` 分发。顶层参数固定五个:

| 参数 | 语义 |
|---|---|
| `action` | 必填,`help` / `list` / `start` / `stop` / `log` / `scan` / `runtimes` |
| `id` | 目标:`start` 用 configId,`stop`/`log` 用 runId |
| `limit` | 单页字节上限(`log`) |
| `query` | URL 查询串放条件,目前只有 `since`(字节游标);字段白名单,拼错或重复都报 `INVALID_ARGUMENT` |
| `options` | 动作开关,按动作各自白名单:`list` 收 `refresh`/`liveOnly`,`scan` 收 `workspace`/`maxProjects`,`runtimes` 收 `refresh` |

`parameters` 由动作表的 `params` 取并集派生(与 `dsh-stock-assistant` 的 `buildTool` 同思路),工具说明、参数表与 `action=help` 的答案出自同一份动作表,不会各说各话。

动作失败一律返回结构化 `{ action, ok:false, error:{ code, message } }`,错误码原样传播(`config/not-found`、`registry/not-found`、`registry/limit` 等),不抛裸异常。

工具**复用 REST 面的同一套实现**(同一个 router 与 `readPage`),游标只有一个来源。

工具开了 `deferLoading`:说明与参数列不常驻上下文,模型按需调 `action=help`。因此 `agent/created` 注入的系统提示段(`order: 130`)是模型唯一能"意识到面板存在"的入口,里面列全了动作清单。提示段以**静态串**登记,并在 `agent/inbox/inserted` 时按那一刻的实例事实重装——宿主的装配引擎只吃静态文本,提供器会在 `text.indexOf` 处抛错把整个回合弄废。

宿主缺 `ctx.tools` 时只打一条降级日志,不注册工具,不抛错。

`scan` 与 `runtimes` 都只读:前者不落盘(落地配置由用户在面板里勾选),后者只列运行库池快照。

## REST

所有路由挂 `/api/run-dashboard` 前缀,处理器首行过宿主闸门(`withRouteGate`);写方法另叠 Origin↔Host 同源与 JSON content-type 校验。

| 方法 | 路径 | 请求体 | 响应 |
|---|---|---|---|
| GET/HEAD | `/api/run-dashboard/health` | 无 | `{ ok, plugin, phase, platform, dataDir, runtimeFile, runtimeFileEnv, bus, concurrency: { running, queued, limit }, runs, capabilities, enabled }` |
| GET | `/api/run-dashboard/runs` | 无 | `{ ok, runs, dataDir, workspace, concurrency }`;`?group=config` 追加 `configurations`(按 `configId` 分组的联合视图与计数) |
| POST | `/api/run-dashboard/runs` | `{ configId }` | `201 { ok, run, queued, position }`;排队时 `run.state='queued'` 且 `position>=1` |
| GET | `/api/run-dashboard/runs/:id` | 无 | `{ ok, run }` |
| POST | `/api/run-dashboard/runs/:id/stop` | `{}` | `{ ok, run, alreadyStopped, dequeued }` |
| GET | `/api/run-dashboard/runs/:id/log?since=<byte>` | 无 | `{ ok, id, state, logFile, from, to, text, lossy, hasMore }` |
| GET | `/api/run-dashboard/configs` | 无 | `{ ok, version, configurations, path, exists }` |
| POST | `/api/run-dashboard/configs` | `{ suggestions }` \| `{ configuration }` \| `{ document }` | 三种入口:批量落盘扫描建议(同名 `skipped{reason:exists}`,不覆盖)、单条新建(`201`,撞 id 回 `409 config/duplicate`)、整份替换 |
| PATCH/PUT | `/api/run-dashboard/configs/:id` | `{ configuration }` | 单条更新,允许换 id(回 `previousId`);目标 id 已存在回 `409`;不存在回 `404` |
| DELETE | `/api/run-dashboard/configs/:id` | `{}` | 单条删除;不存在回 `404` |
| POST | `/api/run-dashboard/configs/:id` | `{}` | 复制一条,新 id 顺延 `<id>-copy`/`-copy2`,名字追加 `(副本)` |
| POST | `/api/run-dashboard/scan` | `{ workspace? }` | `{ ok, suggestions, truncated, scanned }`;只读,不落盘 |
| POST | `/api/run-dashboard/runs/file` | `{ absolutePath }` | `201 { ok, run }`;代码详情页按钮用。不支持的类型返回 `file/unsupported` 400 |
| GET/POST | `/api/run-dashboard/runtimes` | POST `{ id, kind, path }` | 运行库池快照 / 登记结果 |
| DELETE | `/api/run-dashboard/runtimes/:kind/:id` | 无 | 注销池里的一条;不存在回 `runtime/not-found` 404 |
| GET/POST | `/api/run-dashboard/runtimes/detect` | POST 可选 | 探测本机 node/java/python/dotnet;`?dryRun=1` 只报不落盘 |
| GET | `/api/run-dashboard/settings` | 无 | `{ ok, settings, defaults, active, applied, limits, file, exists, corrupt }` |
| POST | `/api/run-dashboard/settings` | `{ maxConcurrent?, instanceLimit? }` | 部分更新;越界/非整数/未知键 400,错误带 `field` |
| 其他 | `/api/run-dashboard/*` | — | `404 { ok:false, error: { code, message } }`(旧的 `/stream` SSE 已移除,同样 404) |

### 日志游标协议

`/runs/:id/log` 与 bus 日志帧共用同一套坐标:游标是**缓冲的绝对字节位置**(按原始输出字节累加,含 ANSI 控制序列,与落盘文件严格对齐)。

- 一页只发**完整行**,`from` 是这一页第一行的行首,`to` 是最后一行的行尾。因此 `text` 的 UTF-8 字节数恒等于 `to - from`,客户端按字节裁剪重叠区不会错位。
- `since` 落在某行中间时,这一行按"已收过"处理,页面从下一整行开始(宁可让客户端重收一小段,也不发半行)。此时返回的 `from` 会大于请求的 `since`,客户端应以 `from` 判重叠。
- `to` 就是下一次请求的 `since`;`hasMore` 为真表示还有内容没取完(单页上限 256 KiB)。
- `lossy` 为真表示环形缓冲已经丢掉过更早的行,`since` 之前的字节不可再得。
- 文本保留 CRLF 与 ANSI 原样;剥离控制序列、折成单行属于渲染,由 client 在打印前完成。

### bus 帧

总线路径 `/api/bus/ws`(由 `@mzzsfy/dsh-common-tools` 提供),订阅协议 `{ type:'subscribe', revision, plugins:['@mzzsfy/dsh-run-dashboard'] }`,宿主回 `ready` 后转发 `{ type:'message', plugin, payload }`。

- 日志帧 `{ kind:'log', runId, from, to, text, lossy? }`,坐标同上。
- 状态帧 `{ kind:'state', runId, state, exitCode? }`。
- 每个 run 最多每 100ms 一帧,窗口内的字节合并成一个区间;单帧超过 64 KiB 时按 UTF-8 字符边界切开,相邻帧首尾相接;没有新字节时不出帧(空闲零流量)。
- 总线不保证送达:断线期间的帧直接丢,客户端重连后必须以本地最大游标走一次 REST `since` 补齐,再接增量。

`phase` 恒为 `execution`;`enabled` 取 `capabilities.spawnTerminal`——为 `false` 时表示执行通道缺失、业务面未注册。

## client 依赖

悬浮层运行时不直接依赖公共模块渲染,但 manifest 保留 `dsh.client.external: ["@mzzsfy/dsh-common-tools/client"]`,装载行 `run-dashboard-dsh-common-tools` 随本包 `cordis.patch.yml` 自带(依赖 `^0.5.0`),宿主按包名合并成一份 client 模块;M2 起经它做变更通知。公共模块缺失时装载层报告具体依赖错误;宿主 React 缺失时控制台报告原因并禁用悬浮层。

## 验证

- `npm test`:`node --test "test/*.test.mjs"`,**481 用例全绿**,24 个测试文件。覆盖:
  - **基础**:`route-gate.mjs` 四态语义与源副本同源性、host 能力探测四态、`webServer` 缺失时干净禁用、健康路由过闸门、未注册路径 404、数据目录 env 覆盖
  - **设置**:默认值与 `queue.mjs` 常量同源、区间两端闭区间与越界一档即拒、未知键/非对象/空补丁分码、读回逐字段容错、损坏 JSON 回默认并另存 `.corrupt`、磁盘目录不可读收敛为 `settings/read`、原子落盘不留 `.tmp`
  - **执行面**:命令行构造(13 条 Windows 形态 + 结构化/整串双路径)、变量展开、配置校验、日志环形缓冲与字节游标、PTY 启停与停止阶梯、状态机、并发闸门(全局 8 / 单配置 1、FIFO、排队不占全局槽)
  - **传输面**:广播器(100ms 节流、64 KiB 拆帧、空窗口不出帧)、断线续传(补齐不重复、帧坐标与 REST 严丝合缝)
  - **编译与扫描**:`build` 五态(成功/失败/超时/停止介入/无 plan)、扫描边界(深度、条目、跳过目录)、`anchorSuggestion` 幂等
  - **UI**:落点夹取与贴边、球心锚定、拖动位移判定、归一化存取往返、跨视口贴边象限、侧滑窗宽度夹取、并排布局重算、日志渲染、**真实渲染**(三态任一形态不抛 ReferenceError——源码正则测试无法捕获这类错误)
  - **文件按钮**:四种语言 spec、java mainClass 推导、类路径优先级、不落盘、客户端与宿主语言表同源 parity
  - **工具面**:四个工具的 schema 与错误收敛、缺 `ctx.tools` 不抛错
- 仓库级:`node scripts/smoke-load.mjs` 全仓 OK 含本包;`node --test tests/route-gate-consistency.test.mjs`(副本逐字节同源 + 每条注册点接闸门)5/5;仓库根 `node --test "tests/*.test.mjs"` 228 通过 / 0 失败(10 跳过)。
- 隔离宿主实测记录见 `兼容性测试.md` 的「实测记录」。

## dsh 版本兼容

按仓库动态窗口验证(`scripts/compat/window.mjs`),主测 = 渠道 dist-tag 最新 rc,基线 = npm latest。`dsh.compatibility.dshReleases` 当前留空(`{}`),只登记实测过的版本;逐轮实测结论见 `兼容性测试.md`,维度矩阵与逐格判定见该文件「兼容性维度适用表」。
