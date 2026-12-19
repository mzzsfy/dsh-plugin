# @mzzsfy/dsh-keep-working

持续工作:回合未声明结案就静默结束时,自动补一条用户消息把 AI 拉回,直到它末行写下 `TASK_DONE` 或明确中止。

可替代 `dsh-client-auto-continue` 的主会话恢复功能,并补上“任务没做完但回合正常结束”这一缺口。

## 结案规则

做完任务时,在末条 assistant 消息的最后一行单独写 `TASK_DONE`;做不下去时,末行单独写 `TASK_BLOCKED: 原因`。改没改文件不影响规则:交付(present)不是结案凭据,也不会因为改过源文件而额外要求交付。

只在本回合末条 assistant 消息的可见文本中匹配裸标记。最后一行须是 `TASK_DONE` 或 `TASK_BLOCKED: 非空原因`。括号、下划线、连字符、反引号、粗体或附带标点的 `TASK_DONE` 均无效。末条只有思考或工具调用时,此前的标记无效。

工具调用种类不参与判定:`write`、`edit`、`apply_patch`、`str_replace_editor`、shell 改写、失败的写,一律同等对待,都不改变结案口径。

规则经 `systemPrompt.section` 常驻注入,不依赖提醒文案;`enforceClosure` 只关闭“未结案就补发”的强制层,提示词段落始终注入、不随开关变化。段落在 `DELIVERABLE_FILE_REFERENCES` 之后注册:宿主那段建议里写着“不要只为列出编辑过的源文件就调用 present”,结案规则必须压在其后才不会被读成同一条规则的例外。

未结案时补发一条用户消息,内容按原因选择:结案提醒 / 输出截断 / 重启中断 / 失败详情 / 无可见输出。

## 恢复矩阵

| `turn/end` 原因 | 动作 |
|---|---|
| `completed` 且末行标记 | 清连续计数,不发送 |
| `completed` 且末条 assistant 有可见文本但末行无标记 | 实时结案提醒(仅真人发起的回合;系统发起的回合——子 agent 回灌、后台任务、定时唤醒——不提醒);重启扫描直接跳过,带非 `active` 目标的会话例外:不看标记,按相位交回目标(见下) |
| `completed` 且末条 assistant 有可见文本无结案标记,子 agent 回到空闲(在等子代理汇报) | 本轮不补发,也不计入连续计数;回调话音落定后再判 |
| 重启扫描:会话在存储里带目标(`goal/change`) | 不看结案标记,只看目标相位与这一轮的终态。目标 `active` → **一律不干预**:宿主 driver 与人工负责(重启后目标默认 disarm,重新武装留给人,与宿主"resume 需真人"同一策略),排队输入也不例外。`blocked` → 一律重新武装交回 driver(源码不区分 `blockedReason.code`,模型声明的阻塞同样接回);`paused`(未关 `resumePausedGoals`)→ 重新武装交回 driver。`complete` → 用 `goals.create` 原子重建(不再先 clear),重建失败时旧目标原样保留并按普通恢复补消息。不恢复的只有三类:超出时间窗口、人点取消(`aborted`/`user`)、无恢复类终态(`forked` 等);宿主级取消(`parent` / `disposed` / `hook` / `legacy`)按中断恢复,目标窗口内照样按相位分流(判定为 `resume:goal:<取消原因>`) |
| `completed` 且末条 assistant 无可见文本(末步只剩思考或工具调用) | 按空回合恢复(`resumeSilentTurns`);写没写文件同一口径 |
| `error` | 只有末行显式标记才算结案:失败回合是被打断的,没走完就报错仍要补发继续文案。所有错误都重试(前 `maxConsecutive` 次按冷却节奏,之后转低频),连续零产出到 `maxGoalFailures` 才停手;上下文超限、参数非法、鉴权、余额、模型不存在、401/403、网关断流、连接重置与超时都不跳过 |
| `interrupted` | 重启中断提醒,不看结案标记 |
| `max-tokens` | 只有末行显式标记才算结案:截断的回合没走完 |
| `aborted` | 用户取消不补消息,队列原样留给用户;宿主级取消(`disposed` / `parent` / `hook` / `legacy`)按中断恢复,不看结案标记。`disposed` 时旧 agent 正在释放:不向它补消息、不向它交接目标,等替换 agent 上线后再按相位接回目标 |
| `blocked` | 宿主 pre-step 被拒的回合终态(维护闸门、目标预约竞争等),按中断恢复;归档会话与子会话除外。只有末行标记才算结案。目标因此落成 `blocked` 时重新武装交回 driver(源码不区分 `blockedReason.code`) |
| `forked` 等 | 不处理 |
| 队列有输入(`agent/inbox/spliced` 未消费) | 上面除 `completed` 与用户取消以外的失败类终态(`error` / `max-tokens` / `interrupted` / `blocked` / `disposed`·`legacy`·`hook` 取消)只插一句空唤醒,走 `steer` 插队,不看结案标记;`maxConsecutive` 只决定节奏,不拦队列唤醒,但零产出到 `maxGoalFailures` 后队列唤醒同样不投(队列内容等人工回来处理)。队列里只剩本插件自己挂起的唤醒时不插空唤醒,照常按尾态补恢复文案并插队 |

子会话(`origin === 'subagent'`,旧记录按 `parentSession` + `delegationDepth >= 1`)、已归档会话以及全局暂停时不发送——这只排除消息投递面,不改变会话在存储里的目标状态。系统发起的回合只在末行有标记时才算结案,有可见文本但无标记不提醒。真人中途插话只重置连续计数,恢复仍按表中的回合终态与结案凭据判定。

宿主的失败回合不消费 durable inbox:回合在 `turn()` 里抛出后不会再进下一回合,`next-turn` / `next-step` 里排队的输入没人 claim,agent 停在 idle。实时判定因此自己重放 `agent/inbox/spliced` 投影,发现队列里还有别人的输入就改发一句空唤醒并插队——插队消息排在这批最前面,与人的指令同一批进入下一步,所以它不能带任何指令(`继续` 会让模型先去补上一轮,把人排着队的指令挤到后面);此刻唯一缺的是一次唤醒,要做什么由队列内容自己说明。`next-step` 除了真人插话,还认子 agent 回灌(`subagent-settled` / `agent-message`)——它们是 steer 输入,正常由步骤边界 claim,但失败回合已把驱动置 idle,步骤边界不会再来,留在队列里就需要这次空唤醒带起来;运行时上下文注入不算。`completed` 不走这条路:宿主自己会在队列非空时开下一回合,再补一条就是重复回合。用户主动取消(`abort cause = user`)同样不走:停止键给宿主 `keepInbox:true`,队列原样留在 durable inbox 与队列条里,由用户自己决定何时继续或删除,插件不替人做这个决定(用户下次发言时宿主会 claim 队列,输入不会丢)。快重试额度(`maxConsecutive`)只决定节奏,不拦排队唤醒;排队唤醒本身不记零产出,何时停手由零产出上限(`maxGoalFailures`)决定——到顶后普通恢复与排队唤醒都不再投,见下文零产出上限。

`enforceClosure=false` 时表中所有“未结案”分支不成立:末条 assistant 有可见文本的正常结束回合直接结案,末行不要求标记;末条无文本仍算空回合,连同中断、报错、重启扫描按各自规则恢复。系统提示词不变。

`legacy` 只由旧格式日志导入合成,实时路径不会产生。宿主终态 `blocked` 表示 pre-step 被拒,不是模型声明 `TASK_BLOCKED: 原因`。需要恢复时按目标相位分流:`active` 一律不干预(武装决定留给人,不补消息);`blocked` 的、`paused`(未关 `resumePausedGoals`)的重新武装后交回;`complete` 的用 `create` 原子重建,失败时旧目标原样保留、按普通恢复补消息。补目标轮的路径已移除:目标轮来源构造只接受 active 目标的下一轮,对非 active 视图直接抛错(宿主严格 fold 会拒收并让 goal 投影进入永久失败态)。`aborted` 的宿主级取消同样按相位分流;交接或补发要等到旧 agent 被释放之后,不在释放窗口里对旧 agent 操作。目标 `paused` 且关掉 `resumePausedGoals` 时按人工决定处理,不接管;其他阻塞码同样接回。

**零产出上限**。所有会话(有目标与否)共用同一口径,由 `maxGoalFailures`(默认 3)控制:没换来产出的失败回合记一次零产出,连续到这个上限就停手等人工,普通恢复文案、目标接回与队列空唤醒都不再投。产出判定(`assistant/attempt` 与 `assistant/message` 两个面):attempt 流里出现**任何**非 `usage`、非 `finish` 的 chunk 即算产出——文本、思考、工具调用都算;`finish`/`usage` 无论收尾原因一律不算;assistant 消息里出现可见文本、思考块或工具调用块也算。空回合(`completed` 且无任何上述输出)同样累计零产出。清零口径:末行标记结案清零;回合有产出清零;回合内出现**新**真人消息(id 未见过)才清零——同一 id 的排队/退回/消费重放只算一次,插件自投递消息排除。上限按"连续"计,长任务不会因为总量多而被挡;一次回合的观察重试不重复计数;计数只在当前进程内存里保留,重启后从零开始。

已 live 不等于已接管。客户端打开会话就会物化 agent,而崩溃重启后浏览器会重连并打开上次的会话——此时 agent 空闲、回合仍停在中断状态,若不补消息就永远没人续跑。扫描会让正在运行的回合以及实时引擎已认领的恢复先行。其余符合条件的空闲 live agent 可直接接收恢复消息，无需再次 `resume`。释放窗口里仍未释放的旧 agent 按 `disposed` 边界与观察快照识别并跳过;观察切面落后于 agent 身份时不猜测。

## 节奏

`graceMs` 到点才发送。前 `maxConsecutive` 次走快重试,发送冷却以 `cooldownMs` 起步,按 `backoffFactor` 退避,上界为 `backoffMaxMs`。额度用尽后仍会继续,但以低频发送,冷却取 `backoffMaxMs` 与 `cooldownMs` 中较大的值;连续零产出达到 `maxGoalFailures` 才真正停手。回合内出现**新**真人消息就清零(按消息 id 去重,同一 id 的重放只算一次),不只看发起者。排队唤醒走通常的冷却与退避(`maxConsecutive` 只决定节奏,不拦唤醒),但同样要过离线探测与零产出上限。`cooldownMs` 同时是目标接回的最小间隔;到点由定时器再尝试一次接回(blocked/paused 重新武装,complete 重建),不再另补目标轮。用户中断会撤销尚未到点的接回定时器。到点时若会话正在跑回合,则顺延一个冷却窗口。目标刚接回、driver 还在排轮的窗口里(一个 `cooldownMs` 内)不补消息,免得同一目标一轮被排两次。

启用断网暂停时,探测判离线则挂起并每隔 `offlineCheckMs` 复查。探测恢复在线或异常退出时放行。为防止系统代理等环境下的 DNS 误判导致长期挂起,连续 20 次探测判离线也放行一次。

观察、agent 查找或物化、构造消息或投递异常时，按 2s、10s、30s 退避，再按 `max(30s, backoffMaxMs)` 复查（默认 5 分钟），不因次数耗尽放弃。切面游标变化或投递遇到异常时，发送前重新读取回合和收件箱；确有新回合、真人输入已消费、明确停止、归档或暂停时，让出本次补发。失败重排只给原会话投递一个纯文本消息块，不重放原消息、不重试模型请求、不改选模型或修改目标。普通补发走 `followup`，排队唤醒走 `steer`，保持已有输入的相对顺序。

补发记录保存在 `$DSH_HOME/keep-working-recovery/`，只包含会话 ID、回合边界、到期时间和消息 ID 等元数据。已落盘的记录在热重载或进程重启后按原会话接回，不受 `freshMs` 限制；`scanOnBoot` 只控制尚未登记的冷扫发现。宿主日志中出现对应消息 ID 的入队记录后，不重复提交，也不把入队当成已开新回合：入队后安排一次复核，回合真正开始（`turn/start`）才收尾；若消息仍躺在 durable inbox 且 agent 空闲，补一条空 `steer` 唤醒，不重复补文案。agent 被释放后旧 agent 不再接收补发，等替换 agent 上线；释放时若有未确认的入队，`agent/disposed` 会触发复核。宿主在空闲时未记入日志的停止意图仍无法从回放得知。磁盘不可写时保留本进程内的重排，但无法保证该状态随进程重启保留。

## 重启恢复

冷启动延迟 5 秒扫一次存储会话:直接扫 `$DSH_HOME/sessions` 取最近 `freshMs`(默认 1 小时)内写过的候选(上千个文件 stat 一遍是百毫秒级,候选通常只有几个),再按日志规模从小到大逐个判定。这一轮跑完即止,不重扫同一批会话。

正常结束的回合,末条 assistant 消息有可见文本时跳过。末条无文本时按空回合处理(写没写文件同一口径),关闭 `enforceClosure` 后同样(关闭只去掉标记要求,空回合开关照旧)。更早的回复不算末条回答。未闭合、`interrupted`、宿主级取消(`disposed` / `parent` / `hook` / `legacy`)均忽略标记,按中断恢复。`error`、`max-tokens`、`blocked` 只接受本回合末条 assistant 消息的末行标记作为结案凭据。子会话、已归档会话和用户主动取消的会话不恢复。客户端已打开的空闲会话仍可恢复；正在运行或由实时引擎负责恢复的会话不由冷扫插手。剩余会话物化后补一条恢复消息，每轮最多 `scanLimit` 个。Web 宿主提供 `sessionController.resolveAgent` 时由宿主控制器物化；缺少该接口时，物化出的 agent 生命周期仍随插件 fiber，重载不保证保留同一个 agent。

重启前已进入宿主 durable inbox 的排队消息是例外:它们不会自动唤醒 agent。扫描重放 `agent/inbox/spliced` 投影,`next-turn` 全部、`next-step` 中真人插话计为待处理输入;有排队消息的会话即使已 done 也恢复,用户主动取消除外。恢复消息必须插队发送(`agent.steer` 进 next-step),不追加到排队队列尾部、不重排或丢弃队列:队列里还有别人的输入时只插一句空唤醒(来源 `keep-working:wake`),队列里只剩本插件自己的唤醒(上一代的影子)时按尾态补恢复文案并插队。跨代交接的待接管项在投递前重放一次尾态(条目寿命仍由 `at` 与扫描窗口判定,重放只回答"尾态是否已变"):旧代裁决之后用户点过中断、尾态已正常结案或会话日志为空的按当前事实丢弃;agent 正在跑回合或条目已被其它代认领则让路/放弃;冷读期间被归档的丢弃,会话被重新物化的交回本代冷启动判定,消息只投给当前 live agent;观察失败不按旧裁决投递,保留重排。

`goal` 的恢复在进程重启后按相位分流:`active` 一律不干预(宿主重启后 disarm,重新武装留给人,与宿主工具层"resume 需真人"同一策略);`blocked` 一律重新武装交回 driver(源码不区分 `blockedReason.code`——宿主终态 `blocked` 本就是 pre-step 被拒或轮次状态,不是模型的 `TASK_BLOCKED` 声明);`paused`(未关 `resumePausedGoals`)重新武装交回 driver;已 `complete` 的用 `goals.create` 原子重建(宿主允许 create 替换 complete 目标),重建失败时旧目标原样保留并回落普通恢复消息。

时间窗口只有一种口径:`freshMs` 内有过动静的会话才进判定,有目标的会话也不例外。带目标的会话在窗口内不看结案标记,按相位分流:`active` 不干预;`blocked` 一律重新武装交回 driver,`paused`(未关 `resumePausedGoals`)重新武装交回 driver,均不补消息;`complete` 用 `create` 原子重建,失败回落普通恢复消息。超窗(`skip:超出时间窗口`)、用户取消(`skip:用户取消`)与无恢复类终态(`skip:无需恢复`,`forked` 等)三种 skip 在目标口径下同样成立:只有这些才挡住目标恢复,宿主级取消的 `resume:interrupted` 会被目标口径改写为 `resume:goal:<取消原因>`。

启动扫描不重扫、不轮询:一轮无论扫到几个会话都即止,没有任何重复判定。已判定需要补发的物化或发送异常转到单会话重排(2s、10s、30s 退避),不再回到目录扫描。卸载会中止旧代扫描;设置重建会重开一轮,未完成的冷读由新代重扫,已物化的 agent 可经内存待接管项交给新代(该内存项仍有 `freshMs` 时限,与已落盘记录不同)。

## 配置

见 `src/config.mjs` 的 `DEFAULTS`;全部字段可在 profile 条目 `config` 中覆盖。语义要点:

- `paused`:全局刹车,置 true 后所有恢复停止
- `enforceClosure`:默认开启;关闭后正常结束的回合不再要求 `TASK_DONE` / `TASK_BLOCKED`,也不补结案提醒,系统提示词不变
- `resumeGoals`:默认开启,恢复只面向 `blocked` 与 `paused` 目标;`active` 目标一律不干预(重启后默认 disarm,重新武装留给人),`complete` 目标用 create 原子重建,失败回落普通恢复
- `maxGoalFailures`:默认 3。任何会话连续这么多个回合零产出(没有下述任何模型输出)就停手等人工,普通恢复文案、目标接回与队列空唤醒都不再投。产出判定见零产出上限一节:attempt 流里任何非 `usage`/`finish` 的 chunk、assistant 消息里的可见文本/思考/工具块都算,纯 `finish`/`usage` 不算。只按连续计数,有产出、末行结案或新真人消息(按 id 去重)即清零,所以长任务不会因为总量多而被挡;调大只会让停手更晚,不会取消这个上限;计数仅存当前进程内存
- `freshMs`:默认 3600000(1 小时),启动扫描的时间窗口;一小时内动过的会话才判,有目标和普通会话同一口径
- `resumePausedGoals`:默认开启。打断后目标默认落到 `paused`,不接管就永远停在那里;关掉后暂停按人工决定处理
- `closureReminder`:默认关闭。开启后才会在运行中按 token 增量把结案规则重新投放到模型眼前;关闭时中途不打断,只在系统提示词里下发一次
- `closureReminderTokens`:默认 30000,`0` 关闭。起注水位之后累计新增这么多 token 时,向该会话补一条结案提醒(复用 `closureText`)。只有 `closureReminder` 开启、`enforceClosure` 开启、未全局暂停、非子会话时才注入
- `closureReminderFloorTokens`:默认 60000,`0` 表示从零开始累计。表面计量到这个值才落基线、开始累计增量,之前一律不注入
- `closureReminderToolCalls`:默认 20,`0` 表示只看计量。两次提醒之间至少要发生的工具调用次数,不满足时计量额度照常前移、次数继续累计,留给下一步

## 增量提醒

结案规则本身经系统提示词常驻,每一步都会下发;增量提醒解决的是同一份提示词在很长的上下文里被稀释——它不改变规则内容,只在增量够了之后把规则重新放到模型眼前。**该能力默认关闭**(`closureReminder=false`),开启后才参与判定,下文口径全部以开启为前提。

判定口径:每一步读一次 `ctx.tokenMeter.measure(session).totalTokens`。首次到达起注水位(`closureReminderFloorTokens`)的那一步只落基线、不注入,之后增量 = 当前值 − 基线值;增量达到 `closureReminderTokens` **且**自上次提醒以来的工具调用达到 `closureReminderToolCalls` 才注入,注入后基线前移、工具计数清零。默认节奏因此是 90k 首注(60k 水位 + 30k 增量),之后每涨 30k 且期间调够 20 次工具各注一次。

**只看计量会连发**:一次大输入、一次大输出就能顶满阈值,相邻两步各注一次。工具次数闸门是为了把两次提醒拉开到有实际进展的间隔,而不是按步骤数计时。

**计量下降时重锚基线**:工具结果剪枝(默认阈值 8192 字符)和压缩都会改写表面,使计量变小;不重锚的话增量会停在原地甚至变负,提醒从此不再发出。这是实测到的主要失效形态。重锚同时把工具计数归零重数。

工具次数经 `agent.ctx.on('session/event')` 自己数(`tool/call` 事件),按会话 id 记在进程级计数表里;别的会话的调用不计入本会话。

注入走 `agent.steer()`,来源标记为 `keep-working:reminder`:它在最近的步骤边界被当前回合取走,不会拖到回合结束之后;不是真人输入,不参与回合发起、排队唤醒与连续计数。早期的 `agent.inject()` 不唤醒驱动、只在下一次回合装配时被取走,长回合里会落在 `TASK_DONE` 之后,已弃用。被宿主拒绝的步骤(`pre-step` 返回 `reject`)不消耗额度。

开关、阈值、水位都不在面板里,与 `backoffFactor`、`freshMs` 等字段一样走 profile 的 `config`;只有总开关之外的那一个「运行中注入提示词」布尔项例外,它随其他面板项一起可切换。

实测(`0.2.2-rc.5` 隔离宿主 + echo 上游,21–37 步轨迹):30k 阈值在一条长回合里触发 2 次、50k 触发 1 次,首次触发固定落在第 7 / 14 步;该组合下单回合计量峰值稳定在 67k–74k,因为工具结果剪枝会压平增长。

## 设置面板

配置卡片挂在插件管理页的包详情里(`plugins.bundle.config`,key 为包名)。面板经宿主 `settings` 服务读写同一个 profile 的 cordis 条目 `config` 中的 volatile 字段。普通保存只提交改动字段；「恢复默认」先填入全部面板默认值，保存后统一提交。设置更新不丢弃已排定的实时恢复，也不会重开已收工的冷启动扫描。开启暂停会撤销已登记的补发，但不改动已入宿主队列的消息。已提交或结果未知的补发保留消息 ID；解除暂停不会重投被撤销的回合，也不会用旧撤销记录拦住后来的回合。撤销暂时写不进磁盘时，本进程（含插件热重载）仍以撤销为准，并低频重试写入。解除暂停后，启用的冷扫仍可重新发现尚未登记补发的候选（包括暂停时正在物化的会话），按当前尾态决定是否首次发送。

面板提供总开关、结案强制、运行中注入提示词(默认关)、等待时间、冷却、快速补发次数、最大连续失败次数、重启恢复、空回合恢复、断网暂停,以及出错后、中断后、dsh 重启后、空回合、输出截断、未结案提醒六段文案。其余字段(退避倍数、提醒阈值与水位、扫描窗口等)仍走 `DEFAULTS` 与 profile 配置。

`restartText` 是冷启动扫描专用文案(默认「[keepWork] 继续,dsh已重启」),与实时路径的中断文案 `continueTextInterrupted` 互相独立:进程重启后"dsh 已重启"是唯一能解释现状的信息。截断、空回合与结案提醒各有专项文案,不并入重启文案;队列里还有别人的输入时只插空唤醒,不取任何配置文案。所有默认恢复文案(`continueText` / `continueTextMaxTokens` / `continueTextSilent` / `continueTextInterrupted` / `restartText`)与默认结案提醒(`closureText`)在配置默认值中统一以 `[keepWork] ` 开头,发送时原样使用,不额外拼接前缀;用户自定义的恢复文案保持原样,不会被配置层补前缀（系统提示词沿用既有的 `[keepWork]` 前缀格式）。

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

缺 `agents`、`systemPrompt` 或 `sessionQuery` 时插件干净停用(不注册任何服务与提示词)。已登记补发缺可用 agent 时，由 `sessionController.resolveAgent` 按原会话物化；接口不可用则低频等待该会话重新上线。冷扫首次物化另见重启恢复一节。错误载荷无法解析时按临时错误恢复。`@deepseek-ai/dsh-llm` 动态导入失败时整体停用并留日志。

实测记录见 [兼容性测试.md](./兼容性测试.md),版本登记见 `dsh.compatibility.dshReleases`。`dsh.hostMin: 0.2.2-rc.1` 供仓库兼容性工位和 `dev-link` 筛选装载包。宿主运行时通过所需服务判断插件能否启用。
