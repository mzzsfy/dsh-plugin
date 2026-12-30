# Web 认证 · @mzzsfy/dsh-web-auth

**隔离候选包，不是生产安装说明。** 不进入生产 profile，不在 3080 加载；禁止 dev-link、全量装载或发布。仅用于明确隔离、独立数据目录的 Web 宿主。原认证插件与本包互斥。验收范围见[自研计划](../../DSH%20Web%20认证自研计划.md)，结果见[兼容性测试](兼容性测试.md)。

## 认证边界

- 初始化仅允许持有本次工位一次性初始化码的操作员，不以首访或回环地址作为注册资格。账号登录适用于宿主标为 `required` 的业务，包括本机。宿主 `anonymous` 路由仍按各自策略处理；登录页、初始化、登录、最小状态端点也接受宿主来源检查。
- 原生验证器并联，单独增加 Provider 不能要求同时满足账号登录。候选包在 `webserver/authorize` 先检查账号会话：**只能拒绝，不能返回允许**。其余裁决留给宿主；自有 Provider 只为合法会话创建 Peer。组合补丁使原生 Token 行依赖 `webAuthReady`，因此不能在账号准入前激活。保持宿主自己的签发流程，不解析原生 Cookie，不改路由表。退出、过期、撤销及卸载时回收本包的 Peer 和已登记的 WS。
- **仅限回环实验。** 没有打开外网监听，不绕过宿主的通配地址限制。写操作要求 Origin 与实际监听协议、请求 Host 一致；不信任转发头，HTTPS 代理到 HTTP 回源目前不支持。移除整个组合也会删除原生行的注入约束，未证明故障和切换全过程都能阻断外部入口。不得据此切换生产。
- 入口登记默认关闭。显式启用后，仅在普通 HTTP 分发前登记主机名；它不会授予身份。按主机名而非端口计数，默认 100、范围 1–4096，容量缩减时先撤回最久未使用的自有项。新域名先发 HTTP 再建 WS。已知限制：宿主的 `connection.trustedHosts` 是非稳定可变数组，缺失或不可写时停用登记并显示原因；同一数组中同名条目被外部删除又重新加入时无法可靠识别归属。
- 原独立自动信任包没有可复用的纯登记导出，整包加载还会接管路由。因此实验模块仅实现最小登记逻辑，不装载或修改旧插件。发现独立插件时让位，移除它后需重新应用偏好。新旧组合真实共存仍需验证。穿透独立，路径模式仅限可信目标，不承诺保护直接转发的服务。

## 与原生远程连接互斥

启用本包后，请在「设置 → Web 认证」管理登录。原生「远程连接」整项停用，不会同时出现复制私密登录链接、二维码登录、设备配对或审批入口。该项的宿主端和客户端属于同一个组件，专属配对端点也不装载。保留通用连接服务、设备目录和独立的原生 Token 与 `/connect` 交换；交换成功不等于已通过账号登录。

互斥由本包组合补丁精确停用 `remote-connection` 行，不更改宿主文件或擦除原有凭据。移除整个候选组合并重新装配时，恢复宿主原有配置；单独停止认证进程或关闭自动登记不会恢复原生分区。

## 添加工作区

本包与组合补丁一起生效时，补丁停用宿主自动目录选择并显式装载浏览器目录后端；本包客户端接管工作区目录流，固定转到浏览器目录工厂，不保留本机选择器回退。即使从本机回环访问，点击“添加工作区”也打开应用内目录对话框，不调用宿主桌面的原生选择器。该约束只固定选择入口，目录权限与工作区访问范围仍由宿主既有配置决定。移除整个候选组合并重新装配时，恢复宿主原有的自动选择。

## 宿主版本适配

本包按 DSH 0.3 与 0.4 两个大版本兼容，声明范围为 `>=0.3.0-rc.1 <0.5.0-0`。0.5 尚未发布，不在声明内；实际验证版本为 0.3.0-rc.5、0.4.0-rc.1、0.4.0-rc.2。

- 关联服务：0.4 的认证服务键为 `connection:authentication`，0.3 为 `connection.authentication`。入口只注入两代都有的 `webServer` 与 `connection`，按可用服务形状选择键后在内层等待；冒号键存在时优先使用，否则回退点号，两者都不可用时告警并停止。调用处仍读取 `ctx.connection.authentication`。
- 卸载收尾：0.4 监听 `ctx.fiber.signal` 的 `abort`。0.3 的 Fiber 没有该信号，监听自身 fiber 的 `internal/status`，在 `webAuthReady` 不可见时执行同一关闭流程；普通的 effect 清理仍是兜底。
- 目录槽位：0.4 增加 `workspace.dialogs.directoryFlow`，0.3 没有。客户端仍注册四个槽位；0.3 首启只验证前三槽位的目录流，第四槽位未单独验证。
- 兼容判定使用服务形状和生命周期能力，不读取宿主版本号。权限、会话、隔离和失败关闭语义不随版本变化。
- 关联服务的选择在启动时执行一次。已核对的目标宿主都在提供 `connection` 前先提供认证关联服务；若宿主改变这一顺序，候选会告警并保持停用，不会放行。

## 隔离复跑

在仓库根执行。Node 要求与宿主一致，实测 Node 24.24、pnpm 12；另需可用的 Playwright Chromium、Chrome 或 Edge。干净工作区先在仓库根安装含开发依赖的解析桥（`npm install --legacy-peer-deps --include=dev`），无需给候选包单独装依赖。准备步骤只创建新的 `.compat/web-auth-*/dsh-host`，已存在的目录不覆盖。常规兼容运行器和 `dev-link` 不发现本包。

```sh
npm --prefix isolated/dsh-web-auth test
node --test scripts/compat/prune.test.mjs
node isolated/dsh-web-auth/test/prepare.mjs 030
node isolated/dsh-web-auth/test/prepare.mjs 040
node isolated/dsh-web-auth/test/prepare.mjs 042
node isolated/dsh-web-auth/test/e2e/run.mjs --mode A
node isolated/dsh-web-auth/test/e2e/run.mjs --mode B
node isolated/dsh-web-auth/test/e2e/run.mjs --mode C
node isolated/dsh-web-auth/test/e2e/run.mjs --mode B --host-dir .compat/web-auth-030/dsh-host
node isolated/dsh-web-auth/test/e2e/run.mjs --mode C --host-dir .compat/web-auth-030/dsh-host
node isolated/dsh-web-auth/test/e2e/run.mjs --mode B --host-dir .compat/web-auth-042/dsh-host
node isolated/dsh-web-auth/test/e2e/run.mjs --mode C --host-dir .compat/web-auth-042/dsh-host
node isolated/dsh-web-auth/test/behavior/composition.mjs
node isolated/dsh-web-auth/test/behavior/native.mjs
node isolated/dsh-web-auth/test/behavior/first-run.mjs
node isolated/dsh-web-auth/test/behavior/fault.mjs
node isolated/dsh-web-auth/test/behavior/native.mjs .compat/web-auth-030/dsh-host
node isolated/dsh-web-auth/test/behavior/first-run.mjs .compat/web-auth-030/dsh-host
node isolated/dsh-web-auth/test/behavior/fault.mjs .compat/web-auth-030/dsh-host
node isolated/dsh-web-auth/test/behavior/native.mjs .compat/web-auth-042/dsh-host
node isolated/dsh-web-auth/test/behavior/first-run.mjs .compat/web-auth-042/dsh-host
node isolated/dsh-web-auth/test/behavior/fault.mjs .compat/web-auth-042/dsh-host
```

A 为旧版对照（0.3.0-rc.5 和旧插件 0.2.2）；B 为裸宿主；C 只增加本包。B/C 默认目标为 0.4.0-rc.1；显式工位 `web-auth-030` 与 `web-auth-042` 分别复核 0.3.0-rc.5 与 0.4.0-rc.2。

- `composition` 比较装配前后配置及恢复结果，包括固定浏览器目录选择和原生远程连接互斥。
- `native` 核对裸宿主的原生入口交换、活动组件清单与设置导航，不进入远程连接面板。
- `first-run` 从首次访问走到管理员初始化和实际设置操作，并验证“添加工作区”的浏览器目录列表、取消及没有本机目录选择请求。
- `fault` 在新建工位预置损坏的测试库，观察故障启动与收尾。

三个 C 工位的运行清单同时确认宿主浏览器目录后端活动，自动目录选择和本机目录后端不活动。

每次新建临时工位并检查监听归属，端口在 9296–9310 中随机选择。脚本自行准备互不重叠的 `DSH_HOME`、`DSH_CRON_BOARD_DATA_DIR`、`DSH_HISTORY_CACHE_DIR` 和 `DSH_USAGE_PANEL_DATA_DIR`。仅 C 的子进程设置 `DSH_WEB_AUTH_LAB=1` 和随机 `DSH_WEB_AUTH_SETUP_CODE`，测试收到的原生入口仅在内存中做原生协议对照。

准备、组合和运行时在工位目录旁登记各自的占用。运行器另按宿主进程登记临时工位和依赖，停止失败时活宿主仍受保护。手动与定期回收会跳过使用中的闭包。中止后不再切换浏览器通道，停机完成前收到取消也不算通过。

正常收尾会删除临时账号和 profile；中断或清理失败时可能残留，须先核实进程已退出。等所有准备和验收任务结束后，再用 `node scripts/compat/prune.mjs` 回收可重建依赖。默认回收不删除 home；依赖准备中断后也要先核实、回收再重试。

## 交互契约

浏览器使用 `/login`；设置分区为“Web 认证”。认证 API 前缀 `/api/web-auth`。写入要求同源 JSON，限 8 KiB。处理器返回的错误为非成功状态与 `{error}`；宿主提前拒绝可能返回文本。认证响应禁止缓存。设备只返回撤销用标识、浏览器标签和时间，不返回认证凭据。

| 操作 | 约定 |
|---|---|
| `GET /status` | 初始化状态，不返回账号、凭据或设备信息 |
| `POST /setup`、`POST /login` | 初始化另需 `setupCode`；接受 `username`、`password`，成功建立会话 |
| `GET /settings` | 读取账号、会话有效期、设备、自动登记偏好及实际状态 |
| `POST /settings` | 提供 `currentPassword` 和改动的 `sessionDays`、`autoTrust`、`maxHosts` 字段；省略项保持不变，天数仅影响新会话。保存后按实际回读值显示 |
| `POST /account` | 必填 `currentPassword`，并提供 `username`、`password` 至少一项。更新后撤销所有登录，须重新登录 |
| `POST /revoke` | 提供 `{ "id": "目标会话标识" }`，使用 `GET /settings` 返回的完整 `sessions[].id`，不是界面短编号 |
| `POST /logout` | 提交空 JSON 对象 `{}`，退出当前浏览器 |

保存设置或撤销设备时若未收到有效回执，操作可能已生效。点“重试”只重新读取，不重复提交；核对当前值或设备列表后再操作。设置被明确拒绝时保留可编辑的设置草稿，清空口令。设备短号不使用列表排名，撤销和回读核对均以完整标识为准。

写入成功均返回 HTTP 200 和 `{ "ok": true }`。首次创建冲突返回 409，应重新读取状态确认，不能据此认定已经创建。口令值不得含回车或换行；管道中 JSON 文档结尾的换行不属于口令。离线重置在开库前校验用户名与新口令；若提示已提交但清理异常，旧会话已撤销，按非零退出处理，核对工位与锁，不要盲目重复重置。

用户名去除两端空白后限 1–64 个字符；密码为 12–128 个 Unicode 码点，不裁剪空白。SQLite 保存带独立盐的 scrypt 验证值和会话凭据摘要，不保存原始密码及令牌。会话绑定访问入口，默认 30 天，可选 1–180 天，最多 32 个，超额撤销最旧登录。进程内滑动窗口为 1 分钟，每来源 5 次、全局 20 次，计算失败和在途校验。独立实验数据在 `DSH_HOME/web-auth-lab`，不迁移上游数据。

**本机恢复**只用于停机后仍保留的健康隔离库。保留同一工位的四目录和实验开关，把 `DSH_WEB_AUTH_LAB_PORT` 设为该工位端口，由可信本地程序将只含 `username`、`password` 的 UTF-8 JSON 通过管道送入 `node isolated/dsh-web-auth/src/reset.mjs --confirm-stopped`。不通过命令行、终端回显、环境变量或普通文件传入口令。在线互斥锁、损坏或未初始化时拒绝重置；崩溃残留的锁不得自动抢占。成功会撤销所有旧会话。临时验收工位已被自动删除时不要执行该命令。

## 可验证的设计决策

原生 Provider 并联不能保证账号登录，复制上游签名或修改路由表会引入私有协议依赖。候选方案只附加拒绝条件，登录后交回宿主继续检查。用匿名请求、原生身份、有效账号、已撤销会话四组结果验证；其中任一未授权业务成功，立即停止替换。外部部署还需要独立的故障阻断，不能把本插件当作部署防火墙。
