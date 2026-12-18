# 模型指纹检测 BDD

状态：已实施（Host 装饰器被动观测 + 设置页模型卡识别入口 + 识别路由）。验证以单元测试与隔离宿主 echo-upstream 为据，不代表真实上游路由策略或模型身份判定。

## 目标

- 在 gateway 现有装饰器上叠加被动指纹观测：对经过官方 adapter 的每次流式响应零额外请求地提取指纹，不消费、不改写、不改变流语义。
- 在「设置 → 模型」的 provider 编辑卡操作行（「取消」「保存」左侧）提供「指纹检测」按钮；宿主官方操作行没有扩展点，按钮由客户端 MutationObserver 补插，浮层经宿主 keyed slot `settings.models.provider-card`（key = `llm-pi-ai`）承载。点击后对勾选的模型发起模型识别，就地展示挑战提示词、实时输出与评分。
- 识别是真实计费调用：只在显式点击时触发，不自动轮询、不后台采集。
- 结论只作证据展示：排名不是模型身份证明，`system_fingerprint`、响应 ID、usage 形状都可能被网关伪造或缺失。

## 场景

### 被动观测不改动流

- **Given** 官方 adapter 已授权、owner 活跃，请求经过被装饰的 `Models.streamSimple`
- **When** 调用方消费该异步流
- **Then** 每个 chunk 原样返回，内容与顺序不变
- **And** 流终止后按 `provider/model` 记录一条观测（响应 model 回显、响应 ID 家族、`usage` 字段键集合、`system_fingerprint`、停止原因、chunk 统计）
- **And** 观测只落内存（每 route 最近 `OBSERVATION_LIMIT` 条），不写文件

### 响应 model 回显不一致

- **Given** 请求 model 为 `gpt-4o`，响应 `model` 字段回显 `gpt-4o-mini`
- **When** 被动观测汇总该响应
- **Then** 摘要 `mismatch` 为真，界面按告警样式展示回显值与不一致标记
- **And** 该标记只作告警，不用于单独定案

### 模型识别

- **Given** 浮层里某个模型的「识别」被点击
- **When** 前端 POST `/api/dsh-llm-pi-gateway/fingerprint/identify`（JSON，body 含 `provider`、`model`）
- **Then** 后端用 `lmfpd-sdk` 生成 3 条随机整数挑战，经宿主 `llm.prepareCall` 逐条发问（`max_tokens=1024`、`temperature=0`、`reasoningEffort=off`）
- **And** 点击「识别」的瞬间上一轮结果区整体清空：旧结果卡、旧提示词、旧展开状态都不残留，只显示本次目标的挑战框；其他模型的「上次识别」历史仍保留在列表列
- **And** 三条挑战并行发出，`stream: true` 时按 SSE 推出 `start`/`challenge`/`request`/`delta`/`reasoning`/`sample`/`result`/`done` 事件
- **And** 每个挑战框可展开查看请求参数（`max_tokens`/`temperature`/`reasoning_effort`、消息原文）与模型思考片段，用于核对「是否真的关闭了思考」
- **And** 浮层可勾选多个模型（`targets` 数组），各模型的挑战并行运行与独立成卡；浮层只列打开它的 provider 卡对应的模型
- **And** 收集回答文本交给参考库检测参数离线评分，返回 `decision`、`predictionName`、前三名候选与证据说明
- **And** 有效样本不足 3 条时 `decision` 为 `partial`（仅排名，无置信度），无整数回答时为 `unscorable`
- **And** 结果区展示「最像」模型、前三名（家族与概率）、样本有效条数与参考库构建时间；每模型 3 个挑战框展示提示词与实时输出；排名是参考库内的封闭集合排序，不是身份证明

### 识别耗时与吞吐

- **Given** 某个模型开始识别
- **When** 挑战流式返回
- **Then** 服务端以发问时刻为起点、首个非空输出片段到达时刻计算该样本的首字延迟 `ttftMs`，以流末时刻计算总耗时 `elapsedMs`
- **And** 平均吞吐 `speed` = 上游 `usage.outputTokens` ÷ (总耗时 − 首字延迟)，保留两位小数；没有 `usage`、输出 token 为 0 或输出阶段耗时为 0 时 `speed` 为 `null`，界面显示「—」而不是 0
- **And** 整条流没有任何输出片段时 `ttftMs` 为 `null`，不参与平均；三条样本的 `ttftMs` 与 `speed` 各取有值样本的算术平均写入结果 `ttftMs`/`speed`
- **And** 结果卡显示「首字延迟 Xms · 平均吞吐 Y tok/s」，每个挑战框显示该样本的「首字 … · 吞吐 …」；原始 `usage`/时间戳不随结果下发到界面以外的持久化

### 识别历史持久化

- **Given** 宿主提供 `storageDomain`（`inject` 声明，`dsh-base` 自带 `storage-domain` + `storage-json`）
- **When** 识别完成或失败，前端 POST `/api/dsh-llm-pi-gateway/fingerprint/history`（JSON，body 含 `summaries` 数组）
- **Then** 摘要（`key`/`failed`/`verdict`/`at`）写入宿主存储域 `llm_pi_gateway_fingerprint` 的 `summaries` 表，落盘在 `$DSH_HOME/storages/llm_pi_gateway_fingerprint.json`
- **And** 前端不写浏览器 `localStorage`；打开浮层时从 `/api/dsh-llm-pi-gateway/fingerprint` 快照的 `history` 字段读取，刷新页面或重启宿主后「上次识别」列仍在
- **And** 每个 model 一行摘要，增量写入不覆盖其他模型；`key` 缺失的摘要在路由层 400 拒绝
- **And** 存储域打开失败或缺失时降级为空表（装饰器照常工作，写操作返回 502），不崩溃

### 参考库更新

- **Given** 浮层顶部点击「更新参考库」
- **When** 前端 POST `/api/dsh-llm-pi-gateway/fingerprint/refresh`
- **Then** 后端删除本地检测参数缓存并重新加载，返回新的 `builtAt`
- **And** 新模型入库到参考库后无需升级插件；SDK 也按 `REFRESH_TTL_SECONDS` 后台检查更新

### 路由闸门

- **Given** 宿主 `connection` 服务存在
- **When** 请求到达指纹快照或识别路由
- **Then** 先回问宿主闸门，拒绝值按 401/403 原样结束；服务缺失（非 web 传输）时放行
- **And** 写方法（POST/PUT/PATCH/DELETE）另加同源与 JSON content-type 校验，不新增自有认证层

### 设置页入口

- **Given** 设置页打开某个 provider 的编辑卡（操作行显示「取消」「保存」）
- **When** 卡片渲染完成
- **Then** 操作行在「取消」前出现「指纹检测」按钮，点击打开浮层列出可检测模型并展示识别结果
- **And** 按钮带 `data-dsh-llm-pi-gateway-fingerprint` 标记，重复扫描不重复插入；卸载时移除全部注入节点
- **And** 宿主没有该操作行结构或 `slots` 服务缺席时静默缺席，不阻塞页面

### 模型列表搜索

- **Given** 某个 provider 有大量模型（数百个）
- **When** 浮层打开
- **Then** 模型表列出该 provider 全部模型（不截断前 8 个），每行可勾选与「识别」
- **And** 列表上方有搜索框（`type="search"`、`aria-label="搜索模型"`），输入按模型 id 子串过滤（去首尾空白、大小写不敏感），计数显示 `匹配数/总数`
- **And** 无匹配时显示「没有匹配「<query>」的模型」，不渲染空表
- **And** 全选只作用于当前过滤后可见的行；已勾选的模型键（`provider/model`）跨过滤保留，不清空

### 关闭与卸载

- **Given** gateway dispose 或宿主无 `webServer`
- **When** 再次请求指纹路由或发起真实请求
- **Then** 识别路由已注销，被动观测随 owner 失活停止，真实请求不被观测器影响

## 非目标

- 不实现「判定这是哪个模型」的闭集排名，不做自报身份/人格探针。
- 不自动建立官方基线，不做跨端点相似度学习。
- 不改动官方 `llm-pi-ai` 行、provider、设置节或模型发现。
