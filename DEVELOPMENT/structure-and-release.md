# 包结构与版本、发布

## 包结构与版本

- 插件一律位于 `packages/<包名>/`,npm 名为 `@mzzsfy/<包名>`,包清单 = `packages/` 下带 package.json 的目录,自动发现,不手工维护清单
- 版本语义:feat → minor,fix/style → patch;breaking(refactor! 等)在 0.x 走 minor、1.x 走 major;普通 refactor 触及功能面随 fix 走 patch,docs/chore 不单独占版本位;本地 manifest 版本只允许 大于等于 线上(发布脚本强制)
- `package-lock.json` 永不入库(.gitignore 已忽略);仓库根 package.json 是唯一解析桥(private,不发布,不参与任何包的 npm 包内容):宿主 peer 同源包钉版、playwright 测试依赖、以及各包 dependencies 外部依赖并集(工作副本经 junction realpath 解析时的唯一稳定锚点,见 profile-link.md),新 clone 在仓库根 `npm install --legacy-peer-deps` 一次装齐(宿主 peer 跨代际冲突需该标志,同 [dev-loop.md](dev-loop.md) 第 1 步);插件各包独立,包内 node_modules 不承担运行态依赖解析
- 新增插件包:目录骨架 `package.json` + `cordis.patch.yml` + `src/`(或 `lib/`)+ `test/` + `README.md`;manifest 最小集 = name/version/type:module/main/exports(带 client 的包含 `"./client"` 子路径)/scripts(test)/engines/files 白名单,dsh 扩展字段(bundle.patch、client.platform/inject、compatibility.dshReleases、hostMin)与 README 各节以 `packages/dsh-boss-simulator` 为完整参照先例;L3 功能面测试需建包内 `兼容性测试.md`(分层模板见任一现有包,如 dsh-auto-trust-all);所有包(含公共依赖包与数据包)均须有 `兼容性测试.md`,无豁免
- 新建修改包后需要同步更新所有文档:根 README 插件一览表、包 README、兼容性测试.md、settings-nav-icons 的 NAV_ICON 声明(新增生产者即纳入其契约测试)、声明 hostMin 的包确认根 README 兼容性节声明包清单同步

## 发布(唯一入口;版本范围以线上 registry 实测为准,git tag 仅为本地发布记录)

```
node scripts/publish.mjs <包名...|all> [--bump patch|minor|major] [--skip-test] [--dry-run]
```

传一个或多个 `packages/` 下的目录名，用空格分隔。重复目录只处理一次。若两个选中目录的 `package.json` 声明相同的 npm `name`，整批拒绝发布。`all` 表示全仓，不能与包名混用。脚本只按选中范围内 manifest 的 `dependencies` 排序，库先于消费方，范围外的依赖不会自动加入。

### 确定发版范围：只认线上版本,不认 tag 与记忆

**判断一个包要不要发,唯一可靠的依据是"本地 manifest 版本 与 registry 线上最新版本"的实测比对。tag 和记忆都不能用来定范围。**

- **禁止把 tag 当事实源推论"已发布"。** tag 是本地记录,不是 registry 状态。上传失败、认证中断、写 tag 失败都会留下"tag 打过了但线上没有"的状态;反过来开发过程中顺手改高的 manifest 版本又会让"tag 之后无改动"看起来像没事。两种情况 tag 都和真相不符。
- **禁止凭记忆或对话上下文判断。** 之前认定某包"刚发过""没改过"而跳过,已经反复漏包(settings-nav-icons 0.6.3、turn-notify 0.17.0 与 0.18.1、usage-dash 0.19.2→0.20.0 攒了 18 个提交才被发现)。记忆会过期,压缩后的上下文尤其不可信。
- **实测口径**:逐个包查 `npm view @mzzsfy/<包> version --registry https://registry.npmjs.org`(未发布则无输出),与本包 `package.json` 的 `version` 比。**本地 > 线上 = 有未发的提交**,无论 tag 是否指向当前 HEAD、无论工作区是否干净。本地 = 线上时才有资格讨论"tag 之后有没有新提交"。
- **范围核对要全量。** 用户说"检查一下"时,对 `packages/*/package.json` 全部执行上面的比对,不做任何预筛;发现本地高于线上就列入待发,并逐包看 tag 之后的提交确定升位档次。

### 确定各包版本

| 本地版本与线上版本 | 准备动作 |
| --- | --- |
| 线上查无此包（404），或本地高于线上 | 使用已提交的本地版本，忽略 `--bump`。若本地已有待发版本的 tag，则中止以免重复上传，按下文核对 registry 可见性。 |
| 本地低于线上 | 拒绝发布，防止版本回退。 |
| 两者相同，传了 `--bump` | 对范围内所有同版本包强制升同一位，即使上次 tag 后没有新提交。各包需要不同升位时，先分别提交目标版本，再不带 `--bump` 一起发布。 |
| 两者相同，未传 `--bump` | 检查该版本的本地 tag。tag 后包目录无新提交则跳过，有新提交则拒绝并提示按上文版本语义选升位。缺少 tag 则拒绝，由维护者核对 registry tarball 与可还原的历史提交后恢复。 |

### 准备、上传与恢复

脚本在准备前先查询 npm 登录身份：`npm whoami --registry https://registry.npmjs.org`，成功则输出登录用户名，未登录、凭据失效、网络失败或输出为空即中止，此时尚未运行公共依赖检查、测试、升位、提交或打包。`--dry-run` 同样执行该查询。

1. **全批准备，完成后才允许上传。** 公共依赖检查 `check-common-tools.mjs` 对所有范围生效。指定目录时，脚本先按依赖序逐包完成洁净门、版本枚举闸门与线上版本判定，再把各包的 `npm test` 并发运行(并发上限 `PACKAGE_TEST_CONCURRENCY`)，全部通过后才回到依赖序做升位提交与打包。各包 `npm test` 以各包 scripts.test/pretest 为准，默认不启动真实宿主服务器；真实浏览器用例原则上在 `npm run test:e2e`(见 [dev-loop.md](dev-loop.md))，当前已登记例外/缺口是 dsh-settings-nav-icons 在默认 `npm test` 内运行真实 Chromium（未迁入 test/e2e，发布环境须具备 chromium/chrome），以及 dsh-boss-simulator/test/browser 的 Chromium 用例未接默认测试或 CI 聚合（手工 `test/browser/run.mjs` 驱动，见 dev-loop）；显式指定目录时缺失或空白的 `test` 脚本拒绝发布，`all` 模式跳过低无脚本包，`--skip-test` 仅显式豁免。任一包测试失败时等齐在途测试后整批零上传，输出列出失败包名。只有 `all` 先运行全仓 `node scripts/aggregate-tests.mjs --rounds 1`，再逐个测试有有效脚本的待发包。`--skip-test` 仅显式豁免聚合与包测试，脚本会警告，公共依赖检查仍强制执行，不得作为常规提速方式。`--dry-run` 预览不运行这些测试或公共依赖检查，也不改版本、打包、上传或打 tag。
2. 脚本逐包检查源码洁净、过版本枚举闸门并查询线上版本，决定是跳过还是准备发布。目标目录内有修改、暂存或未跟踪文件即拒绝，`--dry-run` 也要求洁净。待发包通过测试后，脚本按需升位并单独提交该包版本改动，打包前再复检洁净。`npm pack --ignore-scripts` 只应打入已跟踪文件。系统临时目录保留每包的 `.tgz` 和 `release.json`，后者记录打包时的 commit、文件清单与 SHA-512 integrity。**准备失败时本次零上传**，但已生成的本地版本提交仍在。若脚本自动升位 `dsh-common-tools`，还会在首个包上传前复核库的新版本与消费方 `dependencies` 范围是否匹配。复核失败同属准备失败。修复失败项后，逐包核对现有提交与目标版本，补齐仍需升位的包再继续。
3. **连续上传，逐包打本地 tag。** 在交互终端（AI 使用 `terminal` 工具）运行，按 npm 提示在浏览器完成 2FA。在网页选择五分钟内记住操作后，同一 IP、同一凭据的后续上传可复用认证，是否复用及实际可发包数由 npm 决定。脚本按依赖序连续调用交互式 `npm publish`，上传准备好的原 `.tgz`，禁用发布生命周期脚本。每包成功即把轻量 tag `@mzzsfy-<包>-v<版本>` 打在该包 `release.json` 记录的 commit 上。整批上传结束后才回读 registry 展示版本，CDN 传播延迟不改变 `npm publish` 的成功结果。
4. **上传或写 tag 失败时立即停止后续上传，保留已上传的包。** 按以下状态处理，再用**原范围、不带 `--bump`** 重跑。已上传且 tag 后包目录无改动的会跳过，其余待发包使用已准备的版本。带回原 `--bump` 会使已成功的同版本包再次升位。
   - 已确认失败的包未上传，可直接按原范围去掉 `--bump` 重跑。若上传结果不确定，先依据该次发布输出、`release.json` 和本地 tag 核对 registry 上该版本的内容。刚上传时可能还不可见，单次旧值或 404 不能证明未上传。
   - 已知上传成功（包括写 tag 失败），或线上已有同版本但本地缺 tag，等该版本可读后，将 registry tarball 的 SHA-512 与 `release.json` 的 integrity 比对。确认输出中指定的打包 commit 后，将缺失的 tag 恢复到该 commit。
   - 本地已有待发版本 tag，registry 仍显示旧版本或返回 404：脚本中止，避免在 CDN 传播期间重复上传。先确认该版本在线可见，再重跑。

维护者负责推送 main 与 tag。发版后重跑 `node scripts/dev-link.mjs all`，让 profile 依赖行追上线上新版本。

公共依赖包 `dsh-common-tools` 发 patch 时只发库本身，全部消费方（当前 10 个包）的 `dependencies` 浮动在同一 minor（当前 9 包为 `^0.5.0`，dsh-usage-dash 为 `^0.5.3`）。改帧集合或导出形状属于破坏性变更，须将库及抬升依赖范围的消费方同批选中，让新消费方安装时能解析到库。见[公共 client 依赖包规约](client-dependency.md)。

### 版本枚举包的发版前自动纳表

历史上 `dsh-shared-terminal` 曾用精确版本枚举约束功能面，该包已由 DSH 官方持久终端工具替代并删除，原登记的枚举位置与包内白名单一并清理；`scripts/compat/enum-check.mjs` 保留脚本及其夹具测试，但 `ENUMERATIONS` 目前为空，后续若新增枚举包须在脚本中显式登记该包。发布流程仍保留该闸门骨架，无枚举登记的包直接跳过：

- 触发点:`scripts/publish.mjs` 的发布范围洁净门之后、线上版本判定之前;仅对 `scripts/compat/enum-check.mjs` 登记了枚举的包执行,其他包跳过。
- 检测:`enum-check <包> --check` 经 `packages/dsh-maintain/src/core.mjs` 的 `fetchDistTags` 取 alpha/next/latest 三渠道去重后的关注版本,与每个位置已枚举集合求差。退出码 `2` = 有 missing;`1` = 网络失败、锚点/格式漂移或包无枚举登记,直接中止发布,禁止猜测。
- 补齐:有 missing 时运行 `enum-check <包>`,按固定锚点机械插入(排序、去重、JSON 逗号规范化),随后跑 L1:包目录 `node --test "test/*.test.mjs"` + 仓库根 `node scripts/smoke-load.mjs`。通过后以 `chore(<包>): 纳表宿主版本 <版本>` 只提交改动文件,再继续版本判定——枚举变更按 fix 走 patch,同版本发布仍需显式 `--bump`。
- 失败语义:L1 失败 exit `3`,发布中止并保留已改文件供人工看 diff,不自动回滚;锚点缺失报错指出位置,更新脚本锚点前不得发布。
- 观测:发布日志打印 missing、补齐插入的版本与改动文件清单。
- 人工兜底:文档/夹具改版导致锚点漂移时,手工执行 `node scripts/compat/enum-check.mjs <包名> --check`(只报告、exit 2 表示待补)与去掉 `--check`(补齐 + L1)排查;`--dry-run` 只报告 missing,不改文件不提交;`--skip-test` 不豁免本闸门的 L1。`兼容性测试.md` 的实测记录段属历史证据,脚本不自动追加。
- 边界:关注版本只取 dist-tags 三渠道的当前最新版,跳过的中间版本不会被补;机械纳表不等于实测证据,新版本功能面结论仍以 L1/L3 与宿主升级回归为准。`dshReleases` 已登记 `unknown` 的版本按未纳表升级为 `compatible`;登记 `incompatible` 时闸门报错交人工,不静默覆盖。补齐后脚本会复检 missing 为空才跑 L1 并提交。
