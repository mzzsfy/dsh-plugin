# dsh-tunnel

穿透隧道:在 dsh 宿主进程内把端口反向代理出来——默认本机, 也可指向内网任意 IP/主机名, 把其它设备上的服务挂到同一入口。管理入口只有一个——**设置 > 穿透隧道**;有隧道开放时,窗口底部常驻一行状态条,点击打开内嵌管理弹窗,无隧道时不占高度;不想要底栏时可切到左下角悬浮胶囊,把底栏让给其它插件。同一张隧道表同时服务 GUI 与 ai,不引入 nginx/caddy 等外部反代。隧道默认在 10 分钟无请求后自动停用,避免忘记关闭后长期对外暴露。

## 预览

![主面板](https://raw.githubusercontent.com/mzzsfy/dsh-plugin/main/assets/screenshots/dsh-tunnel/board.png)

## 未发布变化

- 插件服务端不再向宿主进程终端写日志: 常规请求失败(502/504/中断等)只进内存请求日志与可选的 `requestLogFile` 落盘; 隧道表读写失败、坏行跳过、激活失败、空闲停用、监听面不可用、分发与转发同步异常、请求日志写盘失败、API 系统异常等插件级事件写 `dataDir/events.log`(JSONL, 2MiB 轮转一份)。
- 移除 `requestLogConsole` 设置与 GUI 控制台档位; 配置、设置页与 `status.ui` 不再提供该字段, `ui-settings` 只处理白名单字段(单传旧字段因空补丁回 400, 与有效字段同传时被忽略)。

## 0.7.0 变化

- 目标主机可指向任意 IP/主机名(`targetHost` / `options.host`,缺省仍为本机);ai 工具面新增 `probe` 与 `update` 两个 action,当前 `tunnel` 工具共 7 个 action:`open`/`list`/`ports`/`probe`/`update`/`close`/`logs`。
- 状态条可让位:新增配置 `statusBarPosition`(`bottom` 默认 / `float`)。宿主 `shell.bottom` 是独占 single 槽,`float` 时撤下底栏注册,改挂 `shell.overlay` 左下角胶囊(窄屏 <768px 铺成贴底条),把底栏让给其它插件;胶囊可拖动、落点存 `localStorage`、越界自动收回视口,点击仍打开同一管理弹窗并保留「停止」。
- 让位不抢占:偏好改回 `bottom` 且底栏确实空着时才挂回去,被其它插件占着就继续悬浮;底栏注册抛错时兜底改挂悬浮层,状态条不会整块消失。
- 节奏不变:底栏态只在激活时读一次偏好且不订阅总线(请求节奏与改动前一致);悬浮态才订阅总线判偏好变化。

## 0.6.0 变化

- ai 工具面合并为单个 `tunnel` 入口,按 `action` 分发 `open`/`list`/`ports`/`close`/`logs`;旧的 `tunnel_open`/`tunnel_list`/`tunnel_ports`/`tunnel_close`/`tunnel_logs` 移除。
- 请求日志补齐排障字段:目标端口、客户端地址、响应字节、总耗时(转发结束或 WS 关闭)、请求/响应头白名单(`cookie` 与认证头不记录)。
- 读取面支持按状态档位(`errors/server/client/aborted`)、慢请求(`minMs`)、时间窗(`sinceMinutes`)过滤,并返回聚合摘要(按隧道/状态分布/高频错误/最大耗时);单条详情带头部,支持清空。
- 新增输出端:`requestLogConsole`(`off/error/all`,默认 `error`)输出到宿主终端,`requestLogFile`(默认关闭)按 JSONL 落盘 `dataDir/requests.log`,2MiB 轮转一份。
- GUI 日志卡:点击行展开请求详情、`仅错误`筛选、`清空`、控制台级别与落盘开关(与保留条数同一次保存)。

## 0.3.0 变化

- 新增内存环形请求日志:记录 HTTP 与 WebSocket 转发的时间/隧道/方法/路径/状态/耗时/错误,默认保留 500 条,可在设置分区展开后调整(0..2000,0 关闭),不落盘。
- 新增 `tunnel_logs` 工具与 REST `GET /api/tunnel/logs`;`POST /api/tunnel/ui-settings` 同时支持 `aiTools` 与 `requestLogLimit`。
- ai 工具增至五件:`tunnel_open`/`tunnel_list`/`tunnel_ports`/`tunnel_close`/`tunnel_logs`。

## 0.2.0 变化

- 移除主面板、`sidebar.panellist` 页签、设置 > 插件卡片、插件管理页配置卡与 `betterSidebar` 适配;低频功能收进设置分区,不再占主页与侧栏。
- 设置分区:已开放隧道、完整可点击地址、状态/本次运行统计、本机监听端口发现、手动添加、编辑/停用/删除。
- `tunnel_open` 的 `name` 可省略,自动生成 `app-<port>`;返回 `url`(本机)与 `lanUrl`(同网段,仅路径入口)。
- 新增 `tunnel_ports` 工具与 REST `GET /api/tunnel/ports`、`GET /api/tunnel/probe`、`PATCH /api/tunnel/tunnels/:name`。
- 持久化行新增 `enabled`(旧行默认启用);状态由运行期派生,不落盘。

## 双入口形态

### path(默认)——子路径模式

`http://<host>:<port>/p/<name>/` → 目标 `targetHost:targetPort`(缺省主机即本机):

- HTTP 前缀 strip 纯字节转发, 保留原 Host, 附 `x-forwarded-host/for/proto`;3xx 同源根绝对路径的 `Location` 单头补前缀
- WebSocket 任意路径可用, 无需声明
- 应用需支持子路径部署(vite `--base` / jupyter `base_url` / gradio `root_path` / streamlit `baseUrlPath`)
- 同源访问, cookie 与安全上下文共享;手机/同网段设备用局域网地址

### subdomain——子域名模式

`http://<name>.<泛解析到本机的域名>:<port>/` → 目标 `targetHost:targetPort`(缺省主机即本机; 本机浏览器可用 `<name>.localhost:<port>`):

- 全路径全协议透传: 无 strip、不改写 Location、WebSocket 任意路径可用
- 应用按根路径正常启动, 无需 base 参数
- 「完整域名」开关: 开启后隧道名填完整域名或 `http(s)://` 完整地址(如 `app.example.com`、`https://app.example.com`), 只有 Host 完整匹配才转发, 「打开/复制」原样使用填写地址(不补端口); 关闭时保持 `<名>.*` 首标签分流
- 限制: 标签模式隧道名至少含一个字母(纯数字会与纯 IP 访问首段冲突), 且不得等于**当前设置页地址**首标签; 完整域名模式不得等于当前设置页 Host; 两者保存后都会接管该地址(含 `/api/*`), 需换名或改用其它地址打开设置页后再建; HTTPS 需泛域名证书或对应域名解析
- 分流只按 Host 首标签命中, 不读宿主 `trustedHosts`: 该集合由 `dsh-auto-trust-all` 按到达的 Host 动态累积, 泛解析部署下用它判入口会把每个试用过的子域当成入口

## 使用

- GUI: 设置 > 穿透隧道。顶部「手动添加」;弹窗「目标主机」留空即本机, 填内网 IP 或主机名即把对端设备的端口挂过来(对端需监听在所有网卡并放行该端口, 本进程主动连过去);「目标端口」旁的探活按填的主机走, 远端不可达时行内标「目标未在监听」。「本机服务」默认折叠, 展开后按端口/进程/地址过滤, 一键开放;行内「打开/复制/停用(启用)/⋯」, 停启直接生效不经过菜单;`⋯` 里有复制局域网地址、编辑(可改名)、删除(二次确认)。菜单挂在 body 上, 不会被设置面板滚动区裁剪。「空闲自动停用」卡片提供开关与分钟数。
- 底部状态条: 有启用隧道时出现在窗口最底部(宿主 `shell.bottom`), 固定单行。单条显示名称与开放时长, 多条显示「隧道 N 条运行中」;有超过 24 小时未关的追加警示文案。悬停可看全部地址。点击左侧摘要, 打开与设置分区同一套内容的内嵌管理弹窗(创建/编辑/停用/删除);右侧「停止」一键停止全部隧道——只停用不删除, 条目、目标端口与统计保留, 可在设置分区逐条重新启用;已建立的 WebSocket 会断开, 进行中的 HTTP 响应继续到结束, 之后回落宿主。停用隧道不计入;超过 24 小时未关时,单条时长用警示色、多条追加「有隧道开放超过 24 小时」。无隧道、加载中或旧宿主无该槽时不渲染, 不占高度。
- 状态条落点(`statusBarPosition`): 宿主 `shell.bottom` 是独占 single 槽, 同一优先级再注册会直接抛错, 本包以非默认优先级注册。偏好 `bottom`(默认)占底栏;偏好 `float` 时撤下底栏注册, 改挂 `shell.overlay` 的左下角胶囊(窄屏 <768px 铺成贴底条), 胶囊可拖动、落点存 localStorage、越界自动收回视口, 点击同样打开内嵌管理弹窗并保留「停止」, 从而把底栏让给其它插件。想让回底栏时先探测底栏是否空着, 被占用则继续悬浮, 不抢占。悬浮态才订阅总线判偏好变化;底栏态只在激活时读一次偏好, 请求节奏与改动前一致。
- ai: 单一入口 `tunnel(action, name?, port?, limit?, query?, options?)`,action 取 `open(port, name?, options.entry?, options.fullDomain?, options.host?)` / `list(options.refresh?)` / `ports(limit?, options.refresh?)` / `probe(port, options.host?)` / `update(name, options.patch?)` / `close(name)` / `logs(name?, limit?, query?)`;`open` 的子域名完整域名模式需 `options.fullDomain=true` 且 `name` 填完整域名或 `http(s)://` 完整地址;查询条件用 URL 串(如 `status=errors&minMs=200&detail=1`)。「允许 ai 使用」关闭即向 ai 注销工具, GUI/REST 不受影响。
- 省略 `name` 时服务端生成 `app-<port>`，冲突自动加 `-2`。已激活的同名隧道拒绝重复创建；未激活时，同名 `open` 按新参数设置目标和入口，不等同于「启用」。
- 访问地址: path 为同源 `/p/<name>/`;subdomain 按当前域名派生 `<name>.<域名>`, IP/localhost 访问退回 `<name>.localhost` 并标注仅本机。
- 状态: 停用 > 路由错误 > 健康探测(在线/离线) > 未检测;健康探测为目标主机 TCP 500ms(本机走 `localhost`, 远端按 IP/主机名), 缓存 3s, 不做 HTTP/title 探测。
- 持久化 `~/.dsh/dsh-tunnel/tunnels.json`(随 `DSH_HOME`): `name/targetHost/targetPort/entry/fullDomain/address/enabled/createdAt/autoStoppedAt`;旧盘缺少 `targetHost` 按本机处理;运行期统计(请求数/错误数/最近访问)不落盘;请求日志默认只在内存, 显式开启 `requestLogFile` 后追加到 `requests.log`。目标拒连 502, 响应头等待超时(默认 10s, 头到即解除, SSE 不受影响)504;对外错误文案收敛成中文说明(如「目标端口没有服务在监听」「目标连接被重置」), Node 原始错误串只进请求日志。自代理环只对回环/本机字面量上的宿主端口判定, 其它设备恰好同号端口不受影响。

## 空闲自动停用

- 全局阈值 `idleStopMinutes`(默认 10, 0 关闭, 上限 1440):任一条活动隧道连续该分钟数没有任何请求, 即自动软停用(保留行与目标端口, 关掉路由并断开该隧道的 upgrade 连接)。阈值不变且无在途请求时, 停用延迟 = 阈值 + 至多一个扫描粒度(30s);调低阈值时, 已空闲超过新阈值的隧道在下一次扫描即停用。
- 每次开始转发 HTTP 请求或处理 WebSocket 握手时重新计时。在途 HTTP（下载、SSE）暂缓停用；传输结束不重新计时，若已超时，下次扫描即可停用。仅收发 WebSocket 帧（包括心跳）不续期，即使正在通信也会在停用时断开。
- 停用保留配置，写盘成功后以 `enabled:false` 和 `autoStoppedAt` 跨重启保持停用。设置中标「空闲自动停用」，重新启用或编辑该行会清除原因并重新计时。
- **写盘失败**：运行期操作不回滚，列表和修改结果带 `persistenceWarning`。即使当前已停用或删除，重启仍可能按旧表重新开放。先检查数据目录写权限与空间，再保存一次隧道条目变更；仅刷新列表或保存空闲偏好不会重写隧道表。整表写入成功后警告消失。
- 启动恢复时以激活时刻为计时起点:不因旧盘数据在启动瞬间误停正在用的隧道;每次重启最多再给一个阈值, 旧空闲时长不继承, 不会变成永久开放。
- 阈值缺失或损坏(配置被改坏、旧形态)回退默认 10 而不是 0:关闭必须显式选择。
- GUI：设置 → 穿透隧道 → 空闲自动停用。标题显示上次读取的策略，开关和分钟数是草稿，保存成功才生效。读取失败请刷新核对。关闭策略不会重新启用已停用的隧道。
- 保留原目标和入口恢复访问：点该行「启用」，或调用 `tunnel`，参数 `{"action":"update","name":"app","options":{"patch":{"enabled":true}}}`，把 `app` 换成原名。`open` 省略主机和入口时回到本机和 `path`；`close` 删除条目。`open` 返回 `idleStopMinutes`，`list` 行带 `lastAccessAt` 和 `autoStoppedAt`。

## 请求日志

- 内存环形缓冲, 全局一份, 默认保留最近 500 条(`requestLogLimit`, 0 关闭, 上限 2000);插件停用或宿主重启即清空。容量为 0 时连文件输出端也一并停记。
- 条目字段:`id`(单调序号, 供单条详情)/`at`(请求开始)/`tunnel`/`targetHost`(本机为空串)/`targetPort`/`client`(客户端地址)/`kind`(http/ws)/`method`/`path`(客户端原始 URL, 截断)/`status`(上游响应码, 插件判定 502/504, 0 表示客户端提前断开)/`ms`(到响应头或 WS 握手的耗时)/`durationMs`(转发结束或 WS 关闭的总耗时)/`bytes`(HTTP 响应体字节)/`error`(失败原因)/`reqHeaders`/`resHeaders`(白名单头, 仅详情与 `detail=1` 返回)。头部只记录排障相关项, `cookie`/`authorization`/`set-cookie` 永不进入日志。
- 输出端: 不写宿主控制台;`requestLogFile`(默认关闭)按 JSONL 追加到 `dataDir/requests.log`(2MiB 轮转一份 `.1`, 不含头部), 写盘失败记入 `events.log` 且本次开启期间不再重试。
- 事件日志: 隧道表读写失败、坏行跳过、激活失败、空闲停用、监听面不可用、分发与转发同步异常、请求日志写盘失败、API 系统异常等插件级事件写 `dataDir/events.log`(JSONL, `at`/`message`, 2MiB 轮转一份), 写盘失败静默; 正常注册与恢复成功不写事件日志。
- GUI: 设置 > 穿透隧道底部「请求日志」卡片, 默认折叠;展开或点「刷新」才请求, 不做轮询;搜索框与「仅错误」开关组合过滤, 首屏 50 条、其余一次展开;点击某行懒加载该条详情(客户端/目标端口/首字节耗时/总耗时/字节/请求头/响应头/错误);「清空」只清内存与当前显示, 不影响转发;展开后可改保留条数与落盘开关, 一次保存即时生效并物理裁剪旧条目, 调高不复现。
- REST: `GET /api/tunnel/logs?name=&limit=&status=&minMs=&sinceMinutes=&detail=1` → `{ok, limit, total, returned, items, summary}`(`limit` 为当前容量上限, `summary` 含按隧道聚合/状态分布/高频错误/最大耗时);`GET /api/tunnel/logs/:id` 返回单条详情;`POST /api/tunnel/logs/clear` 清空;`POST /api/tunnel/ui-settings` 请求体可含 `aiTools`/`requestLogLimit`/`requestLogFile`/`idleStopMinutes`/`statusBarPosition`, 回 `{ok, ui}`。
- ai: `tunnel(action='logs', query='status=errors&minMs=200&detail=1', limit?, name?)` 返回同一份缓冲与摘要;查询串与 REST 参数同义, 非法键或档位报错;`aiTools` 关闭时一并注销。日志包含客户端地址与路径, 排障够用但不做审计, 长期留存请按需开启落盘并自行管理文件。

## REST

- `GET /api/tunnel/tunnels?probe=1` → `{items}`(含 `status/health/stats/enabled/lastAccessAt/autoStoppedAt`)
- `POST /api/tunnel/tunnels` → 创建;`PATCH /api/tunnel/tunnels/:name` → `{name?, targetHost?, targetPort?, entry?, enabled?}`(改名或改目标会重建路由并回收旧地址连接);`DELETE /api/tunnel/tunnels/:name`(删除条目)
- `POST /api/tunnel/stop` → 停止全部: 只把每条置 `enabled:false` 并摘路由/回收 upgrade, 条目保留;回 `{ok, stopped, total}`(`stopped` 为本次由启用转停用的条数, `total` 为条目总数, 重复调用幂等)
- `GET /api/tunnel/ports?all=1&refresh=1`;`GET /api/tunnel/probe?port=8090&host=192.168.1.20`(省略 host 探本机)
- `GET /api/tunnel/logs?name=&limit=&status=&minMs=&sinceMinutes=&detail=1` → `{ok, limit, total, returned, items, summary}`
- `GET /api/tunnel/logs/:id` → `{ok, item}`(带头部);`POST /api/tunnel/logs/clear` → `{ok, cleared}`
- `GET /api/tunnel/status` → `{ui,total,lanOrigin}`(`ui` 含 `aiTools/requestLogLimit/requestLogFile/idleStopMinutes/statusBarPosition`)
- `POST /api/tunnel/ui-settings` 请求体 `{aiTools?}` / `{requestLogLimit?}` / `{requestLogFile?}` / `{idleStopMinutes?}` / `{statusBarPosition?}`, 回 `{ok, ui}`

上述管理 API 经共享 route-gate 回问宿主 `webserver/authorize`，写操作要求 JSON 并校验来源同源。转发给目标应用的流量不是管理 API，不要假设宿主登录能保护被代理的服务。开放前请核对目标应用的认证和网络可达范围。

## client 依赖

设置分区通过 `@mzzsfy/dsh-common-tools/client` 订阅数据变更, 装载行 `tunnel-dsh-common-tools` 随本包 `cordis.patch.yml` 自带(依赖 `^0.5.0`), 宿主按包名合并成一份 client 模块。公共模块缺失时装载层报告具体依赖错误;宿主 React 缺失时浏览器控制台报告原因并禁用分区。剪贴板在非安全上下文(内网 http)自动降级到选区复制。

## 验证

- `npm test`: 309 用例全绿, 覆盖双入口行为、目标主机(缺省本机/远端转发落地/探活按主机/字段与长度校验/回环才判自代理环/落盘与旧盘兼容/远端不可达对外文案)、故障边界、REST/CSRF/超限 413、统一路由闸门、ai 开关注销与统一入口分发、端口发现、自动命名、enabled/PATCH、IPv6 目标、状态矩阵、请求日志(环形滚动/容量 0/按名与状态/慢请求/时间窗过滤/摘要聚合/单条详情/清空/头部白名单/HTTP 与 WS 埋点/HTTP 502/504/WS 502/504/404/客户端断开/物理裁剪/REST 过滤/JSONL 落盘轮转/不写宿主控制台/控制台字段移除与旧字段 400/落盘失败事件留痕)、事件日志(JSONL/轮转/写盘失败静默与恢复后重试/数据目录删除后重建)、空闲自动停用(默认阈值/在途请求不中断/0 关闭/非法值回退与 400/手动启用重置/WS 回收/重启计时起点/落盘恢复/客户端断开收尾/编辑在途不误停/自动停用后手动停用/重新启用给满窗口/坏配置回退/阈值回填与编辑保护/设置卡片往返)、停止全部(路由全摘/upgrade 回收/条目保留为停用/幂等/重启不恢复/REST 计数/写路由闸门)、行内快捷停启(PATCH 直达/无需菜单/启用停用标签)、设置分区与底部状态条注册、状态条落点切换(偏好悬浮只挂 overlay 不占底栏/底栏被占用时保持悬浮不抛错/偏好改回底栏且空出立刻让回/底栏仍被占用继续悬浮/悬浮态只读偏好不拉列表)、可见性门控、空态判定、超时摘要、常量同源(状态条渲染与弹窗交互由真机覆盖)。
- 隔离宿主 + 真机浏览器: 设置分区可见、创建/打开/停用/启用/编辑/删除、path/subdomain 转发与统计更新;底部状态条随隧道出现/消失,单条/多条文案正确,点击打开内嵌管理弹窗,嵌套弹窗 Esc 只关最上层。
- 停止全部与行内快捷停启真机(0.2.2-rc.5, 2026-12-04): 行内「停用」即时 PATCH 且标签转「启用」、底部条条数同步;「启用」恢复;点底部「停止」后 toast 报停止条数、底部条消失、`/api/tunnel/tunnels` 三条全 disabled、`tunnels.json` 保留三条 `enabled:false`(随后 `appstop`/`webstop` 又被手动启用, 现为 `enabled:true`, `idlecheck` 仍为自动停用;停用期状态仅文字留档);亮/暗主题与 375px 下按钮可见、无横向溢出。
- 请求日志卡真机(0.2.2-rc.1, 2026-11-23): 折叠不请求、展开加载、200/404 条目、容量 2/0/500 即时生效、375px 无横向滚动、暗色主题。统一入口与日志增强(0.6.0)待本轮真机复验。
- 空闲自动停用真机(0.2.2-rc.5, 2026-12-04): 有隧道时列表头显示「空闲 10 分钟自动停用」;改 1 分钟后无访问自动停用并回落 404、行内标「空闲自动停用」、状态条消失、`tunnels.json` 同步 `enabled:false + autoStoppedAt`;手动启用恢复并重置计时;改 0 后空闲 95s 仍开放。未验证:重启保持停用(仅 L1)、暗色主题(卡片只复用既有 `--tu-*` token, 无新增色值)。

## dsh 版本兼容

按仓库动态窗口验证(`scripts/compat/window.mjs`), 主测 = 渠道 dist-tag 最新 rc, 基线 = npm latest。逐轮实测结论见 `兼容性测试.md`。2026-12-26 实算窗口为主测 0.3.0-rc.5(full PASS;当轮登记,12-26 result 当前缺失待补证)/基线 0.3.0-rc.4(crash-only PASS);另 `DSH_COMPAT_VERSIONS=0.4.0-alpha.1` 实测 full PASS,manifest 已登记 `dsh.compatibility.dshReleases["0.4.0-alpha.1"]="compatible"`。本包不声明 `dsh.hostMin`(保留旧宿主路径与 0.2.1/0.2.2 既有登记),peer 范围未设排除新宿主的上界。
