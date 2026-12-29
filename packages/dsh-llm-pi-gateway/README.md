# @mzzsfy/dsh-llm-pi-gateway

为 DSH LLM 请求补齐会话亲和键。gateway 不禁用或接管官方 `llm-pi-ai`，也不注册 adapter、directory 或 discovery；官方插件继续负责 provider、设置和模型发现。

## 预览

![插件图标](https://raw.githubusercontent.com/mzzsfy/dsh-plugin/main/assets/icons/png/dsh-llm-pi-gateway.png)

## 安装

```sh
dsh plugin --profile web add @mzzsfy/dsh-llm-pi-gateway
```

启用官方 `llm-pi-ai` 后，无需迁移 provider 配置。`llm-pi-gateway` 的 `sessionMarker.enabled` 默认开启，控制本插件的自动注入；`sessionMarker.prefix` 仅作用于 Anthropic 派生标记。禁用或卸载 gateway 后，官方 provider 继续服务。

## 三协议行为

| 协议 | gateway 行为 | 上游提取位置 |
| --- | --- | --- |
| Chat Completions (`openai-completions`) | 补 `session_id`、`x-client-request-id` 请求头，值为原始 DSH `sessionId` | request_header `session_id` 或 `x-client-request-id` |
| Responses (`openai-responses`) | 原 options 透传，保留 pi-ai 原生行为 | 实测 pi-ai `1.5.2` 发送 `session-id`、`x-client-request-id` 头及请求体顶层 `prompt_cache_key` |
| Anthropic Messages (`anthropic-messages`) | 注入派生 `metadata.user_id`，格式为 `<prefix>:<40 位小写十六进制>`，默认前缀 `dsh` | —(本包按 sessionId 本地派生后注入,不从上游提取；上游亲和以 Anthropic 服务端 metadata 策略为准) |

Chat 补齐规则：仅在开关开启、owner 活跃、`sessionId` 为非空字符串且 `cacheRetention !== 'none'` 时生效。`options.headers` 和模型描述的 `model.headers` 中，大小写无关的显式同名键均优先，包括用于抑制头的 `null`；只补缺失键，不改写输入。请求中会发送原始 sessionId（与 Responses 原生会话键同语义：裸会话 id，不是派生标记）；Chat 侧头名为 `session_id`，与 Responses 侧的 `session-id` 不同名。同会话多轮保持相同值，不同会话使用不同值。

Responses 的原生键已在 DSH `0.2.2-rc.3` / pi-ai `1.5.2` 的通用自定义 endpoint 上验证（`session-id` + `x-client-request-id` 与顶层 `prompt_cache_key`）。0.8.1 留档在 pi-ai `1.3.0` 上按 `session_id` 断言通过，两代头名不同：探针按 `session_id ?? headers['session-id']` 兼容取键，文档以当前实测头名为准。原生行为由宿主所带 pi-ai 决定。该版本 `cacheRetention: 'none'` 会抑制这些自动键，关闭 gateway 开关不会关闭 Responses 原生行为。

Anthropic 标记由 sessionId 派生，不包含原始 sessionId；同 owner 内按 prefix+会话缓存标记（缓存有界，超上限按最久未用淘汰，被淘汰的会话按当前 prefix 重算），修改 prefix 后同一会话的下一轮请求即按新前缀重算（上游看到的标记随之变化，Chat 头不受影响）。它使用 Anthropic 的 metadata 字段，不构造 Claude Code 的账号身份格式。Chat 不新增 `metadata`、`prompt_cache_key`、`prompt_cache_retention`、`x-session-id` 或 `x-session-affinity`。

上游亲和提取规则必须匹配实际字段。例如 `prompt_cache_key` 在请求体顶层，`metadata.prompt_cache_key` 无法提取它。字段到达上游只证明可供提取；实际路由亲和仍取决于上游规则、候选渠道和缓存状态。

## 模型指纹检测

被动观测：对经过 gateway 装饰的每次流式响应零额外请求地提取指纹——请求/响应 `model` 回显（不一致即标 `mismatch`）、响应 ID 家族（`chatcmpl:`/`msg_`/`uuid` 等，去掉长度只留形状）、`usage` 字段形状、`system_fingerprint`、停止原因。观测只读异步流、不消费也不改写内容，每 route 保留最近 32 条，进程内不落盘。

从「设置 → 模型」点已配置供应商卡片上「编辑」左侧的「指纹检测」。页面分为「模型检测」和「巡检管理」。**只测一个模型时，直接点它右侧的「识别」**，不用先勾选或更改设置。打开页面、勾选、查看已有结果和导出日志都不发模型请求。

入口和浮层由宿主 `settings.models.provider-card` 插槽（key = `llm-pi-ai`）承载，不读取编辑表单。路由键按第一个 `/` 分隔供应商和模型，供应商标识不能含 `/`，模型标识可以。

### 模型检测与对比

默认展开当前供应商，搜索时自动展开命中渠道。可逐行勾选，也可在折叠的渠道标题旁全选。半选时点击会补全，再点取消；只影响本渠道匹配且未在识别的模型，筛选外的选择仍保留。需要调整思考等级、刷新路由、查看或更新参考库时，展开「检测设置」。首次识别会加载参考库。

| 所选模型的有效结果 | 主操作 |
|---|---|
| 都没有 | 「识别所选」：只向勾选的模型发问。 |
| 部分缺少 | 补测缺项：只向没有有效结果的模型发问。 |
| 都有 | 「查看对比」：直接查看，不再发问。 |

**「对比所选」与模型列表共用同一份勾选。** 同渠道、跨渠道、不同名称都能比较。在对比中添加、移除、清空或主动切换到多站同名模型，列表的勾选也会改变；不会自动选中同名模型。对比卡按渠道和模型并排展示最近有效匹配、来源、时间、概率、首字延迟和平均吞吐。复测失败仍保留上次有效结果。

识别和补测按请求计费，每个目标模型发送一组问题，必要时会重试。**查看对比不发问；主动复测会另行计费。** 同一渠道的同一模型正在识别时不能重复发起。

列表显示进度和本轮结果；失败时可展开原因。「查看详情」可核对回答、候选排名和速度，原始请求与思考片段也可用键盘展开。点「返回列表」回到原位。对比卡只链接同一轮详情；例如新巡检结果取代手动匹配后，不会再把旧手动回答当作新结果的依据。列表与详情共用一份巡检设置，取消不启动。

识别历史：每次识别（成功或失败）的摘要（`最像模型 (概率)` 或失败原因 + 时间）在 `result` 到达或该行终态时即写入 `/api/dsh-llm-pi-gateway/fingerprint/history`（不等流结束），落宿主 `storageDomain` 的 `llm_pi_gateway_fingerprint` 域（`$DSH_HOME/storages/llm_pi_gateway_fingerprint.json`），不写浏览器 `localStorage`；页面刷新、宿主重启后列表的「识别结果」仍在。存储域不可用时写操作报错，不影响指纹识别本身。

### 后台巡检与变更日志

**先识别，再决定要不要定时检测。** 只有该渠道、该模型最近一次手动识别（含对比中的复测）全部样本有效、完整评分、得到首选匹配且宿主已保存资格，才能开启巡检。未检测、识别中、失败、断流、仅有部分排名都不能新开巡检。资格由宿主写入 `monitors` 表，不采信手动历史摘要，也不跨渠道复用。取得资格不自动启动，也不额外发问。

在模型行、识别详情或「巡检管理」中为已有资格的模型设置巡检，无需重复识别。选择间隔并核对预计每日请求量，点「确认开启」才开始。**有完整识别样本时直接接续，等到下个间隔再发问；没有可复用的回答时，开启即发一条计费挑战。** 多个模型分别计费，关闭页面、收起悬浮窗都不会停用。

在「巡检管理」按状态筛选任务，查看异常和预计每日请求数：

- **修改间隔**：运行中且仍有资格时可直接修改，不用先停再开。保留样本窗口、匹配基线和思考等级，改间隔不会立即发问。
- **立即识别**：按这条线路的巡检思考等级另做一轮计费识别，不重置间隔。
- **停止**：从模型行、巡检管理或悬浮窗停止单项，都要核对渠道和模型后确认。批量停止按筛选清单确认，折叠不缩小范围；若部分失败，刷新后核对仍在运行的线路。
- **恢复**：在已停止的任务行预览原间隔、原思考等级和预计请求量，确认后才重新开启。恢复沿用原路由，不重新查模型目录；模型当前不在目录或目录读取失败时仍可从巡检管理恢复，之后每轮按原路由重试。若已失去资格，先重新识别；目录缺失不影响重新识别入口。首次开启仍要求模型在目录内且路由可用。宿主重启只自动恢复仍启用且有资格的任务，不补发离线期间的请求。
- **变更日志**：从巡检管理进入，按供应商和模型筛选，倒序查看匹配变化。可导出筛选结果为 JSON；包括已停止或从模型目录移除的线路，不含挑战正文。

**手动复测失败不会停止正在计费的巡检。** 若宿主已确认失去资格，当前任务仍会按原间隔计费；在重新识别通过前，不能改间隔，停止或重启宿主后也不能恢复。当前页面或其他窗口正在复测、资格尚未读到或读取失败时，不据此判定资格已失效。

手动识别的 `result.verified` 表示宿主是否已保存巡检资格。若存储故障导致无法撤销上次资格，会在复测前返回提示，不发起该轮请求；若新资格保存失败，仍可看本次识别结果，`verificationError` 提示失败原因。未收到验证信息时，先在「检测设置」中点「刷新路由」重新读取巡检状态，不发送计费挑战。若需更新插件并重启宿主，先核对运行项的资格。已评分不等于已授权，不能凭历史排名启动巡检。

**悬浮窗**：收起时只显示状态点和运行数量。读取失败时保留上次已知的运行数；没有已知运行项时只显示警示点。点开查看各模型的间隔、样本、匹配与变更。点「立即识别」只复测该渠道下的这个模型，沿用它的巡检思考等级，按请求计费；结果直接显示在该项下方，不重置巡检间隔。「停止巡检」需核对模型再确认。点「巡检管理」可查看全部任务。再次点击入口、点外部或按 Esc 收起；拖动或用方向键移动入口，同一标签页刷新保留位置。

「本页隐藏」只隐藏入口，**巡检仍在计费，通知照常**。从「指纹检测 → 巡检管理 → 显示悬浮窗」恢复，也可刷新页面。全部停止后入口消失，下一次开启时重新显示。

样本只在宿主内存中按供应商和模型保存。开启时优先使用本路由最近一次完整验证的回答及匹配；运行中再次完整验证会更新样本和匹配。之后每轮只新增一条挑战，替换最旧的回答，再在本地评分。失败或数字不足不挤掉旧样本；上游拒绝关闭思考时，下一轮才改用 `low`。同模型有识别在途时跳过该轮。历史摘要不能还原回答，待用样本被淘汰或宿主重启后按实际数量重新积累；恢复运行的任务仍与重启前保存的匹配比较。停用会清除运行样本，再开启时重新建立基线。

首次完整排名不报警。之后仅当第一名模型标识变化时，才记录时间、变化前后的匹配及可用概率，包括切回原模型。仅概率波动、无完整排名或网络错误不算变化。**匹配变化是复查中转站的线索，不是换模证明。** 每条线路保留最近 100 条（`CHANGE_LIMIT`）。巡检配置、基线和日志保存在宿主指纹存储域的 `monitors` 表，外部推送配置保存在同一域的 `notify` 表（单行 `config`），均不含挑战或回答正文。常规定时采样匹配不变时，最新概率和性能均值只在内存刷新；运行中手动复测完整通过时，结果会随资格一同保存。重启后显示最近一次保存的结果及当时的时间。

变更写入后分别触发页内提示、当前浏览器所在设备的系统通知、运行 DSH 的宿主机桌面通知，以及外部推送。页内提示与系统通知要求页面在线，系统通知还需安全上下文与浏览器授权；宿主桌面需要可用的 Windows 通知、macOS `osascript` 或 Linux `notify-send` 和桌面会话。两端在同一台设备时可能收到两次系统提醒。即使通知不可用，仍可回看日志。

**外部推送**：巡检管理页的「外部推送 · webhook / 聊天（IM）」折叠区由宿主在匹配变化时直接投递，不依赖浏览器在线，展开时才读取配置。

- **webhook**：填写接收通知的 http(s) URL 后点「保存地址」启用；地址不含用户信息。地址属 secret，配置响应与界面不回显已保存原文，只显示是否已配置；输入新地址点「保存地址」覆盖，点「清除」停用。「测试推送」向已保存地址发送 `event: \"test\"` 的测试 payload。正式变更 payload 为 Slack 兼容 JSON：`text`、`event: \"change\"`、`provider`、`model`、`at`、`from`/`to`（`id`、`name`、`probability`）。超时 10 秒，失败只告警不重试，错误明细遮住地址中的用户信息。
- **聊天（IM）**：依赖 `@xmanrui/dsh-im` 插件（[npm](https://www.npmjs.com/package/@xmanrui/dsh-im)）。安装启用后，在 dsh-im「IM机器人」设置页复制 Bot ID，粘贴到「添加接收对象」并获取目录，勾选目标即保存；移除单项或点机器人旁的 × 只改本插件目标列表，不删除 dsh-im 中的对象。「测试聊天推送」给所有已选对象各发一条测试消息并逐目标返回结果；正式变更逐目标 fire-and-forget，失败只告警。未安装 dsh-im 时显示说明，其余功能不受影响。

### 接口与手动识别

以下路由统一通过 `webserver/authorize` 回问宿主。拒绝、无裁决或身份失效时不进入业务逻辑，不发起计费调用。只有缺少 `bail` 的精简上下文免回问；写请求另做同源与 JSON content-type 校验。

`POST /api/dsh-llm-pi-gateway/fingerprint/monitor` 每次只接受一种命令：

- 单项启停：`{provider, model, enabled}`，`enabled` 为布尔值。开启可带 `intervalSeconds` 与 `reasoningEffort`（`off` 或 `low`）。未验证时拒绝开启；重复开启不重启，也不改间隔。
- 仅改间隔：`{provider, model, action: 'interval', intervalSeconds}`。只接受这四个必填字段；间隔按 `monitorConfig` 的整数秒范围校验（下限 `MIN_INTERVAL_SECONDS`，上限 `MAX_INTERVAL_SECONDS`），不查模型目录。缺字段、值非法或混用其他命令字段返回 400，未启用或未验证返回 409，保存失败返回 503。成功返回 200，快照结构与 GET 相同。间隔相同不重置计时；不同则从保存成功时重新计时，若在途挑战更晚才实际发出，则从实际发送时计时。
- 批量停止：`{stop:[{provider,model},…]}`，不超过 `MAX_STOPS`，逐项保存，非原子操作。

| 路由 | 方法 | 用途 |
| --- | --- | --- |
| `/api/dsh-llm-pi-gateway/fingerprint` | GET | 当前 route 的被动观测快照、可检测 provider/model 列表 |
| `/api/dsh-llm-pi-gateway/fingerprint/monitor` | GET/POST | 返回 `monitors`（含已停用项及倒序 `changes`）与 `verified`（已验证的 `provider/model` 键）。有手动识别在途时，`identifying` 列出这些路由键，不含后台采样。写入命令见上 |
| `/api/dsh-llm-pi-gateway/fingerprint/history` | GET/POST | 识别历史：GET 读当前摘要集合；POST 提交 `summaries` 数组持久化到宿主存储域，返回最新集合 |
| `/api/dsh-llm-pi-gateway/fingerprint/identify` | POST | 模型识别：每次调用识别一个模型（body：`provider`、`model`，可选 `stream: true`、`reasoningEffort`），发 3 条随机整数挑战（约 300 个整数/条），离线参考库评分给出最像的前 3 名；`stream: true` 走 SSE 逐条推送挑战、输出与评分，同一模型重复在途请求按 409 拒绝 |
| `/api/dsh-llm-pi-gateway/fingerprint/refresh` | POST | 强制更新参考库（删本地缓存后重新下载），返回参考库构建时间 |
| `/api/dsh-llm-pi-gateway/fingerprint/notify` | GET/POST | 外部推送配置：GET 返回 `{notify:{webhookConfigured, imTargets}, imAvailable}`（不回显 webhook 原文）；POST 接受 `{webhookUrl}` 或 `{imTargets}` 补丁（可同时提交），未知键、非法地址或目标、重复项返回 400，保存失败返回 503，成功返回同 GET 结构 |
| `/api/dsh-llm-pi-gateway/fingerprint/notify/im-targets` | GET | `?botId=` 列出该 dsh-im 机器人的可选接收对象（`targetId`、`name`、`kind`）；未装 dsh-im 返回 503，botId 缺失或非法返回 400，dsh-im 错误码按映射返回 |
| `/api/dsh-llm-pi-gateway/fingerprint/notify/test-webhook` | POST | 向已保存 webhook 地址发送测试 payload（`event: \"test\"`），返回 `{ok, detail}`；未配置返回 `ok:false`，错误明细已遮住用户信息 |
| `/api/dsh-llm-pi-gateway/fingerprint/notify/test-im` | POST | 给所有已选接收对象逐发测试消息，返回 `{ok, results:[{botId, targetId, ok, detail}]}`；未装 dsh-im 或未配置目标返回 `{ok:false, detail}` |

模型识别：`lmfpd-sdk` 生成「随机整数选择」挑战（292–332 个 1–355 的整数，随机语言措辞），经探针入口走真实凭据发问——优先官方 adapter 的 `streamWithSnapshot`（按思考等级映射克隆模型直走 adapter 代际），拿不到内部入口时回退宿主 `llm.prepareCall`（`max_tokens=2048`、`temperature=0`、`reasoningEffort=off`——关闭思考，否则推理预算会吞掉输出），收集回答文本交给 SDK 的离线检测参数（`shared_detector.bin`，参考库约 3.6MB，首次懒加载并缓存）评分，返回 `decision`（scored/partial/unscorable/not_model）、`predictionName`、前三名候选与证据说明。参考库含模型家族与显示名；更新参考库无需升级插件——接口会删缓存重新下载，SDK 也按 6 小时 TTL 后台检查更新。三条挑战在同一次识别的同一模型内排队发问，首条立即发出，后续各条与上一条的实际启动时刻至少间隔 1 秒（前一条未结束时后续仍按 1 秒/2 秒定时发出，不被其完成阻塞）；重试也受间隔约束，另一次识别和不同模型各自计时。每次上游请求独立计时，90 秒未完成则超时中止。客户端按纯字符兜底：思考和回答合计达到 `max_tokens × 2.5`（5120 字符）且仍在生成时主动中断上游，不依赖 token 用量。实时 token 用量只用于展示与吞吐估算，缺失时按字符估算。回答数字不足目标三分之二的样本不计有效、不进评分；被截断但数字已达门槛的样本仍计入，但带 `truncated` 标记并在界面显示「残缺」。上游明确拒绝 `none` 思考等级时，每条已发出的挑战各自自动改用 `low` 重发一次，拒绝发生时尚未发出的挑战直接以 `low` 发出，不再重试。界面上每个模型一张卡、卡内 3 个框实时显示提示词与流式输出；每条识别是独立 POST，断流或出错只失败该模型，同一模型整次识别在途时重复请求按 409 拒绝。**每条挑战有输出预算且会真实计费**。手动识别只在显式点击时触发，与持续运行的后台巡检分别计费。

识别耗时与吞吐：每条挑战以发问时刻到首个非空输出片段的毫秒数为首字延迟，以输出 token 数除以「总耗时 − 首字延迟」得到平均吞吐（tok/s，两位小数）；token 数优先取上游 `usage`，缺失时按输出字符数估算（约 4 字符 ≈ 1 token）并在样本上标记估算。估算不出 token（整条流无输出片段）、输出 token 为 0 或输出阶段耗时为 0 时吞吐为 `null`，界面显示 `—` 而不是 0；整条流没有输出片段时首字延迟也为 `null`。结果与每条 `sample` 事件都带 `ttftMs`/`speed`/`outputTokens`/`elapsedMs`（估算样本另带 `outputTokensEstimated`），结果卡的均值来自各样本的算术平均，挑战框展示单样本首字与吞吐。

识别结果卡区分「收到响应」和「可评分」。前者指有回答正文，不包括只有思考或空流；后者以服务端 `complete` 判定为准。有数字不代表够数，截断也不必然失去评分资格。只有参考库给出排名时才显示「最像」；无法评分或不像模型回答时请查看原因。

边界：指纹是证据，不是模型身份证明。黑盒 API 无法被证明为某个具体模型；`system_fingerprint` 与 token 计数都可被网关伪造，模型回显不一致只能作为告警，不能单独定案。`system_fingerprint`、响应 ID 家族、usage 字段形状等只在对应上游实际返回时才出现（如部分 DeepSeek 的 `/anthropic/messages` 端点不返回 `system_fingerprint`）。识别排名是参考库内的封闭集合排序，`probability` 只在库内模型之间比较，不是身份证明。

## 装饰边界

通过 `llm.directory` 中 `settingsNs === 'llm-pi-ai'` 的 entry 识别官方 route，以 `entry.provider` 查询 adapter registration 并核对 registration `provider.id`。原型 wrapper 为有活跃 owner 的调用复制 snapshot；Models 可装饰时创建 Proxy facade，facade 的 `streamSimple` 每次调用重新解析该 adapter 实例的活跃 owner，因此已保存的旧 facade 在 owner dispose 后旁路、reapply 后跟随新 owner。无活跃 owner 的调用（同原型未授权实例、owner dispose 后）直接以原 options 与原 snapshot 调用原始方法，不复制 snapshot、不建 facade。同原型的未授权实例和不同原型共享 Models 的实例均保持隔离。

授权在 sweep 时累加，route 移除不立即撤销已授权实例，持续至所属 gateway dispose。原型 wrapper 的身份存于装饰缓存；缓存命中时核对原型方法仍是本 wrapper，被宿主或其他装饰器替换后按当前方法重新包装，避免注入静默失效；重复 sweep、同引用重复 patch 与省略 `isActive` 的重复 patch 均不重复登记 owner（缺省活性判定为模块级常量，与显式传入同一引用等价）。adapter 原型缺少目标方法或不接受 shadow 时旁路；`llm.adapters` 中 registration 缺失、为 null 或 adapter 非对象时跳过该条，不阻断其余官方 adapter 的 sweep。Models 不是对象或 streamSimple 不是函数时保留原 Models，不创建 facade。对已授权、活跃且开启注入的 Chat/Anthropic 请求，满足其余注入条件但缺有效 sessionId 时，按实际模型告警一次（去重表有界，淘汰后再出现才重复告警）并透传；Responses 和未知协议始终由 gateway 原样透传。

## 验证

从仓库根运行单测：

```sh
npm test --prefix packages/dsh-llm-pi-gateway
```

在已安装的隔离宿主上验证三协议实际 HTTP 请求：

```sh
node scripts/compat/affinity-probe-3proto.mjs --host-dir <本机隔离宿主闭包目录,如 .compat/<版本>/dsh-host>
```

该探针需要对应目录已安装 DSH 及其 pi-ai 依赖，通过真实官方 `PiAiAdapter`、Models 和 gateway 装饰器调用新起的 echo-upstream 随机端口实例，断言流以成功终态结束、同会话稳定、新会话隔离、开关、卸载、`none` 及显式头优先。请求 JSONL 与结果保留在输出的临时目录，模拟器在结束时退出。它使用手工构造的 provider fixture，不验证 Cordis 装配、GUI 或真实上游路由策略。

模型指纹链路验证（真实 `PiAiAdapter` + gateway 观测器 + echo-upstream，断言被动观测落库、主动探针 2 次采样成功、上游请求计数）：

```sh
node scripts/compat/fingerprint-probe.mjs --host-dir <本机隔离宿主闭包目录,如 .compat/<版本>/dsh-host>
```

GUI 的隔离测试方法与覆盖边界见 [兼容性测试.md](./兼容性测试.md)。Compat runner 的 UI roundtrip 只证明当前 turn 的 fixture 回复已渲染、composer 清空且 UI error/alert 为空，不证明协议流完整终止；实际 adapter 探针另行检查成功终态。

## dsh 版本兼容

`hostMin` 只表示可装载下限。旧宿主有 `bail` 但未提供 `webserver/authorize` 裁决时，指纹路由返回 503，不会切回已移除的旧接口。

按仓库动态窗口验证(scripts/compat/window.mjs),不预置任何固定版本槽:主测 = 渠道 dist-tag 最新 rc,完全适配口径;基线 = npm latest,不崩溃底线口径;主测与基线同版时收敛单槽。本包声明 `dsh.hostMin = "0.2.2-rc.1"`,不再支持低于该版本的宿主,compat 装载层自动排除;本包保留旧宿主路径与两代 settings/volatile 兼容。现行兼容窗口(2026-12-26 实算):主测 `0.3.0-rc.5`(full PASS;当轮登记,12-26 result 当前缺失待补证)、基线 `0.3.0-rc.4`(crash-only PASS);另 `DSH_COMPAT_VERSIONS=0.4.0-alpha.1` 实测 full PASS(全仓 19 个带 bundle 的包 live,`dsh-common-tools` 为公共库),manifest 已登记 `dsh.compatibility.dshReleases["0.4.0-alpha.1"]="compatible"`。此前 0.2.0/0.2.1 实测记录仅为历史。逐轮实测结论见 `docs/兼容性测试/逐包测试进度.md`(本地维护,不入库)与本包 [兼容性测试.md](./兼容性测试.md)。
