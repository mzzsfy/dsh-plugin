# @mzzsfy/dsh-run-dashboard

运行看板:悬浮球与悬浮面板里启停工作区中的长驻服务,原始输出按字节落盘、按字节读回。

## 它做什么

- **悬浮球 + 运行面板**:球常驻，默认贴右侧只露半圆；拖动松手时仅当落点距左或右边缘不超过 10px 才自动贴边，超过阈值则保持自由落点。已贴边的球在视口缩放时保持原侧边，自由落点在缩放时夹进可视区。落点与侧边（自由落点为空侧边）记在浏览器 localStorage，刷新页面或重新启用插件后恢复；存储不可用或数据损坏时回落到默认右侧半隐。面板位置与尺寸仍只在当前页面会话保留。徽章只数「运行中」实例(超过两位数显示 `99+`);展开即面板,列出工作区配置与选中实例的日志。宿主会话与已加载工作区不一致或待刷新时，顶栏左端的刷新图标绕自身圆心匀速旋转，切回或重新加载成功后停回正位。
- **AI 运行提示**：AI 通过 `runner_run` 启动、重启任务或执行一次性命令时，悬浮球会短促抖动几下。提示表示请求已受理，不代表任务执行成功。同一宿主上已连接的看板页面都会收到提示，不限当前会话或工作区，断线后不补播。手动运行、面板展开或系统开启「减少动态效果」时不抖动。
- **设置页**:宿主设置里的独立分区,含「SDK」「执行目标」「其他设置」三个页签。执行目标含 SSH 连接；「其他设置」当前提供日志内存上限与命令模板管理。各管理区以列表摘要和新建入口为主，不常驻编辑表单；点击新建或编辑后在列表下方展开编辑区，取消或关闭即收起。展开后焦点进入编辑区首个可编辑字段，只读条目进入编辑区标题；收起后焦点回到触发按钮。展开、收起、取消或关闭均不发起保存或删除请求；取消或关闭不会保存当前改动，再次打开已有条目时按已保存值加载，新建表单不保留名称、路径等文本输入。
- **配置就是 VS Code 任务**:每条配置在 `<工作区>/.vscode/tasks.json` 里有一段任务块,用户在 VS Code 里也能看到、能跑。
- **原始日志落盘**:每个配置一个日志文件,写入位置之后的字节才读,不经过二次格式化。
- **两个 Agent 工具**:`runner_run`(运行程序与一次性命令)与 `runner_config`(配置),均为 action 模式,顶层只保留 `action`、`id`、`query`、`data`(`runner_run` 的 `data` 只用于 `exec`,配置工具的 `data` 用于配置写负载),且只能操作执行会话当前工作区,详见各自的 `action=help`。

在面板中选择一行查看日志；行内按状态显示「运行」或「重启」，另有「停止」。在「运行配置」中编辑、复制或删除配置。删除配置会一并删除 `tasks.json` 中的对应任务和该配置已确认结束的运行记录（含原始日志）；活动态、停止中与未确认记录保留为孤儿。停止保留日志，清理运行记录不会删除配置。

当前工作区有配置或未归属记录时，运行看板主列表顶部提供搜索框，按既有隐藏规则可显示的配置（含折叠分组内成员）与未归属记录做本地筛选。匹配范围包括配置名称、`configId`、命令、参数、工作目录、分组、准备步骤、运行状态、失败阶段、失败详情和退出码，不索引环境变量值；输入按空白分词，多个关键词须同时命中，大小写与目录分隔符不敏感。搜索只影响显示，隐藏配置规则保持不变；其他工作区分组及其「显示已停止」开关不参与搜索、状态不受影响。有匹配的折叠分组临时展开，清空后恢复原折叠状态，不修改选择、详情或日志。搜索期间暂停拖动排序；无匹配时提供「清除搜索」，Esc 先清空查询，查询为空时仅让输入框失焦。同一工作区重新读取或关闭面板后重新打开时保留查询，切换已加载工作区或刷新页面时清空。运行配置编辑器在宽屏且存在多条草稿时，左栏也提供搜索框，按同样的配置字段（名称、`configId`、命令、参数、工作目录、分组及准备步骤等）过滤配置列表，匹配规则与环境变量值排除规则同主列表；窄屏下左栏收起，改用配置下拉切换，不提供左栏搜索。清空查询恢复全部草稿，筛选时不修改选中与草稿，同样暂停拖动排序，Esc 清空或失焦，不触发未保存关闭确认。

「显示全部隐藏配置」只作用于当前已加载工作区：宿主当前会话切到其他工作区而面板尚未重载时，不显示该开关，隐藏配置也不显示；重载到另一工作区后开关恢复为关闭，不把隐藏配置的显示状态带到新工作区。

日志区不再显示标题栏。打开已经过清空点（记录从排队进入运行前建立本轮日志的时点）的运行记录后，日志页右键菜单和顶栏「更多」菜单提供「搜索日志」与「清空显示/恢复显示」；搜索项固定为「搜索日志」，清空项随清空态在「清空显示/恢复显示」间切换。即使已经过清空点但暂时没有可显示的行，这两项也仍提供。清空显示只隐藏当前日志视图，正文显示「已清空显示」标记，恢复后重新显示。记录尚未经过清空点或配置尚无记录时，日志页不提供这两项操作：右键保留浏览器原生菜单，「更多」不保留这两项日志操作，只保留当时仍可显示的隐藏配置开关和清理入口（清理入口还须配置读取可信、运行记录可读且存在已删除配置孤儿记录）；这些项目都不显示时「更多」不出现。日志正文有活动选区，或事件落在查找输入框等输入控件时，右键也保留浏览器原生菜单。日志正文与日志页查找条（浅搜索，只在已加载的可见行上计数）不展示 Node 的 DEP0190 弃用警告及其 trace 提示，原始日志的字节、绝对行号与行首字节偏移不变；深度搜索仍按原始日志匹配，结果与上下文可能包含这两行。

当前工作区存在配置已删除的孤儿记录时，顶栏「更多」菜单与「显示全部隐藏配置」开关同层提供「清理已删除配置」；只有未确认结束的孤儿记录时入口置灰并说明暂无可清理记录。点击后先二次确认，确认框写明清理条数、运行记录和原始日志不可恢复；存在未确认结束记录时另注明其不会被清理。确认时会先重新读取当前配置与运行记录，任一目标不再属于已删除配置或已确认终态（或读取不可信）时，整批不发送 DELETE 并提示原因。逐条清理时在后续目标前再次复核，发现目标失效或读取不可信则停止当前条及后续条目的清理，已清理条目不回滚，并在可显示的汇总提示中给出已清理与未清理条数；运行记录文件损坏时由损坏错误块取代汇总提示；单条清理请求失败不阻断其余条目。失败后重试成功会移除旧失败提示。该操作只使用当前工作区的记录与配置：当前工作区配置项不变，已清理孤儿所属的 `configId` 沿用单条清理的延迟退役规则，可能在此后读取时记入 `retiredIds`；其他工作区的记录与配置账本不变。配置读取损坏、迁移失败或迁移撞名、目标不可访问、运行记录文件损坏时不提供该入口；仅 `.vscode` 目录不可写而读取可信时入口仍提供。

## 数据在哪

| 内容 | 位置 |
|---|---|
| 配置账本 | `<工作区>/.vscode/dsh-tasks.json` |
| 配置投影(用户可改) | `<工作区>/.vscode/tasks.json` |
| 执行目标、连接、SDK 与日志容量 | `<DSH_HOME>/dsh-run-dashboard/settings.json` |
| 运行记录 | `<DSH_HOME>/dsh-run-dashboard/runs.json` |
| 原始日志 | 本机与 WSL 直连:`<DSH_HOME>/dsh-run-dashboard/logs/<工作区哈希>/<configId>.log`;容器类目标:持有机 `/var/log/dsh-run/<工作区哈希>/<configId>.log` |

数据目录可用环境变量 `DSH_RUN_DASHBOARD_DATA_DIR` 覆盖(隔离测试用)。`<工作区哈希>` 是工作区 canonical 路径 SHA-256 的前 32 个十六进制字符,目录里不放宿主路径。

## 与 tasks.json 的关系

`tasks.json` 是用户的文件,可能带注释、BOM、CRLF 与非默认缩进。本包**不整体重写它**:
只在需要的位置切字节——追加新区块、删掉某个任务的区间。注释、键序、缩进、换行风格都原样保留。

`dsh-tasks.json` 是本包的账本,只有适配器写。`tasks.json` 因用户手改而与账本不一致时,
读取时按七行判定树对账(改名、重建、互换名称、类型修正、未归属等),改动攒在内存里,
下一次成功保存时随保存一起落盘。

## 状态与徽章

十四个状态,三种徽章:

| 徽章 | 状态 |
|---|---|
| 准备中 | `queued` `building` `starting` `restarting` |
| 运行中 | `running`(含 `stopping` 与 `stop-unconfirmed-live`,分别带「停止处理中」「停止未确认」辅助标记) |
| 已停止 | `exited` `stopped` `failed-spawn` `failed-beforeRun` `failed-build` `failed-exit`、`stop-unconfirmed-cleanup`(带「停止清理未确认」辅助标记) |

**`building` / `failed-build` / `failed-beforeRun` 由准备阶段驱动**:配置带 `build` 时,
启动先跑构建命令,期间状态是 `building`,构建失败落 `failed-build`;`beforeRun` 的前置命令
失败落 `failed-beforeRun`。两个字段都没有时准备阶段直接跳过,状态不经过 `building`。

列表行的状态点用形状和颜色区分:准备中为绿色方形,运行中为绿色圆点,正常停止为实心灰色圆点,异常失败为红色圆点,停止清理未确认保持红色圆点;尚无运行记录的配置显示空心圆。分组展开后,组内行相对未分组行缩进;宽屏分栏时另以嵌套层浅底区分。折叠后隐藏,选中沿用列表选中浅底、悬停沿用列表悬停色,均保留缩进。

终态是否正常只看退出码:退出码 `0` 为正常退出(用户主动停止落 `stopped`,否则 `exited`),非 `0` 的退出码即使来自手动关闭也落 `failed-exit`;拿不到退出码时统一记为 `-1`。失败没有独立的徽章,只有 `failed-*` 四种终态带 `failureMark`。所有已确认终态在日志尾部统一追加退出码行(未知显示 `-1`),失败类记录另显示失败阶段与失败原因;终态状态帧直接带出失败阶段、失败原因与退出码字段,不额外读取 `/runs`。

## 执行目标

目标定义存宿主数据目录的 `settings.json`。工作区引用目标或具名 SDK;选择具名 SDK 后，运行环境由该实例决定。

设置文件损坏时，按错误提示定位并修复文件，再点「重新加载」。这会原位恢复连接、目标、SDK、命令模板和日志容量，不重读工作区，也不改写文件。若文件由更新版本生成，请使用能读取该版本的插件，不要手动降低版本号。

| 类型 | 承载 | 说明 |
|---|---|---|
| `local` | 本机进程 | 可绑定 SDK 条目,SDK 的 bin 目录前置到 `PATH` |
| `wsl-bare` | WSL 发行版 | `wsl.exe -d <distro> sh -lc`,不用容器 |
| `wslc` | 本机 wslc 容器 | 每次 `--rm`,工作区挂进 `cwd` |
| `docker-local` | 本机 docker | 同上,卷由目标声明 |
| `ssh` | SSH 直连 Linux 主机 | 不依赖 Docker，主机须有 Python 3.8 或更新版本、`/bin/sh` 和可写的 `/tmp` |
| `docker-remote` | SSH 到持有机跑 docker | 卷用持有机上的路径,不能用本机路径 |

目标 ID 由「类型 + 规范化参数」哈希得到,同参数必然同 ID,所以重复提交只会复用、不会建重。
本机 SDK 的 bin 目录不存在时不可运行。WSL 与容器使用目标内的绝对路径，不用本机文件系统判断远端路径。

### SSH 连接

在「运行看板 → 执行目标 → 远程服务器」管理 SSH 连接。列表默认只列连接摘要；点击连接或「新增连接」才展开编辑区，取消收起编辑区但保留管理页。容器组的「管理服务器」也按同样方式管理 Docker 服务器，并另有「关闭」按钮退出管理器。开启「作为运行目标」后，任务可以直接在该主机上执行；关闭时，连接只用于远程 Docker 容器。

| 方式 | 配置与验证 |
|---|---|
| 密钥 | **私钥路径留空即使用默认密钥**，无需另选。只填名称与主机名或 IP 时，OpenSSH 按 DSH 所在主机的 SSH 配置解析用户、端口和密钥。指定私钥或端口时还需填写用户名。显式填写用户名时，不读取用户 SSH 配置。私钥路径指向 DSH 所在主机的文件；加密私钥先用 ssh-agent 解锁。使用 OpenSSH 用户证书时，需同时指定配套的私钥。 |
| 密码 | 填主机、端口、用户名和密码。第一次测试只显示主机指纹,不发送 SSH 密码。通过可信渠道对照服务器的 SHA256 指纹,再信任并重新测试。指纹不匹配会拒绝连接。只支持 SSH 的 password 认证,不进行交互式问答 |
| ssh-agent | 先将可用密钥加载到 DSH 进程能访问的 SSH 代理,再指定用户名和端口 |

密码由 DSH 宿主凭据服务保存,面板只显示是否已设,编辑时留空可复用;凭据服务缺失时拒绝保存。
使用系统配置的连接和显式填写用户名的连接属于不同身份。要更换身份，请新增连接。
仅容器引擎连接测试会查询 Docker 服务端版本;登录用户需具备运行、检查、删除容器的权限。

### 本地改代码,远端运行

1. 在运行配置中选择远程环境，展开本地文件设置。填写相对工作区的文件路径，每行一个，用 `/` 分隔。例如入口是 `src/site.js`，还读取 `src/data.json`，就列出这两个文件。不要填文件夹或通配符。
2. 检查文件、总大小和目的地。预览不联网。确认后立即对**本工作区使用该环境的所有配置**生效，包含通过工具启动的任务。关闭编辑器或取消草稿不会撤销确认。可在同一处关闭上传，恢复使用远端已有文件。
3. 每次运行或重启，读取清单中当前已保存的完整内容，送到 SSH 主机的独立临时目录并校验。重启时，交付失败不会停旧实例。交付成功不代表构建一定成功；构建和主命令在切换后执行。使用项目内相对工作目录或 `${workspaceFolder}`，不要填写旧部署路径。准备步骤须与主命令使用同一环境。

每份清单限 128 个普通文件、合计 8 MiB。隐藏路径、常见缓存和密钥、Git 忽略项、链接及越界路径不可用。清单仅授权路径，不判断普通源码里是否含有秘密。改文件名要修改清单；不递归、不自动收集依赖。上传要求明确的主机、账号和端口，不能使用可能改指另一台机器的 SSH 别名。清单保存在宿主数据目录，不从仓库读取。

容器模式还要求 SSH 主机上能执行 `python3`，Docker 引擎在同一台主机上，镜像用户可读写挂载文件。项目副本以绑定挂载覆盖容器的项目目录，不与自定义卷混用。构建和主命令可能在不同的临时容器中执行，只有写到项目挂载内的产物能复用。退出确认后尝试删除该次副本；断线、强制结束宿主或无法确认退出时可能留下临时目录，需在核对实际进程后清理。

### 选择 SDK 和编译步骤

在运行配置先选「配置类型」，再从「运行于」选择对应工具或系统命令。换环境时保留相同类型的入口和参数。配置编辑器里的「管理环境和 SDK」只给出设置页引导，不打开第二套管理页面；需要新增或修改环境、SDK 时，先保存当前配置并关闭编辑器，再到设置页的「运行看板」分区管理。SDK 页默认列出摘要，点击「新建 SDK」或「编辑」后才展开表单；执行目标只提供新建与删除，新建运行环境时展开表单。需要固定版本时，在 SDK 页新建条目，选择语言、所属运行环境并填写 **bin 目录**；新建时内部标识自动生成，不需要填写，编辑已有条目保留原标识。通用 SDK 只调整环境，保留手写命令。保存后保留展开的表单便于连续录入，关闭后列表摘要显示已保存的最新值。内置类型只读，点开查看后仍可复制为自定义类型；命令模板统一在「其他设置」页签管理，展开「管理命令模板」后默认同样只列类型列表，点击「新增类型」或条目后才展开编辑区，保存后的类型直接成为 SDK 类型候选。选择模板不安装工具链，也不自动添加编译步骤。

保存后点「检测版本」，按已保存的环境和目录运行该类型的版本命令，显示输出中的首个非空行。打开设置或保存条目不会执行探测；自定义类型的检测命令也会实际运行，请先确认其内容。绑定实例时，模板中的工具名只在指定 bin 目录查找，目录缺工具不会自动改用系统版本。不绑定实例时选择「本机系统命令」或指定环境的系统命令，也可以单独选择配置类型。

例如 Node.js 填写入口脚本和程序参数；Java 主类模式填写类路径和主类，需要编译时在准备步骤中加入模板构建，填写源文件和输出目录，将输出目录加入类路径。Go、C、C++ 等填写源文件和可执行文件路径，在准备步骤中加入模板构建；在类 Unix 环境运行当前目录中的产物要写 `./程序名`。本机结构化参数直接传给程序，通用 Windows 命令通过批处理脚本执行，容器命令由目标内的 `sh -lc` 执行。

### 自动识别项目

看板空态与没有已保存配置的编辑器（包括空白新建草稿）都提供带文字的「自动识别项目」入口；编辑器已有已保存配置时不再常驻该文字按钮，更多菜单里仍提供识别入口。该功能只读识别当前工作区，按工程类型列出可添加的运行方式。识别结果提供「语言类型」与「文件夹」两个独立分组开关，默认均开启：两者都开启时语言组内嵌多层文件夹树；只开语言时语言组直接列出条目；只开文件夹时呈现顶层文件夹树；都关时平铺全部结果。文件夹树显式包含「项目根目录」，外部路径作为独立节点，无法判断语言或目录的项归入末尾「其他」；完整结果不会被分组截断。语言组以按语言区分的分类识别色、代码图标与浅色标题带标识，文件夹森林根使用文件夹图标，其余文件夹以缩进和引导线表达层级；颜色只辅助识别，组名、图标与树形同时可读，选中和焦点使用宿主业务蓝，主操作按钮保持宿主品牌色。各层分组标题显示名称与总条目数，存在无法添加项时补充可添加数，存在部分选中时补充已选数，全选且不存在无法添加项时保持单行，并可折叠、展开。每个有可添加项的分组提供三态选择框，只作用于当前筛选结果中该组子树的可添加项（包含折叠后代），已在看板中或缺少标识的项不参与，父组与子组状态联动。支持搜索、全选/取消全选，默认勾选尚未在运行看板中的项，勾选或按组选择后点「添加 N 个运行配置」批量写入。可添加条目左侧用方形复选框勾选，与组选框保持同一形态；已在看板中的条目不显示勾选框，但保留同宽占位以对齐标签；语言类型与文件夹分组开关保持开关形态。识别请求使用 NDJSON 流式返回进度，面板在识别中约每秒更新当前查看的目录、已查看目录数、已发现运行方式数与已用时；已完成或停止后进度行消失。搜索只影响显示，命中分组自动展开，清空搜索恢复筛选前的折叠状态；全选/取消全选作用于当前筛选结果中的可添加项（包含已折叠分组内的项）。按组选择只变更当前筛选结果中该组子树的可添加项（包含折叠项），父组与子组状态联动；切换分组开关或折叠不改变已选与导入集合，也不发起扫描请求，导入仍包含所有已选项（含未显示项）。分组开关在本次编辑器打开期间保留；关闭扫描清空折叠，重新识别保留仍存在组的折叠。重新识别时仍可新增的项保留上次选择；重新识别失败时保留上次结果并提示。已在看板中的语义配置不会重复添加；名称与现有配置或任务重名时自动使用「原名 副本」系列名称。批量添加在一次工作区事务内提交，校验或版本冲突失败时任务文件与配置账本都不改动；写入失败时按既有提交协议回滚，回滚未完成会在界面提示重新加载核对。添加成功后编辑器显示成功横幅，可继续修改或点「完成」返回看板。识别受目录深度、目录数、工程数、建议数与清单大小上限约束：目录、深度、工程数或建议数预算耗尽时提示结果被截断；部分目录或清单无法读取、单个清单超出大小上限时分别提示；入口或继承探测受预算、文件读取等限制而未完成时提示部分工程的入口探测未完成，它不等同于工程被省略；工作区本身不可读时显示失败原因。读取当前配置时沿用工作区既有迁移流程。

扫描只生成通用命令配置，不选择执行目标、不绑定 SDK，也不安装工具链。支持 package.json（npm/pnpm/yarn/bun 脚本）、Deno 任务、Python 包入口/Django/声明的 console scripts（PEP 621、setup.py、setup.cfg、Poetry）、Go 模块入口、Rust Cargo（含 `src/bin` 与 `[[bin]]`）、Java/Kotlin Spring Boot（Maven/Gradle，含父 POM 模块继承）、Maven exec 插件、Gradle settings include/project 定向作用域、自定义 projectDir、application 插件与简单变量 include、.NET（含最近一层 `Directory.Build.props` 与显式 Import 的 `OutputType` 继承）、PHP Composer 与 Laravel、Ruby on Rails/Rack、Elixir Phoenix、Scala sbt（含常见多模块 project 声明）、Dart/Flutter 与 Swift Package；没有工程清单的单文件 main 不在扫描范围内。根配置沿用默认工作目录，子目录路径使用 `${workspaceFolder}` 投影；Windows 上清单文件名按大小写不敏感匹配。执行前请确认目标环境里对应的工具命令可用。

## 停止阶梯

点一次「停止」由宿主终止它管理的进程范围，超时自动升级，不额外弹窗。
到了还确认不了进程已退出,落 `stop-unconfirmed-live`,由用户决定「放弃确认」。
展开面板或手动重新加载工作区时，仅重新确认当前工作区内未确认的记录。目标无法连接时，记录仍保持未确认，不能当成进程已退出。
等待时长按目标类型分级:本地与 WSL 直连 5 秒，SSH 主机和容器类优雅 10 秒、强制 15 秒。

**Windows 上这条阶梯退化为单级**:实测 Node 的 `SIGTERM` 处理函数在 Windows 不生效,
`kill('SIGTERM')` 直接终止进程,优雅期与强制升级的差别体现不出来。要验证完整的阶梯
需要在 POSIX 目标上跑。

插件卸载时停止接收新命令，并发终止正在执行的主命令和准备步骤，最多占用宿主 2 秒的退出等待时间。只收到外壳退出通知不算整棵进程树退出。本地命令经宿主确认范围已空后，下一次加载可凭同一轮的退出回执解除未确认状态。没有回执时不会凭旧 PID 补杀，也不会自动拉起第二份实例。先检查目标上的实际进程，确认已退出后再选「放弃确认」。宿主被强制结束时能否回收子树取决于执行通道，尤其不能据此推断远程服务和容器已经停止。

## Agent 工具

宿主只注入两个 action 模式工具,均默认折叠。动作定义与原有业务校验以 `src/lib/toolface.mjs` 的
`ACTIONS`/`SPEC` 为源码索引,工具层只负责通用槽位归一:主目标映射到旧动作的目标 id,
`query` 按动作白名单转成动作参数或只读筛选参数,`data` 承载配置写负载与一次性命令对象。

| 工具名 | 职责 | 顶层参数 |
|---|---|---|
| `runner_run` | 运行程序:启停、重启、日志、运行记录、扫描分段、SDK 与环境;以及本机一次性命令 `exec` | `action` `id` `query` `data` |
| `runner_config` | 配置:扫描分段、查看 SDK 与环境、保存/删除/复制配置 | `action` `id` `query` `data` |

- 两个工具都只有 `action` 必填,顶层参数不超过 7 个;两个工具字段不要求对齐.
- `id` 是主目标 id(非空字符串):`start` 填配置 id,`stop`/`restart`/`log`/`run.clear`/`run.abandon`
  填运行记录 id,`config.delete`/`config.duplicate` 填配置 id;其他动作不接受 `id`.
- `query` 是 URL 查询串(`URLSearchParams` 解析,`key=value&key2=value2`),只允许动作白名单字段:
  未知字段、重复字段、格式错误与类型/取值错误都会在业务层之前拒绝.
- `runner_run` 的 `data` 是 `object`,只允许 `exec`(一次性命令对象:必填非空 `command`,可选 `args` 字符串数组、`options.cwd`/`options.env`、`timeoutMs` 正整数);其他运行动作不接受 `data`. `exec` 在本机发起并以当前工作区为默认目录;`options.cwd` 与配置一致可用相对或绝对路径,不是文件系统沙箱. `exec` 成功不写配置文件、任务文件或运行记录,只在当前进程内看板的 `byAiOnce` 分组留下只读临时任务,重启宿主不恢复.
- `runner_config` 的 `data` 是 `object`,只允许 `config.save`(配置内容对象,必填,至少含非空 `label` 与 `command`,参数放 `args` 字符串数组;可带 `options.cwd`/`options.env`)与
  `config.duplicate`(可选 `{ "label": "新名字" }`);其他配置动作不接受 `data`. `help` 的 `parameters.data.fields` 列出字段与必填性.
- **AI 默认分组**:`runner_config` 的 `config.save` 新建配置且未显式提供 `group` 时默认归入 `byAi` 并补建分组元数据;更新已有配置时保留原分组,显式提供 `group` 时按提供值保存. `config.duplicate` 的副本默认归入 `byAi`. 面板保存与复制不套用 AI 默认分组.
- 不再接受 `params`、`configId`、`runId`、`force`、`confirm`、`expectedRevision`、`label`、
  `target`、`options`、`configuration`、`url` 等旧顶层字段.
- **help 携带动作**:`{ "action": "help" }` 默认等价于 `target=all`,返回本工具全部动作的完整说明;
  `{ "action": "help", "query": "target=start" }` 只返回单个动作.每条说明包含 `action`、描述、
  字段、query 白名单、示例与错误.
- **工作区隔离**:工具只能操作执行会话当前工作区,不接受显式 `workspace` 或 URL 目标地址参数.
  `list` 只返回当前工作区的记录,且只探测该工作区的未确认记录;`stop`、`restart`、`log`、`run.clear`、
  `run.abandon` 遇到属于其他工作区的 `runId` 时返回 `workspace/unavailable` + `workspace-mismatch` 且不改变记录.
  无工作区时 `list`、`scan`、`start`、`exec`、`stop`、`restart`、`log`、`run.clear`、`run.abandon` 与配置动作都返回
  `workspace/unavailable`;`help`、`sdks`、`environments` 不依赖工作区.
- **长期任务优先 `runner_run`**:长期或常驻任务优先用 `runner_config` 的 `config.save` 保存配置,再由 `runner_run` 的 `start` 启动并用 `log` 读日志;不要用 shell 工具的 `run_in_background` 后台运行参数代替. 一次性命令仍用 `exec`(只执行一次但耗时较长时也适用).
- **添加后运行常驻配置**:先用 `runner_config` 的 `config.save` 保存配置(`data` 至少 `{ label, command }`,参数放 `args`),从返回的 `config.configId` 取 id,再用 `runner_run` 的 `start` 启动,之后把 `start` 返回的 `runId` 作为 id 用 `log` 读日志;只想临时执行一次且不保存配置时用 `runner_run` 的 `exec`,它以当前工作区为默认目录在本机阻塞执行,返回退出码与 `stdout`/`stderr`,不产生运行记录,当前进程内看板在 `byAiOnce` 分组显示只读临时任务.
- **exec 边界**:`exec` 输出按每条流各自的命名常量上限保留末尾并置 `stdoutTruncated`/`stderrTruncated`;超时后请求宿主终止托管进程范围并等待确认,确认成功返回 `timedOut:true`,确认失败返回 `ok:false` + `code=internal`(`reason=stop-unconfirmed` 或 `exit-unconfirmed`)并保留已收集输出.
- 常用调用示例:
  - `{ "action": "config.save", "data": { "configId": "svc", "label": "svc", "command": "npm", "args": ["run", "dev"] } }`(随后用返回的 `config.configId` 调 `{ "action": "start", "id": "svc" }`;省略 `configId` 时同样取返回的 `config.configId`)
  - `{ "action": "exec", "data": { "command": "npm", "args": ["test"] } }`
  - `{ "action": "start", "id": "<configId>" }`
  - `{ "action": "stop", "id": "<runId>", "query": "force=true" }`
  - `{ "action": "log", "id": "<runId>", "query": "afterByte=0&limitLines=200&runSeq=2" }`
  - `{ "action": "run.clear", "id": "<runId>", "query": "confirm=true" }`
  - `{ "action": "list", "query": "state=running&lang=go&limit=20" }`
  - `{ "action": "scan", "query": "part=configs&lang=go&limit=20" }`
  - `{ "action": "config.save", "data": { "label": "svc", "command": "node", "args": ["server.js"] }, "query": "expectedRevision=3" }`
  - `{ "action": "config.duplicate", "id": "c1", "data": { "label": "copy" }, "query": "expectedRevision=4" }`

`runner_run` 动作:

| 动作 | 参数 |
|---|---|
| `help` | `query.target` 可选:动作名或 `all`;省略等价于 `all` |
| `list` | `query`:可选 `state`、`configId`、`lang`、`limit`(1..100,默认 20)、`offset`(默认 0). `lang` 按配置 `sdkProfileId` 匹配. 返回 `runs,total,offset,limit,truncated,nextOffset`;探测预算为 5 秒,轮询间隔建议至少 10 秒. |
| `start` | `id`=配置 id(来自 `runner_config.config.save` 返回的 `config.configId`) |
| `exec` | `data`=一次性命令对象(必填):`command` 必填非空字符串、`args` 字符串数组、`options.cwd`/`options.env`、`timeoutMs` 正整数(省略使用默认超时);在本机以当前工作区为默认目录执行(`options.cwd` 可覆盖,不构成文件系统沙箱),不保存配置、不产生运行记录;当前进程内看板在 `byAiOnce` 分组显示只读临时任务,不写盘且重启不恢复. 返回 `command,args,exitCode,signal,timedOut,elapsedMs,stdout,stderr,stdoutBytes,stderrBytes,stdoutTruncated,stderrTruncated`;非零退出仍返回成功结果并给 `exitCode`,超时后等待宿主确认终止托管范围,成功返回 `timedOut:true`,确认失败返回 `internal`(`stop-unconfirmed`/`exit-unconfirmed`)并保留已收集输出 |
| `stop` | `id`=运行记录 id;`query.force` 可选 `true/false` |
| `restart` | `id`=运行记录 id |
| `log` | `id`=运行记录 id;`query` 可选 `afterByte` `beforeLine` `limitLines` `runSeq`(整数) |
| `scan` | `query.part` 可选 `summary`(默认)、`configs`、`groups`、`unowned`、`suggestions`. `configs` 支持 `group`、`lang`、`limit`、`offset`;`suggestions` 支持 `lang`、`limit`、`offset`;`groups`/`unowned` 支持 `limit`、`offset`. 默认只给 summary 计数,不返回全量. `suggestions` 使用项目扫描,`lang` 按建议 `kind` 匹配. |
| `sdks` | `query`:可选 `type`、`source`、`available`(true/false)、`limit`(默认 20)、`offset`;返回分页字段. |
| `environments` | `query.section` 默认 `summary`;可选 `wsl`/`docker`/`remote`;只有 `remote` 接受 `limit`/`offset`(默认 20). 概览不探测远端,不返回全量列表. |
| `run.clear` | `id`=运行记录 id;`query.confirm=true` 才执行 |
| `run.abandon` | `id`=运行记录 id;`query.confirm=true` 才执行 |

`runner_config` 动作:

| 动作 | 参数 |
|---|---|
| `help` | `query.target` 可选:动作名或 `all`;省略等价于 `all` |
| `scan` | 与 `runner_run.scan` 相同的分段、筛选与分页约定 |
| `sdks` | 与 `runner_run.sdks` 相同的筛选与分页约定 |
| `environments` | 与 `runner_run.environments` 相同的 section/分页约定 |
| `config.save` | `data`=配置内容对象(必填,至少含非空 `label` 与 `command`,参数放 `args` 字符串数组;新建且未提供 `group` 时默认归 `byAi` 并补建分组,更新已有配置时不改 `group`),`query.expectedRevision` 可选(非负整数);返回的 `config.configId` 用作 `runner_run.start` 的 `id` |
| `config.delete` | `id`=配置 id,`query.expectedRevision` 可选 |
| `config.duplicate` | `id`=配置 id,`data` 可选且只允许 `{ "label": "..." }`,副本默认归 `byAi`,`query.expectedRevision` 可选 |

工作区由工具从当前会话自动获取,不接受显式 `workspace` 或 URL 目标地址参数;工具的记录与资源范围限于当前工作区,`exec`/配置的 `options.cwd` 可指定工作区外的工作目录(不构成文件系统沙箱).
被拒绝的请求不产生 `runId`、不改变徽章、不触碰日志文件;`exec` 的被拒请求不启动进程,成功执行也不保存配置、不产生运行记录,只在当前进程内看板的 `byAiOnce` 分组显示只读临时任务(重启不恢复,不参与拖动、运行或写盘操作,分组折叠仅本地生效).
`log` 不接受 `pattern` 参数:按内容搜索走面板的搜索条与深度搜索,不是 Agent 动作。

## HTTP 路由

前缀 `/api/dsh-run-dashboard`,每个处理器首行经共享 route-gate 回问宿主 `webserver/authorize` bail 事件(`ctx.bail` 缺失的精简上下文放行;`allow` 须携带存活 `peer`;`deny` 按其 4xx/5xx 状态码回纯文本,非法值收敛 403,闸门抛错按拒绝处理),写方法再做 Origin↔Host 同源校验与 JSON content-type 校验。
路由表以 `src/routes.mjs` 顶部的 `ROUTES` 常量为唯一出处,本文件不逐条复制。常用子集:

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/health` | 能力与数据目录 |
| GET/POST | `/runs` | 运行记录快照 / 启动 `{configId}` |
| POST | `/runs/:runId/stop` | 停止,可选 `{force:true}` |
| POST | `/runs/:runId/restart` | 重启 |
| POST | `/runs/:runId/abandon` | 放弃确认 |
| DELETE | `/runs/:runId` | 清理记录 |
| GET | `/runs/:runId/log` | 读日志,`afterByte`/`beforeLine`/`limitLines`/`runSeq` |
| GET | `/events` | 帧通道(SSE) |
| POST | `/runs/:runId/search`、`/search/page`、`/search/context`、`/search/release` | 深度搜索:发起、翻页、上下文、释放 |
| GET | `/scan` | 当前工作区的配置与 revision。面板展开和手动重载时带 `probe=1`，读取成功后探测该工作区的未确认记录；普通读取不探测 |
| POST | `/configs/scan` | 只读扫描当前工作区的工程，返回带存在标记的配置建议 |
| POST | `/configs/import` | 按建议 key 批量添加配置，跳过语义已存在项 |
| POST/DELETE | `/configs` | 保存 / 删除配置 |
| GET/POST/DELETE | `/targets`、`/sdks`、`/docker-servers` | 执行目标、SDK 与连接 |
| GET/POST | `/settings` | 读取与保存日志内存上限 |
| GET | `/settings?recover=1` | 在容量之外返回同一份设置的目标、SDK、模板、连接目录与宿主平台，用于修复后重读 |

## 干净停用

- 缺 `webServer`:整个 fiber 不激活。
- 缺 `subprocess`:执行面停用,只保留健康面,打日志不抛错。
- 缺 `tools`:Agent 工具面不注册,面板照常。

## 日志内存边界

日志分页按 UTF-8 文本计，每页最多 256 KiB。深搜为保留 JavaScript 正则的整行语义，单行用于匹配的原始字节超过 32 MiB 时返回 `snapshot-limit`，不返回不完整的搜索结果；可直接查看原始日志。这个保护独立于日志保留窗口和每个面板最多 4 个活跃快照的限制，不是服务进程的总内存上限。

## dsh 版本兼容

按仓库动态窗口验证(`scripts/compat/window.mjs`),不预置任何固定版本槽:主测 = 渠道 dist-tag 最新 rc,完全适配口径;基线 = npm latest,不崩溃底线口径;主测与基线同版时收敛单槽。本包声明 `dsh.hostMin = "0.2.2-rc.1"`(保留旧宿主路径,2026-12-26 旧宿主兼容裁剪未移除),所有 `@deepseek-ai/dsh*` peer 范围接受当前窗口与 0.4.0-alpha.1、不设排除新宿主的上界。2026-12-26 实算窗口为主测 0.3.0-rc.5(full PASS;当轮登记,12-26 result 当前缺失待补证)/基线 0.3.0-rc.4(crash-only PASS);另以 `DSH_COMPAT_VERSIONS=0.4.0-alpha.1` 实测 full PASS,manifest 已登记 `dsh.compatibility.dshReleases["0.4.0-alpha.1"]="compatible"`。逐轮实测结论见 [兼容性测试.md](./兼容性测试.md)。

## 测试

```
npm test
```

默认测试只用临时目录与真实本机子进程,不接触远程,不启动容器。
`node --test test/builtin-sdk-profiles.test.mjs` 检查 34 项内置定义的参数、必填项和可选项。
`node scripts/test-sdk-toolchains.mjs` 用**本机已安装**的工具链实际运行 Node.js、Python、Perl、Bash、Go、C、C++、Java 主类与 JAR、C#、F#、Zig 样例,不安装软件、不下载依赖,缺少对应版本命令时标记跳过。模板检查不等于每种语言都已在真实环境编译运行。
`node scripts/test-containers.mjs` 显式运行 WSLC 本机容器测试。远程容器测试默认关闭；启用时须同时设置 `DSH_TEST_REMOTE_CONTAINERS=1` 和 `DSH_TEST_REMOTE_HOST`，后者应为已授权、已验证主机密钥的 SSH 测试主机名或别名。指定后连接失败会令测试失败，不算跳过。

风格:每个模块旁边一份 `test/*.test.mjs`,先写断言再写实现。
`npm test` 同时最多跑 3 个测试文件，每个 Node 测试进程的 V8 老生代限制为 256 MiB。
这是回归保护，不是进程总内存上限；Buffer、原生分配和被测子进程另计。测试应自行释放资源并自然退出。
模拟宿主派生的 Node 样本会检查测试进程是否还在，并设有两分钟的兜底寿命。这只约束测试样本，不限制面板里真正运行的服务。
挂载 React 的测试从 `./helpers/dom-assert.mjs` 导入 `assert`，直接比较节点身份时只报告节点摘要。
比较节点列表时先取长度或所需的属性，不把整棵组件树交给 `deepEqual` 展开。
