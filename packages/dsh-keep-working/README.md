# @mzzsfy/dsh-keep-working

持续工作:回合未声明结案就静默结束时,自动补一条用户消息把 AI 拉回,直到它交付产物或明确中止。

可替代 `dsh-client-auto-continue` 的主会话恢复功能,并补上“任务没做完但回合正常结束”这一缺口。

## 结案规则

做完任务且改过文件时,用 `present` 交付,此后不要再改文件或补 `TASK_DONE`。没改文件时,在末条 assistant 消息的最后一行单独写 `TASK_DONE`。做不下去时,即使已改过文件,也在末行单独写 `TASK_BLOCKED: 原因`。

只在本回合末条 assistant 消息的可见文本中匹配裸标记。最后一行须是 `TASK_DONE` 或 `TASK_BLOCKED: 非空原因`。括号、下划线、连字符、反引号、粗体或附带标点的 `TASK_DONE` 均无效。末条只有思考或工具调用时,此前的标记无效。

`write`、`edit`、官方 `apply_patch` 和 `str_replace_editor` 的写调用都计入，不区分路径。通过 PTC 成功调度这些写工具也计入。已识别的失败写入及 `str_replace_editor` 的 `view` 子命令不计。正常结束时,有效的 `present` 可以结案,交付后再写文件则须重新交付。`TASK_BLOCKED: 原因` 可声明中止,写过文件的 `TASK_DONE` 仍须 `present`。其他终态的恢复规则见下表。

边界:经 shell 工具改写文件(`sed -i`、重定向)不在识别面内,这类回合不会被要求 present。工具名穷举不可能覆盖所有写路径,这里不追罚也不补判,是显式的口径边界。

规则经 `systemPrompt.section` 常驻注入,不依赖提醒文案;`enforceClosure` 只关闭“未结案就补发”的强制层,提示词段落始终注入、不随开关变化。段落在 `DELIVERABLE_FILE_REFERENCES` 之后注册:宿主那段建议里写着“不要只为列出编辑过的源文件就调用 present”,结案规则必须压在其后,并显式声明 present 的时机以本段为准。

未结案时补发一条用户消息,内容按原因选择:结案提醒 / 输出截断 / 重启中断 / 失败详情 / 无可见输出。

## 恢复矩阵

| `turn/end` 原因 | 动作 |
|---|---|
| `completed` 且已结案 | 清连续计数,不发送 |
| `completed` 且末条 assistant 有可见文本但未结案 | 实时结案提醒;系统发起的回合(子 agent 回灌、后台任务、定时唤醒)只在写文件没交付时提醒,纯文本不追;重启扫描直接跳过 |
| `completed` 且末条 assistant 无可见文本(末步只剩思考或工具调用) | 无输出提醒;有写入没 present 时改为结案提醒。整回合早先的文本不算回答,重启扫描同样恢复 |
| `error` | 只有末行显式标记才算结案:失败回合是被打断的,present 只是中途交付,交付过文件之后报错仍要补发继续文案。默认所有错误都重试(前 `maxConsecutive` 次按冷却节奏,之后转低频);开启「区分永久错误」后只跳过上下文超限、参数非法等请求结构错误,鉴权、余额、模型不存在、401/403 等上游级错误仍重试(中转后面可能还有别的上游);网关断流、连接重置、超时等传输故障始终按临时错误重试(即使上游把它们包装成 `INVALID_REQUEST`) |
| `interrupted` | 重启中断提醒,不看结案标记 |
| `max-tokens` | 只有末行显式标记才算结案:截断的回合没走完,已 present 仍要补发截断提醒 |
| `aborted` | 用户取消不补消息,队列原样留给用户;`disposed` / `legacy` / `hook`(账号态失效等)按中断恢复,不看结案标记 |
| `blocked` | 宿主 pre-step 被拒的回合终态(维护闸门、目标预约竞争等),按中断恢复;归档会话与子会话除外。已 present 不构成结案凭据,只有末行标记才算。目标因此落成 `blocked`(`prompt-rejected`)时重新武装交回 driver |
| `forked` 等 | 不处理 |
| 队列有输入(`agent/inbox/spliced` 未消费) | 上面除 `completed` 与用户取消以外的失败类终态(`error` / `max-tokens` / `interrupted` / `blocked` / `disposed`·`legacy`·`hook` 取消)只补一条「继续」,走 `steer` 插队,不看结案标记、不受 `maxConsecutive` 与「区分永久错误」拦截 |

子会话(`origin === 'subagent'`,旧记录按 `parentSession` + `delegationDepth >= 1`)、已归档会话以及全局暂停时不发送。系统发起的纯文本回合不补结案提醒(写文件未结案仍提醒)。真人中途插话只重置连续计数,恢复仍按表中的回合终态与结案凭据判定。

宿主的失败回合不消费 durable inbox:回合在 `turn()` 里抛出后不会再进下一回合,`next-turn` / `next-step` 里排队的输入没人 claim,agent 停在 idle。实时判定因此自己重放 `agent/inbox/spliced` 投影,发现队列非空就改发「继续」并插队唤醒——文案只写「继续」是因为此刻唯一缺的是一次唤醒,上一轮的状态已由人的指令接管。`next-turn` 全部计数,`next-step` 只算真人插话(运行时上下文注入不算)。`completed` 不走这条路:宿主自己会在队列非空时开下一回合,再补一条就是重复回合。用户主动取消(`abort cause = user`)同样不走:停止键给宿主 `keepInbox:true`,队列原样留在 durable inbox 与队列条里,由用户自己决定何时继续或删除,插件不替人做这个决定(用户下次发言时宿主会 claim 队列,输入不会丢)。连续上限与错误分类也不拦排队唤醒,但仍计入连续次数:每次唤醒消费队列里的一条输入,所以不会无限重试。

`enforceClosure=false` 时表中所有“未结案”分支不成立:末条 assistant 有可见文本的正常结束回合直接结案,写文件不要求 present、末行不要求标记;末条无文本仍算空回合,连同中断、报错、重启扫描按各自规则恢复。系统提示词不变。

`legacy` 只由旧格式日志导入合成,实时路径不会产生。宿主终态 `blocked` 表示 pre-step 被拒,不是模型声明 `TASK_BLOCKED: 原因`。需要恢复时,目标会话优先交回 goal driver(仍 active 的由 driver 自己续跑,`prompt-rejected` 的重新武装)。目标已完结或接回异常时，按普通中断补消息；目标被人工暂停或因非预检原因阻塞时，等待人工处理。接回冷却期间可安排中断补发；若同一次裁决先成功接回目标，则取消这条尚未发出的补发。

已 live 不等于已接管。客户端打开会话就会物化 agent,而崩溃重启后浏览器会重连并打开上次的会话——此时 agent 空闲、回合仍停在中断状态,若不补消息就永远没人续跑。扫描会让正在运行的回合以及实时引擎已认领的恢复先行。其余符合条件的空闲 live agent 可直接接收恢复消息，无需再次 `resume`。

## 节奏

`graceMs` 到点才发送。前 `maxConsecutive` 次走快重试,发送冷却以 `cooldownMs` 起步,按 `backoffFactor` 退避,上界为 `backoffMaxMs`。额度用尽后继续低频发送,冷却取 `backoffMaxMs` 与 `cooldownMs` 中较大的值。回合内出现真人消息就清零,不只看发起者。排队唤醒仍走通常的冷却与退避,不受快重试额度的降频限制。`cooldownMs` 同时是目标接回的最小间隔。冷却中先补消息,到点由定时器再尝试接回一次,失败与补发都计入快重试额度。用户中断会撤销尚未到点的接回定时器。到点时若会话正在跑回合,则顺延一个冷却窗口。

启用断网暂停时,探测判离线则挂起并每隔 `offlineCheckMs` 复查。探测恢复在线或异常退出时放行。为防止系统代理等环境下的 DNS 误判导致长期挂起,连续 20 次探测判离线也放行一次。

## 重启恢复

冷启动延迟 5 秒扫存储会话:直接扫 `$DSH_HOME/sessions` 取最近 `freshMs` 内写过的候选(上千个文件 stat 一遍是百毫秒级,候选通常只有几个),再按日志规模从小到大逐个判定。拿不到归档集合时本轮不恢复,下一轮重试。

正常结束的回合,末条 assistant 消息有可见文本时跳过。末条无文本时,本回合最近 10 条消息里的 `present` 也可以结案。没有文本或有效交付且写过文件时补交付提醒(关闭 `enforceClosure` 后不补),否则按空回合处理。更早的回复不算末条回答。未闭合、`interrupted`、宿主级取消(`disposed` / `legacy` / `hook`)均忽略标记和 `present`,按中断恢复。`error`、`max-tokens`、`blocked` 只接受本回合末条 assistant 消息的末行标记作为结案凭据。子会话、已归档会话和用户主动取消的会话不恢复。客户端已打开的空闲会话仍可恢复；正在运行或由实时引擎负责恢复的会话不由冷扫插手。剩余会话物化后补一条恢复消息，每轮最多 `scanLimit` 个。Web 宿主提供 `sessionController.resolveAgent` 时由宿主控制器物化；缺少该接口时，物化出的 agent 生命周期仍随插件 fiber，重载不保证保留同一个 agent。

重启前已进入宿主 durable inbox 的排队消息是例外:它们不会自动唤醒 agent。扫描重放 `agent/inbox/spliced` 投影,`next-turn` 全部、`next-step` 中真人插话计为待处理输入;有排队消息的会话即使已 done / present 也恢复,用户主动取消除外。恢复消息只写「继续」,必须插队发送(`agent.steer` 进 next-step),不追加到排队队列尾部、不重排或丢弃队列。跨代交接的待接管项在投递前重放一次尾态(条目寿命仍由 `at` 与扫描窗口判定,重放只回答"尾态是否已变"):旧代裁决之后用户点过中断、尾态已正常结案或会话日志为空的按当前事实丢弃;agent 正在跑回合或条目已被其它代认领则让路/放弃;冷读期间被归档的丢弃,会话被重新物化的交回本代冷启动判定,消息只投给当前 live agent;观察失败不按旧裁决投递,保留重排。

`goal` 在进程重启后会被宿主 disarm,`resumeGoals` 开启时对 `active` 且 `disarmed` 的 goal 重新武装。被宿主 pre-step 拒绝打成 `blocked`(`blockedReason.code = prompt-rejected`)的目标同样是基础设施动作而不是模型的决定,一并重新武装;其他阻塞码视为模型或人的判断,不接管。

启动扫描不常驻轮询:目录快照完整可读时一轮即止(近期没有会话被写过就是常态结果);持久层或全量回退给出空列表时按 1s→60s 指数退避重试,直到列出会话或超出 `freshMs` 总窗口;快照不完整(部分子项读失败)时同样重试到窗口耗尽,不因已列出若干会话而收工。单会话读取/物化失败只回退该会话并标本轮未完成,下一轮重试;扫描在途时插件卸载会中止旧代,不再补发消息;设置重建会撤销旧代去重登记,观察在途由新代重扫,resume 已物化的 agent 由新代补投恢复消息;新代已进入 stat/list 等待后旧代才收敛的 agent 也会在候选循环消费,不会被 live 短路或误判收工。重复扫描日志按分钟降频。

## 配置

见 `src/config.mjs` 的 `DEFAULTS`;全部字段可在 profile 条目 `config` 中覆盖。语义要点:

- `paused`:全局刹车,置 true 后所有恢复停止
- `enforceClosure`:默认开启;关闭后正常结束的回合不再要求 `TASK_DONE` / `TASK_BLOCKED` 或 `present`,也不补结案提醒,系统提示词不变
- `resumeGoals`:默认开启,与宿主“重启后 disarm”的默认相反,这是本插件有意的行为差异;同时覆盖被宿主预检拒绝打成 `blocked` 的目标
- `resumePausedGoals`:默认关闭,暂停是人的决定
- `classify`:默认关闭,所有 `error` 都会重试(超过快重试额度后转低频,不停止);开启后只跳过请求结构类永久错误(上下文超限、`INVALID_ARGS`、`NO_ADAPTER`、`MISSING_CREDENTIAL`、prompt 变量缺失)。鉴权、余额、模型不存在、401/403 等上游级错误始终重试:中转服务后面可能还有别的上游,换一条通道就可能成功;队列里有人的输入时该开关同样不生效

## 设置面板

配置卡片挂在插件管理页的包详情里(`plugins.bundle.config`,key 为包名)。面板经宿主 `settings` 服务读写同一个 profile 的 cordis 条目 `config` 中的 volatile 字段。普通保存只提交改动字段；「恢复默认」先填入全部面板默认值，保存后统一提交。设置更新不丢弃已排定的实时恢复，也不会重开已收工的冷启动扫描。开启暂停会取消待恢复任务。

面板提供总开关、结案强制、等待时间、冷却、快速补发次数、重启恢复、空回合恢复、断网暂停、错误分类,以及出错后、中断后、dsh 重启后、空回合、输出截断、未结案提醒六段文案。其余字段(退避倍数、扫描窗口等)仍走 `DEFAULTS` 与 profile 配置。

`restartText` 是冷启动扫描专用文案(默认「继续,dsh已重启」),与实时路径的中断文案 `continueTextInterrupted` 互相独立:进程重启后"dsh 已重启"是唯一能解释现状的信息。截断、空回合与结案提醒各有专项文案,不并入重启文案;排队消息只补一个「继续」。

宿主路由 `GET/POST /api/keep-working/config` 供面板读写;`GET` 同时返回默认值,供「恢复默认」使用。

## 与 dsh-client-auto-continue 的关系

迁移时请先停用旧插件。两包之间没有自动互斥,同时启用可能对同一回合重复补发。本包不提供旧插件的浏览器通知、会话级模式开关、循环护栏或子会话唤醒根会话。

## 开发

```bash
node --test "test/*.test.mjs"
```

判定、分类、探测、调度、扫描均可单测,不依赖宿主进程。

## dsh 版本兼容

宿主 API 面:`agents`、`systemPrompt`、`sessionQuery`(实时判定用 `observeSession` 观察切面)、`workspaceRegistry`、`goals`、`@deepseek-ai/dsh-llm` 的 `createUserMessage`。

缺 `agents`、`systemPrompt` 或 `sessionQuery` 时插件干净停用(不注册任何服务与提示词)。投递时拿不到 live agent 会按 30s 重试;会话事件读取失败按 2s/10s/30s 退避重试;错误载荷无法解析时按临时错误恢复而不是静默放弃。`@deepseek-ai/dsh-llm` 动态导入失败时整体停用并留日志。

实测记录见 [兼容性测试.md](./兼容性测试.md),版本登记见 `dsh.compatibility.dshReleases`。`dsh.hostMin: 0.2.2-rc.1` 供仓库兼容性工位和 `dev-link` 筛选装载包。宿主运行时通过所需服务判断插件能否启用。
