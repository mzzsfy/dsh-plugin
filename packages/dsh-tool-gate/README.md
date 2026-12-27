# 工具懒加载（dsh-tool-gate）

按需加载工具说明，**节省输入 token**。比如你只想让 AI 改个文件，读写工具的说明就够了。在支持按需加载或折叠的模型连接上，AI 不必每次都读一遍浏览器、定时任务等工具的完整说明，用到时再查。

## 怎么用

打开 **设置 → 工具懒加载 → 工具说明预载**。选择只影响 AI 何时看到说明，**不改变调用权限**。这里汇总各会话已注册的工具，实际能用哪些由宿主和当前会话的预设决定。宿主已经禁用的工具，即使选中也不能调用。

- **经常用的工具**：选中后，AI 一开始就能看到获准工具的用法和参数。
- **偶尔用的工具**：关掉该工具的开关即可。AI 仍能在需要时查用法并调用。选择会自动保存。点工具名可以查看说明和参数。
- **恢复原来的加载方式**：关闭「启用工具懒加载」。下次开启时会沿用已选的名单。

如果模型接口支持按需加载，默认设置就够了。如果接口不支持，但你通过官方 `llm-pi-ai` 连接，可以打开「降级折叠」（默认开启）。这样 AI 先看到未选工具的简短说明，需要时再用 `tool_search` 查完整用法。两种方式都未生效时，模型仍会收到完整说明。

计数只含可选工具。常驻查询入口锁定，暂未注册的名字保留原选择，不计入可选数。读取失败可重试；保存未确认时，页面显示上次确认的值，刷新核对后再操作。原有配置键 `allowlist` 不变，下文的「白名单」仅指说明预载名单。

## 预览

![设置页](https://raw.githubusercontent.com/mzzsfy/dsh-plugin/main/assets/screenshots/dsh-tool-gate/settings.png)

## 机制

- **声明式收敛**:白名单是全系统工具 defer 态的唯一事实源——白名单内清标
  (覆盖插件作者自带声明),白名单外打标;每次收敛只动与目标态有差异的名。
  打标落在 definition:0.2.2 起层条目为 registration 包装
  (`{ definition, when }`,投影读 `registration.definition`);更早代际条目是
  裸 definition(投影读 `definition.deferLoading`)。读取先解包,写入目标恒为
  definition,两形态同一条收敛路径。
- **原生链路零干预**:支持 `defer_loading` 的路由(DeepSeek Messages 端)上,
  搜索、激活、会话投影(tool-addition/tool-removal)全部由宿主承担。
- **降级折叠**:第三方路由(无 defer_loading 能力,宿主剥标全量注入)在官方
  llm-pi-ai adapter 的请求缝上把 deferred 工具折叠为占位(name 保留 +
  占位引导 description + 参数骨架——键名/类型/required,深剥 description,
  白名单工具原样;provider 按请求 tools 集合校验 tool call 名与参数 schema,
  占位保住生成端名字与参数可见性:剔除会让调用意图被收敛到语义最近的白
  名单工具,空 schema 会让模型发空参数,均真机实证);模型经 `tool_search`
  检索完整定义后以正确名字与参数调用(宿主按名执行 registry 完整定义)。
  capable 路由(请求带 defer 标)与 deepseek 原生 adapter 一律透传。
- **会话隔离检索**:`tool_search` 只搜索调用方本步可见工具,继承、限制、同名
  覆盖与条件注册由宿主解析。0.3 模型步内只查当前代理 `toolStep.declarations`
  中仍由宿主解析为同一条目的工具；没有模型步时读取当前根的声明。0.2.2 的
  模型步使用 `tools.definitions(scope, toolSet)`，更早代际读取注册视图。
  无 agent 的调用只搜索全局层。搜索只返回定义文本,不注册工具、不修改
  白名单或任何会话的加载态。
- **原状还原**:收敛改动以 undo journal 按 definition 记录原状,行禁用/卸载
  按 journal 逐条还原,系统回到「没装本包」的世界(层表换代后同 definition
  重建仍可还原)。记录持 weakRef:离开注册表且无人持有的定义可被回收,同名
  换定义后旧条目不再常驻。
- **干净禁用**:层条目为未知形态(既非 registration 包装也无 name)或 tools
  缺 `register`/可见面时打日志零动作,不崩;llm 面失败只损失折叠,
  打标收敛不受影响。

## 设置页接口

HTTP 面(`/api/tool-gate/*`,GUI 数据通道):`GET /state`、
`POST /allowlist`、`POST /enabled`、`POST /collapse`。全部路由走共享
`withRouteGate`(宿主闸门 + 写方法 Origin↔Host 同源 + `application/json`
精确 content-type);写路由严格校验请求体(形态不符 400 且不落盘,不静默清空
白名单;名字 trim 后去重;超 1MB 回 413,不先毁 socket,响应真实可达)。
收敛与 `GET /state` 回读共用 `cleanAllowlist`,历史上已落盘的 `[' read ']` 也
按 `read` 命中,设置页显示与实际注入保持同一事实源。

## 配置(行条目,经 GUI 写)

| 字段 | 默认 | 说明 |
|------|------|------|
| `allowlist` | 官方核心工具集(含 `skill`)+ 平台终端工具 + 官方语义插件工具 `apply_patch`/`timeline_tasks`/`timeline_pull` | 按工具名选择哪些工具预先提供完整说明。插件提供的其余工具默认按需加载，Windows 的 `shell` 例外。 |
| `enabled` | `true` | `false` = 还原全部原状并停止打标(临时停用,不动行) |
| `collapse` | `true` | 降级折叠总开关(第三方路由请求改写) |

出厂白名单跨平台只差终端工具:Windows 为 shell-select 的 `shell` + 官方
`pwsh` 兜底(shell-select 在场时其请求缝隐藏 `pwsh`),POSIX 为官方 `bash`
(shell-select 在 POSIX 全部行停用)。`apply_patch`/`timeline_tasks`/`timeline_pull`
属官方语义插件工具,跨平台列入出厂白名单;其余第三方插件注入的工具(检索、浏览器
cdp 等)一律不在默认内,出厂即延迟加载,由用户在卡片中按需勾选。

volatile 字段热改即时收敛(`loader/volatile-update`),不重启;新工具注册/
重注册由 `tools/change` 驱动重收敛。

## 局限

- 原生 defer 收益(DeepSeek 端服务端搜索)不变;第三方路由折叠由本地
  `tool_search` 承载,模型检索定义多一轮交互属机制内成本。
- 降级折叠只 patch 官方 llm-pi-ai 行 adapter;未来出现其他无 defer 能力的
  官方 adapter 需扩 sweep 名单(settingsNs 过滤单点收敛)。
- 要禁止调用，请在宿主限制当前预设可用的工具，或禁用提供该工具的插件。不要用预载开关代替权限设置。

设计全文见 [白名单延迟加载-BDD.md](白名单延迟加载-BDD.md),兼容性见
[兼容性测试.md](兼容性测试.md)。

## dsh 版本兼容

按仓库动态窗口验证(scripts/compat/window.mjs),不预置任何固定版本槽:主测 = 渠道 dist-tag 最新 rc,完全适配口径;基线 = npm latest,不崩溃底线口径;主测与基线同版时收敛单槽。2026-12-26 实算窗口为主测 0.3.0-rc.5(full PASS;当轮登记,12-26 result 当前缺失待补证)/基线 0.3.0-rc.4(crash-only PASS);另 `DSH_COMPAT_VERSIONS=0.4.0-alpha.1` 实测 full PASS,manifest 已登记 `dsh.compatibility.dshReleases["0.4.0-alpha.1"]="compatible"`。本包声明 `dsh.hostMin = "0.2.0-rc.1"`(保留旧宿主路径,2026-12-26 裁剪未移除):支持的两种层条目形态
已在 0.2.1-rc.3(裸 definition)与 0.2.2-rc.1(registration 包装)实机对账,
两代际同一收敛/检索/还原链路。0.3.x 起宿主移除可见面 `definitions()`/`view()`,
改为 `visible(scope)` / `getAll(scope)`(模型步内 `exec.toolStep.declarations`
取代旧 `toolSet`),已在 0.3.0-rc.2 隔离宿主对账(收敛/检索恢复)。低于 hostMin 的宿主由 compat 装载层排除
(不装载);被强制加载(旧 profile 手工挂载,或宿主版本不可读时 dev-link
跳过校验)时按形态探测:裸 definition 正常生效,未知形态干净禁用(打日志、
零动作、不崩)。逐轮实测结论见
`docs/兼容性测试/逐包测试进度.md`(本地维护,不入库)与本包 `兼容性测试.md`。
