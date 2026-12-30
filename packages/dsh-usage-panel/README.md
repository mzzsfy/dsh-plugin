# @mzzsfy/dsh-usage-panel(用量面板)

DeepSeek Harness 双端插件:在「设置 → 账号余额」手动配置多组(上限 20 个)LLM 平台账号(API 地址与凭据)、拖动卡片头部手柄排序,定期自动查询并展示每个账号的余额、额度与历史趋势;支持 DeepSeek、OpenRouter、Kimi Code、智谱 GLM、MiniMax、OpenCode Go、ZenMux、Ollama Cloud、小米 MiMo、火山方舟、Command Code、OpenKodo、NewApi/OneApi 与自定义端点;刷新评估越过逻辑点(用量阈值穿越 / 余额阈值穿越 / 用量或余额变化速率越阈 / 额度窗口重置)时,经 webhook、dsh-im、页内 toast 三通道推送通知。无自动发现;配置持久化在本机 `~/.dsh/dsh-usage-panel/accounts.json`,查询快照留存于同目录 `history.json`。

## 预览

![设置页](https://raw.githubusercontent.com/mzzsfy/dsh-plugin/main/assets/screenshots/dsh-usage-panel/settings.png)

## 安装

```sh
dsh plugin --profile web add @mzzsfy/dsh-usage-panel
```

`--profile` 必填;本包为 web 平台向,建议 web profile。

或手动把以下条目加入 `~/.dsh/profiles/web/cordis.patch.yml` 的 `insert` 列表(勿写入 profile 根 cordis.yml——该文件每次启动会被重写,手动行会静默丢失):

```yaml
- insert:
    - id: usage-panel
      name: '@mzzsfy/dsh-usage-panel'

- insert:
    - id: usage-panel-dsh-common-tools
      name: '@mzzsfy/dsh-common-tools'
```

公共 client 依赖的装载行同样由本包提供,手动路径两行都要写;宿主按包名把各消费插件的装载行合并成一份 client 模块(见 [DEVELOPMENT/client-dependency.md](../../DEVELOPMENT/client-dependency.md)（仅源码仓库提供，npm 发布包不含 `DEVELOPMENT/`）)。

## 支持的平台

| 类型 | 默认地址 | 查询接口 | 展示 |
| --- | --- | --- | --- |
| `deepseek` | `https://api.deepseek.com` | `GET /user/balance` | 各币种余额 + 可用性 |
| `openrouter` | `https://openrouter.ai` | `GET /api/v1/credits` | 剩余/总额/已用(USD) |
| `kimi` | `https://api.kimi.com/coding` | `GET /v1/usages` | 5小时/7天窗口进度条 |
| `zhipu` | `https://open.bigmodel.cn` | `GET /api/monitor/usage/quota/limit` | 5小时/7天进度条;兼容 v3 `CREDIT_LIMIT` |
| `minimax` | `https://api.minimaxi.com` | `GET /v1/api/openplatform/coding_plan/remains` | 5小时/7天进度条 |
| `opencode` | `https://opencode.ai` | `GET /zen/go/v1/usage` | OpenCode Go 的 5小时/7天/月度进度条 |
| `zenmux` | `https://zenmux.ai` | `GET /api/v1/management/subscription/detail` | 5小时/7天进度条;需填管理 Key |
| `ollama` | `https://ollama.com` | `GET /api/balance` | 月度套餐进度条;兼容旧 5小时/7天字段 |
| `mimo` | `https://token-plan-cn.xiaomimimo.com` | `GET /v1/platform/token_plan` | 本期额度进度条;需填 Token Plan Key |
| `volcengine` | `https://ark.cn-beijing.volces.com/api/coding` | `POST open.volcengineapi.com` 控制面 `GetCodingPlanUsage`(Agent Plan 为 `/api/plan` → `GetAFPUsage`) | Agent/Coding Plan 的 5小时/7天/月度进度条;需填账号 AccessKey ID + AccessKey Secret |
| `commandcode` | `https://api.commandcode.ai` | `GET` 顺序请求 `/alpha/whoami`、`/alpha/billing/credits`、`/alpha/billing/subscriptions`、`/alpha/usage/summary` | 有滚动窗口限制时显示 5小时/7天,月度始终显示;只展示套餐额度 |
| `openkodo` | `https://api.openkodo.ai` | `GET /api/plugin/usage` | 5小时/7天/月度进度条;只展示套餐占比,无钱包余额 |
| `newapi` | 需填写站点地址 | `GET {站点}/api/usage/token`;完整地址可填 `/api/user/self` | quota/500000 换算 USD;`/api/user/self` 以 `quota` 为剩余、`used_quota` 为已用,合计还原总额 |
| `custom` | 需填写完整 URL | 任意 HTTP 端点 | 按 extract 规则提取 |

除火山方舟外,预设类型均可用「API 地址」覆盖默认(如中转站),有两种写法:只填域名(可省略协议,按 https;可带根斜杠)覆盖默认主机、接口路径保持平台定义;带路径(或查询)时视为完整请求地址,不再拼接平台路径。普通 API Key 平台按平台要求以 `Authorization: Bearer <key>`(智谱为裸 key)发送。任意账号均可填写「额外请求头」(JSON 对象),随查询请求一并发送,同名(不区分大小写)覆盖平台默认头,适合反代/中转站要求的特殊头;请求头值仅存本机,接口回显脱敏。火山方舟使用 AccessKey ID/Secret 签名控制面请求,控制面固定为 `https://open.volcengineapi.com/`,不支持中转站;账号的「API 地址」仅用于识别套餐与区域:路径 `/api/coding` 查 Coding Plan(默认),`/api/plan` 查 Agent Plan,不含这两个路径时查询报错,区域按该地址的域名读取。Command Code 使用控制面根地址,带路径仍作为控制面根地址拼接各接口(填成推理用的 `/provider` 或 `/provider/v1` 时会自动去掉该后缀),不做完整请求地址覆盖。

账号的「换算汇率」「换算符号」用于非惯用计费单位:余额金额乘以汇率,并把币种标识替换为符号或代码(如汇率 `7.2`、`0.0001`,符号 `¥`);汇率支持小数,可用点或逗号作小数点,留空为 1;符号留空沿用上游币种。换算只作用于余额类读数,额度窗口不变;余额阈值/斜率阈值按换算后的金额填写。换算配置变化时清空该账号的旧读数、通知沿触发状态与余额历史,避免新旧单位混进同一趋势。

套餐 Key 口径:OpenCode 只有 Go 订阅提供用量查询接口,按量版不支持;ZenMux 要填管理 API Key(Management Key),不是推理 Key;小米 MiMo 要填 Token Plan Key(`tp-…`),按量付费 Key 不适用;Ollama Cloud 只展示套餐内额度,不包含另购余额;OpenKodo 需有有效套餐,只有钱包余额的账号接口不返回余额;Command Code 填控制面 API Key;火山方舟要填账号的 AccessKey ID + AccessKey Secret(具备 Ark 用量查询 OpenAPI 权限),不是推理 API Key,表单会显示两个独立字段。

## 读数展示

- 面板顶部总览条:账号状态(正常/失败/未查询)、按币种余额合计(优先 `remaining`,缺省用 `total`)、全局最高额度占用、最近查询时间(成功与失败尝试均计)
- 多币种账号:读数条目按归一币种固定排序,不受上游返回顺序影响;历史、预测、趋势图均按币种独立计算与展示。当前可用余额为 0 的币种不在卡片余额行中展示;顶部余额合计按币种求和后省略合计为 0 的币种。历史点全为 0(无有效非 0 值)的余额趋势图不展示,历史含非 0 值的余额趋势仍保留;当前可用余额为 0 且历史无非 0 值的币种不输出余额预测提示,当前为 0 但历史含非 0 值时仍保留趋势与预测提示(如“余额已耗尽”)。过滤仅影响上述展示,余额预测计算、历史采集与通知不变
- 额度窗口(5小时/7天/月度/本期)渲染为进度条,绿/橙/红三档(70%/90% 阈值),右侧直接显示百分比与重置剩余时间(随数据刷新更新);余额账户有已用/总额时同样渲染进度条,并在进度条行右侧显示可用余额
- 余额主文案按口径收敛:可用金额与总额相等(充值型余额,如 DeepSeek 的 `total_balance`)时只显示“余额 X”,两者不同(OpenRouter 式额度)才显示“余 X / 总 Y”;无进度条的余额行不套读数行网格,金额单行不折行
- 鼠标悬停读数行显示明细:余/总额、已用、赠送、充值、重置时间、账户可用性
- 卡片头部:状态点 + 账号名 + 平台类型徽章 + 套餐档位徽章(智谱 `data.level` / Kimi membership / ZenMux `plan.tier`),更新时间以相对时间展示(悬浮显示完整时间;查询失败显示“查询”而非“更新”)
- 账号排序:卡片头部拖拽手柄拖动整卡,按指针位于目标卡上/下半区插到其前/后,放开即保存;手柄聚焦后可用上下方向键逐位移动。顺序即 `accounts.json` 账号数组序,走既有账号保存链路与修订号乐观锁;编辑账号保存后保持原位(不移动到末尾),新增账号追加到末尾;仅一个账号时不显示手柄
- 额度预测常显在卡片读数下方,按窗口分行:当前窗口内至少 2 个采样点、观测跨度 ≥1 小时、有重置时间,且窗口利用率斜率 >0.05 个百分点/小时时给出“按当前速率约 N 后触顶”;按斜率会在重置前触顶的窗口高亮为预警态。采样不足或斜率不足时不显示(不输出“安全”结论)
- 余额预测按币种显示实际观测跨度。近一周只是取数范围，卡片上的时间是首尾有效采样点的间距，不代表期间持续有数据。日均消耗按相邻采样的累计下降除以实际跨度估算；余额回升不抵扣已观察到的消耗，净增加会单独说明。采样较短时，短时高峰也会被折算成日耗，不能当作整周平均或账单。
- 可用时长按当前可用余额（`remaining` 缺失时取 `total`）除以估算日耗推算；金额缺失不估时长，余额耗尽会提示，当前与历史均为零的币种不显示预测。观测不足时不预测，余额不动、只有回升或消耗过小时不外推耗尽时间。跨历史聚合桶时会排除均值计算的浮点尾差，不按展示小数位抹去实际的小额变化。

## 定期查询与趋势(v2)

- 定期查询:时间驱动调度——全账号统一每 10 分钟查询一次(余额阈值等通知最长延迟约 10 分钟);上次尝试查询时刻随配置持久化,宿主重启后调度无缝衔接。定时轮询为软依赖:宿主 timer 服务不可用时仅停用自动轮询,面板显示降级提示,手动查询与全部配置能力不受影响
- 失败退避:单账号失败按指数退避(基期 = 统一查询间隔,×2 封顶 8 倍),成功即恢复。退避与到点判定独立叠加,二者皆过才发起查询。面板打开触发的自动查询同样受退避约束,手动刷新不受限
- 历史快照:按序列分档落盘 `history.json`(5 小时滚动 → 10 分钟粒度留 7 天;7 天额度 → 小时粒度留 30 天;各币种余额 → 序列声明档位仍为 `1h`,最近 24 小时原始点按 10 分钟粒度完整保留,每次成功写入快照时对超过 24 小时的点按小时桶取样本数加权均值聚合为汇总节点并删除被替代的原始中间点,汇总节点携带样本数 `n` 以支持部分小时桶后续合并,整体留 30 天;最近 24 小时窗口内旧数据已有小时点原样保留、缺失的 10 分钟采样不补造,跨窗后旧小时点按单样本参与聚合),余额按 `balance:<币种>` 独立成序列、同币种求和;档内去重,超期修剪,硬点数上限兜底;旧版无币种 `:balance` 混合序列在载入时丢弃并由下次落盘清除。删除账号时其历史序列同步清理,历史写盘失败不静默(响应带 `historyWarning` 并在宿主日志留痕,面板提示「已保存但历史清理失败」)。落盘走「临时文件 + rename」,写满或中断时旧 `history.json` 保持完整;并发 `ensure` 共享同一次读盘,第二个调用不会拿到读盘前的空表(否则会把空表写回覆盖历史)
- 趋势视图:仅鼠标悬停读数区(余额/额度行)展开趋势弹层,悬停标题、操作区与拖拽手柄不触发,避免遮挡拖动;无卡片内焦点时,指针离开读数区、弹层或卡片后延迟隐藏,期间移入弹层可操作;拖动排序开始时隐藏且拖动期间不触发;键盘 Tab 聚焦卡片内控件(`:focus-visible`)同样展开,焦点留在卡片控件或弹层内时保持可见。按已有序列(5小时/7天/各币种余额)分别成图;弹层顶部时间范围按各序列留存期求交集(如同时有 5 小时与 7 天序列时提供 24 小时 / 7 天),默认最短范围;余额图标题带币种,卡片与弹层之间的间隙可悬停通过不会闪退,弹层展开时按 `overflow` 非 `visible` 的滚动/裁剪祖先与视口的纵向可见余量上下翻转,空间不足时内部滚动;标题行显示最新值与区间变化,其下显示最高/最低/均值(等间隔采样保持样本算术均值,非等间隔按采样时间梯形加权,时间缺失、首尾时间相同或时间非单调时回落样本算术均值;变化量模式均值为显示差值的算术均值)/阈值;图表带整齐 Y 轴刻度、最多五个按真实采样时间等分的 X 轴时间刻度(横轴按采样时间线性映射,混合精度序列不因点数密度扭曲比例)、悬停/键盘游标与精确提示(聚焦后左右方向键/Home/End 跳转,Escape 退出);余额单位由序列键币种推导,额度窗口单位由当前读数推导(接口给出 `remaining`+`limit` 时为剩余计数,否则为利用率百分比);通知开启时,阈值按金额/利用率/剩余计数标注为虚线,超出纵轴范围时只保留文字提示;绝对值 / 变化量双视角,变化量按相邻采样点差值绘制,不按采样间隔归一,悬停提示展示采样间隔
- 窗口平均用量:趋势图标题行显示「最近 N 个窗口平均用量 X%」。以当前时刻为右边界按固定时长切片(5 小时 / 7 天),每个窗口取段内最高利用率作为该窗口用量,仅统计最高用量超过 10% 的窗口;5 小时窗取最近 10 个,7 天窗统计全部历史窗口。窗口按固定边界划分,故与重置卡的实际位置无关——重置卡会让真实周期边界漂移,按固定切片取峰值是唯一不依赖该推断的口径
- 详情对话框:复用当前序列可选的时间范围并额外提供全部,范围切换与弹层独立;所选范围至少 2 个采样点才显示最新/均值/最低/最高/总变化与变化率(百分比序列不显示变化率)摘要,摘要均值始终按绝对值序列口径计算(等间隔保持样本算术均值,非等间隔按采样时间梯形加权),不随图表切到变化量模式改变,无采样点时不显示摘要且不可导出 CSV;有数据时提供较前值明细表与 CSV 导出
- 历史文件解析失败时自动备份为 `history.json.bak` 并暂停写入(防空数据覆盖);形状校验包含「序列档位必须与键后缀一致」(`:5h`→10m,`:7d`/`:balance:<币种>`→1h),声明漂移或残缺键同样按损坏处理;汇总节点样本数 `n` 若存在必须为安全正整数;`history.json` 被移除或恢复为可解析内容后自动恢复写入,`.bak` 是损坏前的最后数据,删除前请确认不再需要。`accounts.json` 同构守卫:损坏或形状不符时备份为 `accounts.json.bak` 并拒绝一切写入(防账号 Key 被空配置覆盖);只有原路径重新出现可解析的 `accounts.json` 才解除(备份移走本身不算恢复),损坏期间所有保存/删除请求返回 400

## 通知(v3)

刷新(自动轮询与手动查询)本身不是通知类型,而是评估时机:每次查询成功后评估读数,**越过逻辑点(阈值穿越 / 变化速率越阈 / 窗口重置)才触发一个事件**,通知关闭时评估短路零成本。

### 通知类型与沿触发

| 类型 | 触发逻辑点 | 防抖 |
| --- | --- | --- |
| 用量阈值 | 窗口利用率上穿阈值(全局默认 90%,账号可覆盖) | 沿触发:触发一次即解除武装,窗口重置后恢复 |
| 余额阈值 | 各币种可用余额独立下穿阈值(数值即启用,留空不评估;口径 remaining 优先、缺失回落 total,同币种求和) | 沿触发:该币种充值回升到阈值上方后恢复武装 |
| 用量斜率 | 额度窗口利用率按实际采样跨度折算到 10 分钟 / 1 小时的平均升幅超过阈值(两个周期各自独立;全局可配、账号可覆盖) | 沿触发:该窗口该周期超阈触发一次,速率回落到阈值及以下重新武装;窗口重置清空样本并重新武装 |
| 余额斜率 | 各币种可用余额按实际采样跨度折算到 10 分钟 / 1 小时的平均降幅超过阈值(两个周期与币种各自独立;口径同余额阈值) | 沿触发:该币种该周期超阈触发一次,降幅回落到阈值及以下重新武装(充值回升同样重新武装) |
| 窗口重置 | 额度窗口 `resetsAt` 轮转(5小时/7天等) | 每窗口生命周期一次,内容为上一窗口峰值利用率 |

沿触发状态与窗口峰值基线随账号持久化在 `accounts.json`,宿主重启不重发。
余额武装态按币种持久化;旧版本的单一布尔武装态不迁移,升级后首次刷新按当前币种重新评估,低于阈值的币种可能重发一次通知。
斜率采样与武装位同样随账号状态持久化,不读取历史序列:取不晚于「评估时刻 - 周期」的最近样本作基线,变化量按实际采样跨度归一化到周期;无基线或基线早于目标时刻超过一次轮询间隔视为采样不足,该周期不评估。变化量取整后参与比较与展示;额度窗口轮转时清空该窗口样本,不跨窗口比较。

### 规则模型

- 全局规则(host settings `usage-panel` 命名空间的 `notify` 键,面板与 settings.yaml 等价,热生效):

```yaml
usage-panel:
  notify:
    enabled: false                # 总开关,默认关闭
    quotaThresholdPct: 90         # 用量窗口阈值百分比,(0,100]
    balanceThreshold: null        # 余额阈值,null 为不启用
    quotaSlope10mPct: null        # 10 分钟用量上升阈值(百分点),null 不启用
    quotaSlope1hPct: null         # 1 小时用量上升阈值(百分点),null 不启用
    balanceSlope10m: null         # 10 分钟余额下降阈值(币种金额),null 不启用
    balanceSlope1h: null          # 1 小时余额下降阈值(币种金额),null 不启用
    resetNotice: true             # 窗口重置时通知上一窗口峰值
    toast: true                   # 页内 toast 通道
    webhookUrl: ''                # webhook 目标 URL,空串禁用;面板只回显是否已配置,输入框留空表示保持现值(清除走显式「清除」)
    imTargets: []                 # dsh-im 投递目标 [{botId, targetId}]
```

- 账号覆盖:账号表单「通知规则覆盖」折叠区,含 `quotaThresholdPct` / `balanceThreshold` / `quotaSlope10mPct` / `quotaSlope1hPct` / `balanceSlope10m` / `balanceSlope1h` / `resetNotice`,**字段级合并**:字段留空(未发送)继承全局;显式 `null` 表示该账号关闭该项检查(`quotaThresholdPct` / `balanceThreshold` 与四档斜率字段一致,与全局 `balanceThreshold: null` 不启用同义);通道配置全局统一。
- 全局规则卡新增「变化告警」分区,四档斜率阈值均须为有限正数或留空;输入框为空表示不改,「清除变化阈值」一次置空四档。

### 通知通道

- webhook:host 直发(Slack-compatible `{text}` + 结构化字段),超时 10 秒不重试,fire-and-forget;地址须为不含 userinfo 的 http(s) URL,面板「保存并测试」返回真实投递结果(失败明细已遮住地址中的凭据)
- dsh-im:安装 [@xmanrui/dsh-im](https://www.npmjs.com/package/@xmanrui/dsh-im) 后自动启用,面板粘贴 Bot ID 加载其已保存投递目标目录,勾选即自动保存;支持绑定多个 bot,已绑 bot 以标签展示,点标签加载该 bot 目录,× 一键取消注册(移除该 bot 全部目标);触发逻辑与 webhook 完全一致(fire-and-forget 不重试);目标的新建与平台测试仍在 dsh-im 设置页完成,此处仅选择;「测试 IM」逐目标返回真实结果
- 页内 toast:host 内存投影(环形 20 条 / 60 秒过期,version 单调递增),浏览器订阅公共依赖 `@mzzsfy/dsh-common-tools` 的 WS 总线 `@mzzsfy/dsh-usage-panel` 插件通道,首连、重连与变更时拉取快照,经其 toast 展示(语义与 turn-notify 同构);同源窗口通过 IndexedDB 事务认领同一事件,提交后仅认领成功的窗口呈现;认领记录自认领起按浏览器本地时间保留 90 秒（60 秒投影窗口 + 30 秒请求消费窗口）,不按单窗旧快照删除。快照请求及后续认领共用超时信号,不比较宿主与浏览器时钟。IndexedDB 不可用时控制台通告降级,仅保证本窗口去重。公共依赖由本包 `cordis.patch.yml` 自带的装载行 `usage-panel-dsh-common-tools` 引入(依赖 `^0.5.0`),为总线订阅的硬依赖;多个消费插件的装载行由宿主按包名合并成一份 client 模块。host/client 在 `apply(ctx)` 调用 `setupCommonTools(ctx)`,通道身份来自 `ctx.fiber.entry.options.name` 的完整 npm 包名;client 各实例退出时释放自己的订阅，同一 factory 的存活实例接管一次共享通知工作，最后实例退出才中止共享快照；跨 factory HMR 清理旧代

### 通知接口

- `GET /api/usage-panel/notifications`:通知投影即时全量快照,响应 `{units, version}`;变更通知由公共 WS 总线插件空间推送
- `GET|POST /api/usage-panel/notify-config`:全局通知规则;`webhookConfigured` 布尔回显是否已配置,地址明文不回传(修改需重新输入,清除走显式空串写入)
- `POST /api/usage-panel/test-webhook` / `POST /api/usage-panel/test-im`:测试投递,返回真实结果
- `GET /api/usage-panel/im-targets?botId=`:列出 dsh-im 该 bot 已保存投递目标

全部路由统一经共享 `withRouteGate`(注册处下沉):宿主闸门(`ctx.bail(ctx.webServer, 'webserver/authorize', WebAuthRequest, 'required')`;`ctx.bail` 缺失的精简上下文放行,`allow` 须携带存活 peer——缺失 503、peer 信号已中止 401,`deny` 按其 4xx/5xx 状态码回纯文本——401 `unauthorized` / 503 `service unavailable` / 其余 `forbidden`,非法状态码收敛 403,闸门抛错按拒绝处理)+ 写路由守卫——同源比对 Origin↔Host(大小写不敏感)与 content-type 媒体类型精确匹配 `application/json`(允许 charset,`text/plain; application/json` 之类子串伪装 400),阻断跨站 drive-by 改写账号配置(含注入指向攻击者端点的账号)、通知配置或借测试通道外发;宿主闸门拒绝回纯文本,写路由守卫拒绝回共享信封 `{ error }`(跨源 403 / 非 JSON 400);通过写守卫后读体超限由 readBody 抛出、guardedRoute 捕获回 413(同为 `{ error }` 信封);业务错误仍为 `{ error }` 业务文案;方法不在当前端点允许集合内(含只读端点 POST、POST-only 端点 GET)回 405——跨源写先 403、非 JSON 先 400,不会被 405 掩盖;已知边界同 turn-notify:同源守卫不防 DNS rebinding,该暴露面属 host webserver 全部 /api 路由的存量问题,应在 host 层统一解决。

## custom 提取规则

`extract` 是 JSON 对象,`remaining` 必填;读数按余额(balance)形态呈现并参与余额阈值/余额斜率通知与余额历史序列。取值支持四种形式:

- 点路径字符串:`"data.total_available"`
- 数字常量:`42`
- 运算对象:`{"op": "add" | "subtract", "paths": ["a.b", "c"]}`、`{"op": "divide", "path": "a.b", "by": 500000}`
- 混合:`maxBudget` / `spend` 可选,`unit` 指定币种(默认 USD)

数值提取为严格模式:空串/null/布尔/千分位字符串均视为提取失败,不会伪造成 0。

custom 端点支持自定义请求方法(GET/POST/PUT/DELETE/PATCH)、请求头(JSON)与请求体(非 GET 可选),并提供 NewApi 示例一键填入;自定义头之外还可叠加账号级「额外请求头」,同名覆盖。custom 读数同样参与账号「换算汇率」「换算符号」换算。

## 架构与依赖

- Host 半区(`src/index.js`):Node ESM,`fetch` 直连平台 API(超时 20s),通过 `webServer` 服务暴露 `/api/usage-panel/*` 路由(accounts / query / history / settings / notifications / revision / notify-config / test-webhook / test-im / im-targets);需要 DSH 提供 `webServer` 服务与 `settings` 服务(通知规则持久化);`timer` 服务(定期轮询)为软依赖,缺失时仅停用自动轮询
- Client 半区(`src/client.js`):DSH client-modules 自注册格式(`__ModuleLoader__.load`),注册 `settings.section` 槽位;需要 `slots` 服务与 `react` 18;公共依赖 `@mzzsfy/dsh-common-tools`(依赖 `^0.5.0`,装载行 `usage-panel-dsh-common-tools` 随本包自带)的 WS 总线与 toast 均为硬消费
- 纯逻辑层(`src/parsers.mjs` / `src/volcengine.mjs` / `src/poller.mjs` / `src/history.mjs` / `src/historyStore.mjs` / `src/notify.mjs` / `src/currency.mjs`):无 IO 数据变换,`npm test` 覆盖解析、火山方舟套餐/区域识别与签名、时间驱动调度与退避、快照留存与余额混合精度聚合、持久化守卫与规则合并 / 沿触发评估 / 斜率采样与周期折算 / 投影认领 / 配置校验;币种归一为序列键 / 通知状态 / 展示的统一口径;趋势图 SVG 点位算法内联于 client.js(唯一实现),client LOGIC 段(趋势几何/单位/总览/预测/倒计时/CSV)由 `test/client-trend.test.mjs` 覆盖

## 安全提示

账号 Key 以明文保存在 `~/.dsh/dsh-usage-panel/accounts.json`,火山方舟的 AccessKey Secret 也以 `apiSecret` 字段明文存入同一文件,注意不要分享该文件;Key/Secret 只存在与使用于宿主进程,接口响应不回传 Key/Secret(仅带 `hasKey`/`hasSecret` 标志,`apiSecret` 恒为空串)。同一平台内保存时留空表示保持不变;切换平台后旧平台凭据不沿用,目标平台需要 Key/Secret 时必须重填(旧 Secret 随切离清空)。要移除已保存的 Secret 请切换平台或删除账号,仅留空不会清除。`baseUrl` 与 `custom.url` 的敏感查询参数及 userinfo(用户名/密码任一非空即视为凭据,`https://token:@host` 的 token 在用户名位)、自定义头/体与 `last.error` 上游错误体同样在响应侧脱敏。自定义头值、自定义体与上游错误体一律按凭据面处理:头值全部置占位;体字段名不可信(`access_key`/`auth`/`pin` 等命名各异,白名单拦不住),JSON 体内所有非空字符串值都置占位、数值与布尔结构保留,非 JSON 体整体占位;体值同时进 `last.error` 的脱敏集合,上游把请求原样写进错误体时不会漏;回存时脱敏占位按旧账号对称还原,无法还原的占位拒绝落盘。保存入口只接受可解析的 http(s) 绝对地址,非法 URL(如 `https://user:pass@` 这种缺主机名的串)直接 400 且错误信息不回显原值;历史遗留的非法 URL 无法按分量脱敏,响应整体置 `[已隐藏]`,`last.error` 里的同串凭据按文本形态遮住,用户需重新填写地址才能保存。webhook 地址不接受 userinfo,接口只回显是否已配置,投递失败明细同样先遮住目标地址的 userinfo 再回给面板。路由访问控制由 DSH web 鉴权层统一负责。

## 已知取舍

- spark / feebar 视图组件的前端渲染逻辑以内联方式维护,未做 host/client 双端 parity 测试,属已知技术债务(点位算法纯客户端消费,单一实现无漂移面)
- 早期版本允许无 `id` 的账号(落盘时按索引一次性补齐);当前前端保存时总携带 `id`,不再做旧数据特判
- 账号卡片渲染未做 memo 化、趋势浮层常挂载:数据规模受账号上限(20)与历史留存点数钳制,未做规模性能测量,后置观察
- OpenCode Go 月度、Ollama Cloud 月度、小米 MiMo 本期等非 5 小时/7 天窗口只展示当前读数,不参与历史趋势与窗口均值;其余 5 小时/7 天窗口保持既有趋势能力

## 开发安装(仓库工作副本直挂,不经 npm 发布)

```sh
node scripts/dev-link.mjs dsh-usage-panel   # 仓库根执行:归一 profile 依赖行 + 挂 junction
```

工作副本以 junction 挂进 profile,改代码保存即热重载(host 半区)或刷新页面生效(client 半区),无需发版;规约与全仓归一见仓库根 `node scripts/dev-link.mjs all`。

## 界面自测(独立渲染宿主)

安装仓库根开发依赖后，在包目录执行。夹具在内存中打包，不依赖其他插件的安装目录。

自动化测试默认使用系统 Chrome。没有 Chrome 时，在仓库根执行 `npx playwright install chromium`，并为测试进程设置 `PLAYWRIGHT_BROWSER_CHANNEL=chromium`。

```sh
npm run test:e2e
```

手动预览只启动本地渲染服务，用浏览器打开输出的地址：

```sh
node test/visual-host.mjs --port 0 --fixture quota --width 760
```

最小宿主桩加载真实的 `src/client.js` 并渲染真实面板组件,自带样式原样生效、不复制任何 CSS 副本;stdout 打印实际端口,浏览器打开即可观察读数行四列对齐、窗口均值与预测行的实际表现。夹具(`quota` / `balance` / `plan`,`plan` 展示 OpenCode Go 的三窗口读数)在进程内按当前时刻生成,不读写任何数据目录。

## dsh 版本兼容

按仓库动态窗口验证(scripts/compat/window.mjs),不预置任何固定版本槽:主测 = 渠道 dist-tag 最新 rc,完全适配口径;基线 = npm latest,不崩溃底线口径;主测与基线同版时收敛单槽。兼容面以窗口实测为准,不逐版本承诺。逐轮实测结论见 `docs/兼容性测试/逐包测试进度.md`(本地维护,不入库)与本包 `兼容性测试.md`。
