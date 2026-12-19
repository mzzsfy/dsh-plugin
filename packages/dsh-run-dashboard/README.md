# @mzzsfy/dsh-run-dashboard

运行看板:在 DSH 宿主进程内启停工作区里的长驻服务,并把它们的原始输出按字节落盘、按字节读回。

## 它做什么

- **一个中央面板**:列出所有运行实例,每行一个徽章、一组按钮(启动/停止/强制停止/重启/日志)。
- **配置就是 VS Code 任务**:每条配置在 `<工作区>/.vscode/tasks.json` 里有一段任务块,用户在 VS Code 里也能看到、能跑。
- **原始日志落盘**:每个配置一个日志文件,写入位置之后的字节才读,不经过二次格式化。
- **一个 Agent 工具**:`run_dashboard`,动作名与参数固定,详见 `action=help`。

## 数据在哪

| 内容 | 位置 |
|---|---|
| 配置账本 | `<工作区>/.vscode/dsh-tasks.json` |
| 配置投影(用户可改) | `<工作区>/.vscode/tasks.json` |
| 运行记录 | `<DSH_HOME>/dsh-run-dashboard/runs.json` |
| 原始日志 | `<DSH_HOME>/dsh-run-dashboard/logs/<工作区哈希>/<configId>.log` |

数据目录可用环境变量 `DSH_RUN_DASHBOARD_DATA_DIR` 覆盖(隔离测试用)。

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
| 运行中 | `running` |
| 已停止 | `exited` `stopped` `failed-spawn` `failed-beforeRun` `failed-build` `failed-exit` |

两个未确认态(`stop-unconfirmed-live`、`stop-unconfirmed-cleanup`)挂在「已停止」上,
但按钮语义不同:前者还能继续强制停止,后者不能再碰。

**`building` / `failed-build` / `failed-beforeRun` 由准备阶段驱动**:配置带 `build` 时,
启动先跑构建命令,期间状态是 `building`,构建失败落 `failed-build`;`beforeRun` 的前置命令
失败落 `failed-beforeRun`。两个字段都没有时准备阶段直接跳过,状态不经过 `building`。

## 执行目标

命令可以送进五种环境,目标定义存宿主数据目录的 `settings.json`,工作区文件里只留 `targetId` 引用。

| 类型 | 承载 | 说明 |
|---|---|---|
| `local` | 本机进程 | 可绑定 SDK 条目,SDK 的 bin 目录前置到 `PATH` |
| `wsl-bare` | WSL 发行版 | `wsl.exe -d <distro> sh -lc`,不用容器 |
| `wslc` | 本机 wslc 容器 | 每次 `--rm`,工作区挂进 `cwd` |
| `docker-local` | 本机 docker | 同上,卷由目标声明 |
| `docker-remote` | SSH 到持有机跑 docker | 卷用持有机上的路径,不能用本机路径 |

目标 ID 由「类型 + 规范化参数」哈希得到,同参数必然同 ID,所以重复提交只会复用、不会建重。
绑定 SDK 的目标在 bin 目录不存在时不可运行(`target/unavailable`,原因 `sdk-unavailable`),
装好 SDK 后同一个条目自动可用。

**Windows 本地目标的偏差**:文档写的是经 `cmd /c` 执行,但实测 `cmd /c` 在 Node 的 `spawn`
下会把子进程退出码吞成 0,而 `failed-exit` / `failed-build` 的判定完全依赖退出码。所以
Windows 本地目标改为按 CRT 规则把命令行拆成 argv 直接执行,不支持管道与 `&&`。
容器与远程目标仍然经目标内的 `sh -lc`,那里没有这个问题。

## 停止阶梯

点一次「停止」由宿主终止它管理的进程范围，超时自动升级，不额外弹窗。
到了还确认不了进程已退出,落 `stop-unconfirmed-live`,由用户决定「放弃确认」。
等待时长按目标类型分级:本地与 WSL 直连 5 秒,容器类(含远程)优雅 10 秒、强制 15 秒——
销毁一个容器比杀一个进程慢。

**Windows 上这条阶梯退化为单级**:实测 Node 的 `SIGTERM` 处理函数在 Windows 不生效,
`kill('SIGTERM')` 直接终止进程,优雅期与强制升级的差别体现不出来。要验证完整的阶梯
需要在 POSIX 目标上跑。

插件卸载时停止接收新命令，并发终止正在执行的主命令和准备步骤，最多占用宿主 2 秒的退出等待时间。只收到外壳退出通知不算整棵进程树退出。本地命令经宿主确认范围已空后，下一次加载可凭同一轮的退出回执解除未确认状态。没有回执时不会凭旧 PID 补杀，也不会自动拉起第二份实例。先检查目标上的实际进程，确认已退出后再选「放弃确认」。宿主被强制结束时能否回收子树取决于执行通道，尤其不能据此推断远程服务和容器已经停止。

## Agent 工具

工具名 `run_dashboard`,默认折叠,需要时调 `action=help` 拿动作表。

| 动作 | 参数 |
|---|---|
| `help` | 无 |
| `list` | 无 |
| `start` | `configId` |
| `stop` | `runId`,可选 `force` |
| `restart` | `runId` |
| `log` | `runId`,可选 `afterByte` `beforeLine` `limitLines` `runSeq` `pattern` |
| `scan` | 无 |
| `config.save` | `configuration`,可选 `expectedRevision` |
| `config.delete` | `configId`,可选 `expectedRevision` |
| `run.clear` | `runId`,`confirm: true` |
| `run.abandon` | `runId`,`confirm: true` |

工作区由工具从当前会话自动获取,不接受显式 `workspace` 参数。
被拒绝的请求不产生 `runId`、不改变徽章、不触碰日志文件。

## HTTP 路由

前缀 `/api/dsh-run-dashboard`,每个处理器首行回问宿主闸门,并做 Origin↔Host 同源校验与 JSON content-type 校验。

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/health` | 能力与数据目录 |
| GET | `/runs` | 全部运行记录摘要 |
| POST | `/runs` | 启动 `{configId}` |
| POST | `/runs/:runId/stop` | 停止,可选 `{force:true}` |
| POST | `/runs/:runId/restart` | 重启 |
| POST | `/runs/:runId/abandon` | 放弃确认 |
| DELETE | `/runs/:runId` | 清理记录 |
| GET | `/runs/:runId/log` | 读日志,`afterByte`/`limitLines` |
| GET | `/scan` | 当前工作区的配置与 revision |
| POST | `/configs` | 保存配置 |
| DELETE | `/configs?configId=` | 删除配置 |

## 干净停用

- 缺 `webServer`:整个 fiber 不激活。
- 缺 `subprocess`:执行面停用,只保留健康面,打日志不抛错。
- 缺 `tools`:Agent 工具面不注册,面板照常。

## 日志内存边界

日志分页按 UTF-8 文本计，每页最多 256 KiB。深搜为保留 JavaScript 正则的整行语义，单行用于匹配的原始字节超过 32 MiB 时返回 `snapshot-limit`，不返回不完整的搜索结果；可直接查看原始日志。这个保护独立于日志保留窗口和每个面板最多 4 个活跃快照的限制，不是服务进程的总内存上限。

## 测试

```
npm test
```

风格:每个模块旁边一份 `test/*.test.mjs`,先写断言再写实现。
`npm test` 同时最多跑 3 个测试文件，每个 Node 测试进程的 V8 老生代限制为 256 MiB。
这是回归保护，不是进程总内存上限；Buffer、原生分配和被测子进程另计。测试应自行释放资源并自然退出。
模拟宿主派生的 Node 样本会检查测试进程是否还在，并设有两分钟的兜底寿命。这只约束测试样本，不限制面板里真正运行的服务。
挂载 React 的测试从 `./helpers/dom-assert.mjs` 导入 `assert`，直接比较节点身份时只报告节点摘要。
比较节点列表时先取长度或所需的属性，不把整棵组件树交给 `deepEqual` 展开。
