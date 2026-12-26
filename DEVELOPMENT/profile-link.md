# profile 链接(开发态,唯一合法形态)

profile 位于 `~/.dsh/profiles/web`。dev-link 的挂载实现为 Windows junction(`mklink /J`)且 profile 路径取 `USERPROFILE`——**仅 Windows 宿主可用**;CI(linux)不经 dev-link,以钉版解析桥 + @mzzsfy 符号链接桥等效承载。合法状态只有一种,禁止第三种:

1. **已发布包依赖行 = semver**:线上已有版本的包,profile 的 package.json 中依赖行必须是 `^线上最新版`,禁止 `link:` / 本地路径
2. **未发布包依赖行 = file 协议**:线上 404 的包,依赖行由 dev-link 自动写为 `file:<仓库>/packages/<包>`(不强制先发布;junction 照挂,线上出版本后重跑 dev-link 自动归一 ^latest)
3. **工作副本挂载 = junction**:`node_modules/@mzzsfy/<包>` 是指向仓库 `packages/<包>` 的 junction
4. **公共依赖包(manifest 无 dsh.bundle.patch,如 dsh-common-tools))= 无表层依赖行**:不写依赖行(任意形态残留由 dev-link 删除);安装与装载由消费插件 dependencies 声明承载——pnpm hoisted 布局把传递依赖实体安装到顶层 node_modules,dsh 启动 fallback 沿 bundles 依赖闭包补链兜底;junction 照挂工作副本保开发热更。junction(仓库工作副本)与 pnpm/fallback 安装实体是同一 npm 包的两种实体来源。禁止手工放置非脚本管理的目录

**操作唯一入口:**

```
node scripts/dev-link.mjs all          # 归一依赖行(查 npm 线上 latest,自动清 link:/file: 残留)+ 对账 dsh.profile.bundles + 挂 junction
node scripts/dev-link.mjs <包名>       # 单包模式:仅归一/对账/挂载/校验该包,清单内其他包不动
node scripts/dev-link.mjs all --unlink # 恢复纯 registry 版本
```

- 单包模式用于只想调试某一个包的场景(线上 404 的未发布包不会卡住 `all`:其依赖行自动写 file 协议,归一继续)。`all` 仍是日常默认,单包后其余包的终态不随之校验
- `dsh.profile.bundles` 由脚本对账(镜像官方 `dsh plugin` 的 reconcilePlugins 语义):清单内插件包且依赖行已声明即入层,公共依赖包或无依赖行即出层,本仓清单外条目不动;市场禁用清单(~/.dsh/profiles/web/.dsh-market/state.json)为额外否决,用户在市场关掉的包不回填装载层;dev-link 直写依赖行不经 `dsh plugin add`,装载层必须由本脚本补齐,否则装而不载;装载层变化不走热重载,重启 dsh 后生效。**市场禁用的包终态是"装而未载":依赖行照写、装载层不含、校验判通过**(仍在装载层才算与市场开关互搏);需装载先在市场启用再重跑
- 包内 dependencies 的外部依赖(非 @mzzsfy,如 ws / croner / lightweight-charts)由**仓库根解析桥**承载:工作副本经 junction realpath 解析,Node 自仓库路径逐级向上找 `node_modules`,`<仓库>/node_modules` 是唯一稳定锚点。`dev-link` 扫描包清单 dependencies 并集,缺失项装进临时目录后按"只补不覆盖"并入根 `node_modules`(不跑 `npm install` 重排既有的 pnpm/npm 布局与手工解析桥链接);根桥补齐失败时**不挂载 junction** 且终态校验判失败,不产出"看起来 link 了"的中间态。根 `package.json` 同步声明并集:新 clone 在仓库根 `npm install --legacy-peer-deps` 一次装齐,CI 的钉版安装步同样受该 manifest 影响。**日常开发与工作副本运行态的依赖来源只有根桥**;包内 `node_modules` 处于 profile pnpm 与宿主插件安装流程的重建/剪除路径上(实测被替换为 pnpm isolated 布局或整目录剪除),不作为依赖来源——`dsh-common-tools` 的 `ws` 曾因此在每次装插件后丢失,连带 6 个消费插件 `import` 失败、宿主启动失败。兼容性隔离工位(`scripts/compat`)仍以 installPackageExternals 向包内装 deps+devDeps,属该工位自有链路。devDependencies 不装不校验——构建/测试态依赖由 `scripts/install-externals.mjs` 承载(根桥只覆盖 dependencies);包测试 ERR_MODULE_NOT_FOUND 时按 dev-loop.md 排障树补装
- 依赖行变化触发 `pnpm install` 重建 node_modules 时,脚本会重挂所有**有依赖声明**的包与**公共依赖包**,保住既有链接
- `--unlink` 对公共依赖包:卸链后顶层不留实体,不恢复 registry 版本(无依赖行可恢复),dsh 启动 fallback 补链接管

禁止手工编辑 profile 的 package.json;禁止 `pnpm add file:...` / `pnpm add link:...`;禁止在 profile 里直接 mklink。

**重新挂载时机:** `dsh plugin add`(重建 junction)与依赖图变化的 `pnpm install` 之后须重跑 `node scripts/dev-link.mjs all`;增量 install(Already up to date)按实测不动 junction,重跑幂等,拿不准就重跑。

**已知策略:** profile 的 pnpm 配了 `minimumReleaseAge`(新发布包有安装宽限期)。`dev-link all` 每次全量重写 profile pnpm-workspace.yaml 的 `minimumReleaseAgeExclude` 为各已发布包线上最新版精确并集,自家刚发版的包即装不被拦;`node scripts/dev-link.mjs all --allow-fresh`(仅限自家刚发的包,知根知底)在豁免未生效、install 仍被拦时兜底(如 profile pnpm-workspace.yaml 的豁免节缺失或 pnpm 版本不识别该配置)。
