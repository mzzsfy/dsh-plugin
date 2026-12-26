#!/usr/bin/env node
/**
 * node scripts/publish.mjs <包名...|all> [--bump patch|minor|major] [--skip-test] [--dry-run]
 * 整批完成版本校验、测试、版本提交和打包后，连续上传留证的 tarball。
 * 每包上传成功即打 tag，全部上传完成后再回读 registry。恢复规则见 DEVELOPMENT/structure-and-release.md。
 */

import {spawn, spawnSync} from 'node:child_process'
import {StringDecoder} from 'node:string_decoder'
import {createHash} from 'node:crypto'
import {readFileSync, readdirSync, existsSync, writeFileSync, mkdirSync, mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const REGISTRY = 'https://registry.npmjs.org'
const BUMP_KINDS = ['patch', 'minor', 'major']
/** 各包测试互不依赖,可并行;并发上限取常量,内存开销可控 */
const PACKAGE_TEST_CONCURRENCY = 2
/** 单包测试上界,与拆分前串行版 npm test 的 timeout 同源 */
const PACKAGE_TEST_TIMEOUT_MS = 30 * 60 * 1000

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ENUM_CHECK_SCRIPT = join(repoRoot, 'scripts', 'compat', 'enum-check.mjs')
// 夹具/裁剪检出可能只带 publish.mjs(见 tests/publish.test.mjs):整仓特征缺失才允许跳过;
// 真实仓库缺枚举脚本属残缺检出,必须 fail-closed,不能静默放行
const enumCheck = existsSync(ENUM_CHECK_SCRIPT) ? await import('./compat/enum-check.mjs') : null
const npmCmd = () => (process.platform === 'win32' ? 'npm.cmd' : 'npm')

/** 包清单以 packages/ 目录为准自动发现,与 dev-link.mjs 同构,不再手工维护名单 */
function discoverPackages() {
  return readdirSync(join(repoRoot, 'packages'), {withFileTypes: true})
    .filter((e) => e.isDirectory() && existsSync(join(repoRoot, 'packages', e.name, 'package.json')))
    .map((e) => e.name)
}

const PACKAGES = discoverPackages()

function fail(message) {
  console.error(`FAIL  ${message}`)
  process.exit(1)
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, ms)
}

/** 库的版本面字面量跟随 manifest:client 上报版本与 host 注册版本都取这两处 */
function syncVersionLiterals(pkgDir, version) {
  for (const [relative, pattern] of [
    ['src/client.js', /(const VERSION = ')[^']+(')/],
    ['src/host.js', /(const PKG_VERSION = ')[^']+(')/],
  ]) {
    const file = join(pkgDir, relative)
    const text = readFileSync(file, 'utf8')
    if (!pattern.test(text)) fail(`${relative} 缺版本字面量,拒绝发布`)
    writeFileSync(file, text.replace(pattern, `$1${version}$2`))
  }
}

/**
 * 执行 npm 命令。Windows 下 npm 是 .cmd 脚本,Node 对其强制要求 shell
 * (无 shell 直接 EINVAL),故走 shell 字符串形式;参数全部来自内部白名单
 * (包名白名单/版本正则校验/registry 常量),无外部输入拼接。返回 { status, stdout, stderr }。
 * opts.stdio 默认 'pipe'(捕获输出供解析);传 'inherit' 时直连当前终端:
 * 发布步骤必须如此(npm 账号开 2FA 时,EOTP/WebAuthn 流程需要 TTY,按回车打开
 * 浏览器认证后自动继续),测试步骤也如此(失败明细实时可见,与聚合门同款)。
 */
// Windows 下 npm 是 .cmd,Node 强制要求 shell;走 shell 时数组会被空格拼接,
// 含空格的包目录/产物路径会被切碎,故逐参数加引号(与 install-externals 同口径)。
// 加引号不做转义:args 只允许内部白名单常量(子命令、目录名、版本号、registry),不得传入外部输入
function npmArgs(args) {
  return process.platform === 'win32' ? args.map((arg) => `"${arg}"`) : args
}

function runNpm(args, cwd, opts = {}) {
  const display = ['npm', ...args].join(' ')
  console.log(`  $ ${display}`)
  const isWin = process.platform === 'win32'
  const r = spawnSync(npmCmd(), npmArgs(args), {
    cwd,
    encoding: 'utf8',
    shell: isWin,
    stdio: opts.stdio ?? 'pipe',
    ...(opts.timeoutMs === undefined ? {} : { timeout: opts.timeoutMs }),
  })
  if (r.error && !opts.informational) fail(`命令执行失败: ${display}(${r.error.message})`)
  return r
}

/**
 * 并行测试步骤的异步 npm。与 runNpm 共用 npmArgs 的 Windows .cmd + shell 引号规则,
 * 失败时打印带包名的明细但不中断等待:裁决统一由测试收集器完成。
 * 子进程 stdio 必须是 pipe 而不能 inherit:真终端下 inherit 会把 TTY 句柄传给并发的子包测试,
 * 经 stdio 协议通信的孙进程(如 esbuild 服务进程)会与父进程互相空等(实测整批挂起,双方 CPU 为零);
 * 输出按行加包名前缀转发到终端,并发交叠也能按包名辨认。
 * 超时终止进程并计为失败。
 */
function runNpmAsync(args, cwd, name) {
  const isWin = process.platform === 'win32'
  return new Promise((resolvePromise) => {
    let settled = false
    const finish = (ok) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(ok)
    }
    // 测试运行器的上下文标记不得泄入子包测试进程:node:test 检测到会按
    // 递归测试处理,包内测试可能被误判而假绿
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    // shell 包装层下直接 kill 只杀 cmd/包装进程,必须整树终止
    const killTree = () => {
      if (child.pid === undefined) return
      if (isWin) {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
      } else {
        try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
      }
    }
    const child = spawn(npmCmd(), npmArgs(args), {
      cwd,
      env,
      shell: isWin,
      stdio: ['ignore', 'pipe', 'pipe'],
      // POSIX 下让子进程自成分组,树杀走负 pid
      ...(isWin ? {} : { detached: true }),
    })
    pipeLines(child.stdout, (line) => process.stdout.write(`${name} ${line}\n`))
    pipeLines(child.stderr, (line) => process.stderr.write(`${name} ${line}\n`))
    const timer = setTimeout(() => {
      console.error(`FAIL  ${name} 测试未通过(超时,终止进程树)`)
      killTree()
    }, PACKAGE_TEST_TIMEOUT_MS)
    child.on('error', (err) => {
      console.error(`FAIL  ${name} 测试进程启动失败: ${err.message}`)
      finish(false)
    })
    child.on('close', (code) => {
      if (code !== 0 && code !== null) console.error(`FAIL  ${name} 测试未通过(exit ${code})`)
      finish(code === 0)
    })
  })
}

/** 子进程输出按行转发:保留半行到下次 data,流结束时补发残行 */
function pipeLines(stream, emit) {
  const decoder = new StringDecoder()
  let buffer = ''
  stream.on('data', (chunk) => {
    buffer += decoder.write(chunk)
    let end = buffer.indexOf('\n')
    while (end >= 0) {
      emit(buffer.slice(0, end).replace(/\r$/, ''))
      buffer = buffer.slice(end + 1)
      end = buffer.indexOf('\n')
    }
  })
  stream.on('end', () => {
    buffer += decoder.end()
    if (buffer) emit(buffer.replace(/\r$/, ''))
  })
}

/** 执行 git 等可执行文件(非 .cmd,无需 shell);返回 { status, stdout, stderr } */
function run(file, args, cwd) {
  const display = [file, ...args].join(' ')
  console.log(`  $ ${display}`)
  const r = spawnSync(file, args, { cwd, encoding: 'utf8' })
  if (r.error) fail(`命令启动失败: ${display}(${r.error.message})`)
  return r
}

/** 解析参数;--bump 的值支持 --bump=patch 与 --bump patch 两种形式 */
function parseArgs(argv) {
  const opts = { bump: null, skipTest: false, dryRun: false }
  const names = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--skip-test') opts.skipTest = true
    else if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--bump') {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) fail('--bump 需要一个值: patch|minor|major')
      opts.bump = value
      i += 1
    } else if (arg.startsWith('--bump=')) {
      opts.bump = arg.slice('--bump='.length)
    } else names.push(arg)
  }
  if (!names.length) fail('用法: node scripts/publish.mjs <包名...|all> [--bump patch|minor|major] [--skip-test] [--dry-run]')
  if (opts.bump !== null && !BUMP_KINDS.includes(opts.bump)) fail(`--bump 仅支持 ${BUMP_KINDS.join('/')}`)
  const all = names.includes('all')
  if (all && names.length !== 1) fail('all 必须单独指定，不能与其他目标混用')
  const targets = all ? PACKAGES : [...new Set(names)]
  for (const name of targets) {
    if (!PACKAGES.includes(name)) fail(`未知包名: ${name}(可选: ${PACKAGES.join(', ')} 或 all)`)
  }
  return { ...opts, all, targets }
}

/** 逐段数值比较;任一侧不是纯 x.y.z 形式返回 null(调用方必须中止,不得放行) */
function compareSemver(a, b) {
  const toInts = (v) => (/^\d+(\.\d+)*$/.test(v) ? v.split('.').map(Number) : null)
  const va = toInts(a)
  const vb = toInts(b)
  if (!va || !vb) return null
  const width = Math.max(va.length, vb.length)
  for (let i = 0; i < width; i += 1) {
    const diff = (va[i] || 0) - (vb[i] || 0)
    if (diff !== 0) return Math.sign(diff)
  }
  return 0
}

/** 同版本升级的预期结果版本 */
function nextVersion(version, kind) {
  const [major, minor, patch] = version.split('.').map(Number)
  if (kind === 'major') return `${major + 1}.0.0`
  if (kind === 'minor') return `${major}.${minor + 1}.0`
  return `${major}.${minor}.${patch + 1}`
}

/** 线上版本;未发布返回 null;非 E404 失败直接中止,防网络故障被当成未发布 */
function onlineVersion(name) {
  const r = runNpm(['view', name, 'version', '--registry', REGISTRY], undefined, { timeoutMs: 60 * 1000 })
  if (r.status === 0) return r.stdout.trim()
  if (/E404/.test(r.stderr || '')) return null
  fail(`查询 ${name} 线上版本失败(非 E404,可能是网络问题),中止以避免误判:\n${r.stderr}`)
}

/** 发布前查询 npm 登录身份;未登录、凭据失效或查询失败都中止,避免准备完成后才发现无法上传 */
function checkLogin() {
  const r = runNpm(['whoami', '--registry', REGISTRY], undefined, { timeoutMs: 60 * 1000 })
  const user = (r.stdout || '').trim()
  if (r.status !== 0 || !user) {
    fail(`npm 登录态检查失败,中止发布(请先在交互终端执行 npm login --registry ${REGISTRY}):\n${(r.stderr || '').trim()}`)
  }
  console.log(`OK    npm 登录身份: ${user}(registry ${REGISTRY})`)
}

/** 版本 tag 名;npm 包名中的 scope 斜杠替换为连字符 */
function tagFor(pkgName, version) {
  return `${pkgName.replace('/', '-')}-v${version}`
}

function tagExists(tag) {
  return spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`], { cwd: repoRoot, encoding: 'utf8' }).status === 0
}

/** 版本 tag 之后涉及包目录的提交数;tag 不存在或 git 失败返回 null(调用方走自愈分支) */
function commitsSinceTag(dirName, tag) {
  const r = spawnSync('git', ['log', `${tag}..HEAD`, '--oneline', '--', `packages/${dirName}`], { cwd: repoRoot, encoding: 'utf8' })
  if (r.status !== 0) return null
  return r.stdout.split('\n').filter(Boolean).length
}

/** 每次上传成功立即固定其源码身份，让中断前的包可以独立核对。 */
function ensureTag(pkgName, version, opts, commit) {
  const tag = tagFor(pkgName, version)
  if (opts.dryRun) {
    console.log(`  $ git tag ${tag}(dry-run 模拟)`)
    return
  }
  const t = run('git', ['tag', tag, commit], repoRoot)
  if (t.status !== 0) fail(`${pkgName}@${version} 已上传但 tag 创建失败，停止后续上传。请核对发布证据并将 ${tag} 恢复到 ${commit}:\n${t.stderr}`)
  console.log(`OK    tag ${tag} 已打在 ${commit.slice(0, 10)}(发布证据 commit)`)
}

/** 发布工件的临时目录(系统临时目录下按包名+版本隔离),失败时保留供人工核对 */
function publishArtifactsDir(packageName, version) {
  const dir = join(tmpdir(), 'dsh-plugin-publish', tagSafe(packageName), version)
  mkdirSync(dir, { recursive: true })
  return mkdtempSync(join(dir, 'pack-'))
}

/** 临时目录路径段白名单:仅字母数字连字符下划线,防包名注入路径 */
function tagSafe(value) {
  return value.replace(/[^A-Za-z0-9_-]/g, '_')
}

/** enum-check 的 JSON 输出;stdout 混入其他内容即视为不可信 */
function parseEnumReport(stdout) {
  try {
    const report = JSON.parse(stdout)
    return report && Array.isArray(report.missing) && Array.isArray(report.changedFiles) && Array.isArray(report.inserted)
      ? report
      : null
  } catch {
    return null
  }
}

/**
 * 版本枚举闸门(仅登记了枚举的包):
 * --check 有 missing 时先机械补齐并跑 L1,通过后把枚举改动单独提交,再继续版本判定。
 * L1 失败保留改动但不发布;网络或锚点错误直接中止。--skip-test 不豁免本闸门。
 */
function enumGate(dirName, opts) {
  if (enumCheck === null) {
    if (existsSync(join(repoRoot, 'packages', 'dsh-maintain'))) {
      fail('缺 scripts/compat/enum-check.mjs(与 packages/dsh-maintain 同在),拒绝在残缺检出上发布')
    }
    console.log('WARN  未找到枚举脚本与 dsh-maintain(夹具/裁剪检出),跳过版本枚举闸门')
    return
  }
  if (!enumCheck.hasEnumeration(dirName)) return
  console.log(`  $ node scripts/compat/enum-check.mjs ${dirName} --check`)
  const check = spawnSync(process.execPath, [ENUM_CHECK_SCRIPT, dirName, '--check'], { cwd: repoRoot, encoding: 'utf8', windowsHide: true })
  if (check.error) fail(`版本枚举检查启动失败: ${check.error.message}`)
  if (check.status === 1) fail(`版本枚举检查失败,中止发布:\n${(check.stderr || '').trim()}`)
  if (check.status !== 0 && check.status !== 2) fail(`版本枚举检查异常退出 ${check.status},中止发布:\n${(check.stderr || '').trim()}`)
  const report = parseEnumReport(check.stdout)
  if (report === null) fail(`版本枚举检查输出不是约定 JSON,中止发布:\n${(check.stdout || '').trim()}`)
  if (check.status === 0) {
    console.log('OK    版本枚举已覆盖当前关注版本')
    return
  }
  const missing = report.missing
  if (missing.length === 0) fail('版本枚举检查退出 2 但 missing 为空,中止发布')
  console.log(`MISS  ${dirName} 未纳表的宿主版本: ${missing.join(', ')}`)
  if (opts.dryRun) {
    console.log('dry-run:将补齐上述版本并跑 L1,通过后提交枚举改动再继续版本判定(本次不改文件)')
    return
  }
  console.log(`  $ node scripts/compat/enum-check.mjs ${dirName}`)
  const fixed = spawnSync(process.execPath, [ENUM_CHECK_SCRIPT, dirName], { cwd: repoRoot, encoding: 'utf8', windowsHide: true })
  if (fixed.error) fail(`版本枚举补齐启动失败: ${fixed.error.message}`)
  if (fixed.status === 3) fail(`版本枚举补齐后 L1 未通过,中止发布(已改文件保留供核对):\n${(fixed.stderr || '').trim()}`)
  if (fixed.status !== 0) fail(`版本枚举补齐失败(exit ${fixed.status}),中止发布:\n${(fixed.stderr || '').trim()}`)
  const result = parseEnumReport(fixed.stdout)
  if (result === null) fail(`版本枚举补齐输出不是约定 JSON,中止发布:\n${(fixed.stdout || '').trim()}`)
  if (result.changedFiles.length === 0) fail('版本枚举报告 missing 但 changedFiles 为空,中止发布避免假阳')
  for (const file of result.changedFiles) console.log(`  changed: ${file}`)
  console.log(`OK    枚举补齐插入: ${result.inserted.join(', ')}(L1 通过)`)
  // 枚举改动先落成独立提交:tag 必须指向可还原源码,发布前的洁净复检也要求范围内无未提交变更
  const add = run('git', ['add', ...result.changedFiles], repoRoot)
  if (add.status !== 0) fail(`枚举改动暂存失败:\n${add.stderr}`)
  const message = `chore(${dirName}): 纳表宿主版本 ${result.inserted.join(', ')}`
  const commit = run('git', ['commit', '-m', message, '--', ...result.changedFiles], repoRoot)
  if (commit.status !== 0) fail(`枚举改动提交失败,中止发布(请手动提交后重跑):\n${commit.stderr}`)
  console.log(`OK    版本枚举已提交: ${message}`)
}

function requireClean(dirName) {
  const dirty = spawnSync('git', ['status', '--porcelain', '--', `packages/${dirName}`], { cwd: repoRoot, encoding: 'utf8' })
  if (dirty.status !== 0) fail(`查询 ${dirName} 工作区状态失败,中止`)
  if (dirty.stdout.trim()) fail(`${dirName} 发布范围存在未提交变更，拒绝发布:\n${dirty.stdout.trim()}`)
}

/** dirName 是 packages/ 下的目录名;npm 包名以目录内 package.json 为准(可为 scoped) */
function preflightOne(dirName, opts) {
  console.log(`\n=== ${dirName} ===`)
  const pkgDir = join(repoRoot, 'packages', dirName)
  const manifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
  const name = manifest.name
  if (!name) fail(`${dirName} 的 package.json 缺少 name 字段`)
  let version = manifest.version
  if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`${name} 版本号 ${version} 不是 x.y.z 形式,不支持`)
  let pendingBump = null

  // 发布范围洁净门先于一切版本判定:SKIP 早退分支同样改变"已发布内容 vs 工作树"的
  // 对应关系,放在判定之后会让脏树走到 SKIP 而不被拒(tag 只能指向一个提交)
  requireClean(dirName)

  // 洁净门之后、版本判定之前:枚举补齐会新增提交,使"tag 后无提交"的 SKIP 判定不会吞掉纳表
  enumGate(dirName, opts)

  const online = onlineVersion(name)
  if (online !== null) {
    const order = compareSemver(version, online)
    if (order === null) fail(`无法比较版本 ${version} 与线上 ${online}(prerelease 或非法格式不受支持),中止`)
    if (order === 0 && opts.bump) {
      version = nextVersion(version, opts.bump)
      pendingBump = opts.bump
      console.log(`本地与线上相同,按 ${opts.bump} 升级(版本号写入延迟到洁净门与测试之后)`)
    } else if (order === 0) {
      const tag = tagFor(name, version)
      // 缺 tag 不自愈:tag 是发布源码身份声明,registry tarball 与哪个提交对应未证时
      // 补打会把任意 HEAD 绑上线上版本;恢复必须由维护者核对 tarball 后手工执行
      if (!tagExists(tag)) {
        fail(`本地 ${version} 与线上相同但 tag ${tag} 缺失,拒绝自动补打。请先核对 registry tarball 与可还原的历史提交,确认后再手工 git tag`)
      }
      const commits = commitsSinceTag(dirName, tag)
      if (commits === null) fail(`查询 tag ${tag} 后的变更失败,中止以避免误判`)
      if (commits === 0) {
        console.log(`SKIP  ${name}@${version} 线上已最新,tag ${tag} 后包目录无变更,无需发版`)
        return
      }
      fail(`本地 ${version} 与线上相同,但 tag ${tag} 后包目录有 ${commits} 个新提交未发布。请传 --bump patch|minor|major 后发布(feat 用 minor,fix/style 用 patch;完整映射见 DEVELOPMENT/structure-and-release.md 版本位规则)`)
    } else if (order < 0) {
      fail(`本地 ${version} 低于线上 ${online},拒绝发布(防版本回退)。请提升版本号(--bump 仅适用于本地等于线上的场景)`)
    } else if (opts.bump) {
      console.log(`忽略 --bump(本地 ${version} 已高于线上 ${online},直接发布本地版本)`)
    }
  } else {
    if (opts.bump) console.log(`忽略 --bump(${name} 未发布,首发直接用本地版本)`)
    console.log(`${name} 尚未发布,本地 ${version} 将为首个线上版本`)
  }

  const targetTag = tagFor(name, version)
  if (tagExists(targetTag)) fail(`${targetTag} 已存在，但 registry 尚未反映该版本，拒绝重复上传。请核对版本与 tag，待已发布版本可见后再续发。`)

  const hasPackageTest = typeof manifest.scripts?.test === 'string' && manifest.scripts.test.trim().length > 0
  if (opts.dryRun) {
    console.log(`dry-run:将跳过测试与发布,动作序列如下`)
    if (!opts.skipTest && hasPackageTest) console.log(`  $ npm test(cwd: ${pkgDir})`)
    else if (opts.skipTest) console.log('  (显式 --skip-test:目标包测试跳过)')
    else if (!opts.all && !hasPackageTest) console.log('  (缺少有效 test script:单包正式发布会拒绝)')
    else console.log('  (无测试步骤:--skip-test 或包未定义 test script)')
    console.log(`  $ npm pack --ignore-scripts(cwd: ${pkgDir}) -> ${name}@${version}`)
    return { name, version, pkgDir }
  }

  if (!opts.skipTest && !opts.all && !hasPackageTest) {
    fail(`${name} 未定义有效 test script,指定包发布拒绝无目标测试发版`)
  }

  return { dirName, name, version, pkgDir, pendingBump, hasPackageTest }
}

/** 测试全部通过后的串行收尾:升位提交与 pack 都写仓库状态,必须依赖序执行 */
function finalizeOne({ dirName, name, version, pkgDir, pendingBump, hasPackageTest }) {
  // 测试产生的改动不能混入版本提交或 tarball。
  requireClean(dirName)
  if (pendingBump) {
    const r = runNpm(['version', pendingBump, '--no-git-tag-version'], pkgDir)
    if (r.status !== 0) fail(`npm version 失败:\n${r.stderr}`)
    version = r.stdout.trim().replace(/^v/, '')
    if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`npm version 输出异常: ${version}`)
    // 库的两处版本字面量与 manifest 同锁(scripts/check-common-tools.mjs 校验同一不变量),
    // bump 后必须同步,否则 tarball 里客户端上报的版本面会落后于包版本
    const files = ['package.json']
    if (dirName === 'dsh-common-tools') {
      syncVersionLiterals(pkgDir, version)
      checkCommonTools()
      files.push('src/client.js', 'src/host.js')
    }
    const cm = run('git', ['commit', '-m', `chore(${dirName}): 发版版本号 ${version}`, '--', ...files], pkgDir)
    if (cm.status !== 0) fail(`版本号提交失败,中止发布:\n${cm.stderr}`)
    requireClean(dirName)
  }

  // 打包同一份 tarball 再发布:记录 commit、文件清单与 SHA-512 integrity 到临时目录
  // release.json,发布内容与源码提交的绑定证据落盘(registry 同版本回读不能替代内容相等)
  const head = run('git', ['rev-parse', '--verify', 'HEAD'], repoRoot)
  if (head.status !== 0) fail(`无法确认 ${dirName} 的打包提交`)
  const commitAtPack = head.stdout.trim()
  const artifactsDir = publishArtifactsDir(name, version)
  const pack = runNpm(['pack', '--ignore-scripts', '--pack-destination', artifactsDir], pkgDir, { timeoutMs: 10 * 60 * 1000 })
  if (pack.status !== 0) fail(`npm pack 失败,中止发布(打包内容不可证):\n${pack.stderr}`)
  const filename = `${name.replace('@', '').replace('/', '-')}-${version}.tgz`
  const tarball = join(artifactsDir, filename)
  if (!existsSync(tarball)) fail(`npm pack 产物缺失: ${tarball}`)
  const fileList = run('tar', ['-tzf', filename], artifactsDir)
  if (fileList.status !== 0) fail(`无法记录打包文件清单:\n${fileList.stderr}`)
  const record = {
    package: name,
    version,
    commit: commitAtPack,
    tarball,
    integrity: 'sha512-' + createHash('sha512').update(readFileSync(tarball)).digest('base64'),
    files: fileList.stdout.trimEnd().split(/\r?\n/),
    recordedAt: new Date().toISOString(),
  }
  const recordPath = join(artifactsDir, 'release.json')
  writeFileSync(recordPath, JSON.stringify(record, null, 2), 'utf8')
  console.log(`OK    打包证据已落盘: ${recordPath}(commit ${commitAtPack.slice(0, 10)}, integrity ${record.integrity.slice(0, 20)}...)`)

  return { name, version, pkgDir, tarball, commitAtPack }
}

function uploadOne({ name, version, pkgDir, tarball, commitAtPack }, opts) {
  if (opts.dryRun) console.log(`  $ npm publish <tarball> -> ${name}@${version}`)
  else {
    const pub = runNpm(['publish', tarball, '--registry', REGISTRY, '--access', 'public', '--ignore-scripts'], pkgDir, { stdio: 'inherit' })
    if (pub.status !== 0) fail(`${name}@${version} 上传失败，后续上传已停止。确认未上传时按原范围去掉 --bump 续发。结果不确定时先核对 registry、release.json 与本地 tag。`)
  }
  ensureTag(name, version, opts, commitAtPack)
}

function reportPublished({ name, version }) {
  const readback = runNpm(['view', name, 'version', '--registry', REGISTRY], undefined, { timeoutMs: 60 * 1000, informational: true })
  if (readback.status === 0 && readback.stdout.trim() === version) console.log(`OK    ${name}@${version} 已上线`)
  else console.log(`OK    ${name}@${version} 已发布，registry 回读暂未确认`)
}

const opts = parseArgs(process.argv.slice(2))
if (opts.dryRun) console.log('dry-run 模式:不会发布、不会改版本、不会打 tag')

/** 只在选中的包之间排序，未选依赖不扩大本次发布范围。 */
function topoSortPackages(dirs) {
  const dirByName = new Map()
  const depsByDir = new Map()
  for (const dir of dirs) {
    const manifest = JSON.parse(readFileSync(join(repoRoot, 'packages', dir, 'package.json'), 'utf8'))
    if (dirByName.has(manifest.name)) fail(`${dirByName.get(manifest.name)} 与 ${dir} 声明了同一 npm 包名 ${manifest.name}，无法确定发布内容`)
    dirByName.set(manifest.name, dir)
    depsByDir.set(dir, Object.keys(manifest.dependencies ?? {}))
  }
  const state = new Map()
  const order = []
  const visit = (dir, stack) => {
    const mark = state.get(dir) ?? 0
    if (mark === 1) fail(`@mzzsfy 依赖成环,无法确定发布顺序: ${stack.concat(dir).join(' -> ')}`)
    if (mark === 2) return
    state.set(dir, 1)
    for (const name of depsByDir.get(dir)) {
      if (dirByName.has(name)) visit(dirByName.get(name), stack.concat(dir))
    }
    state.set(dir, 2)
    order.push(dir)
  }
  for (const dir of dirs) visit(dir, [])
  return order
}

function checkCommonTools() {
  console.log('  $ node scripts/check-common-tools.mjs')
  const common = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'check-common-tools.mjs')], { cwd: repoRoot, stdio: 'inherit', windowsHide: true })
  if (common.error) fail(`公共依赖检查启动失败: ${common.error.message}`)
  if (common.status !== 0) fail(`公共依赖检查未通过(exit ${common.status}),中止发布`)
}

/** 只有全仓目标执行聚合测试。 */
function aggregateGate() {
  if (opts.dryRun) {
    if (opts.skipTest) console.log('dry-run:--skip-test 将跳过全仓聚合门和目标包测试')
    else console.log(opts.all
      ? 'dry-run:全量发布将先运行 node scripts/aggregate-tests.mjs --rounds 1 聚合门,再逐包测试'
      : 'dry-run:指定包发布只运行目标包测试,不运行全仓聚合门')
    return
  }
  checkCommonTools()
  if (opts.skipTest) {
    console.log('WARN  --skip-test:测试已显式跳过,发布未经测试验证')
    return
  }
  if (!opts.all) {
    console.log('指定包发布:全仓聚合门不运行,目标包测试在发版前执行')
    return
  }
  console.log('  $ node scripts/aggregate-tests.mjs --rounds 1(全量发布门引用 CI 同源单测)')
  const gate = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'aggregate-tests.mjs'), '--rounds', '1'], { cwd: repoRoot, stdio: 'inherit', windowsHide: true })
  if (gate.error) fail(`聚合测试启动失败: ${gate.error.message}`)
  if (gate.status !== 0) fail(`聚合测试未通过(exit ${gate.status}),中止发布;明细见上方输出`)
  const compatVersions = existsSync(join(repoRoot, '.compat'))
    ? readdirSync(join(repoRoot, '.compat')).filter((v) => /^\d/.test(v) && existsSync(join(repoRoot, '.compat', v, 'result.json')))
    : []
  for (const version of compatVersions) {
    try {
      const result = JSON.parse(readFileSync(join(repoRoot, '.compat', version, 'result.json'), 'utf8'))
      console.log(`INFO  最近 compat 结论: ${version} ${result.ok === true ? 'PASS' : 'FAIL'}(mode=${result.mode ?? '?'})`)
    } catch { /* 结果文件损坏不阻塞发布,聚合门才是闸门 */ }
  }
  if (compatVersions.length === 0) console.log('INFO  无 compat 结论留档(聚合门已过;兼容面未覆盖)')
}

/** 全部预检后并发跑各包测试,allSettled 等齐再统一裁决;失败包名汇总后 fail-closed */
async function runAllPackageTests(plans) {
  const pending = plans.filter(plan => plan.hasPackageTest)
  for (const plan of plans.filter(plan => !plan.hasPackageTest)) console.log(`SKIP  ${plan.name} 测试(包未定义 test script)`)
  if (!pending.length) return
  console.log(`\n=== 并行测试 ${pending.length} 个包(最多 ${PACKAGE_TEST_CONCURRENCY} 个同时) ===`)
  const failedPackages = []
  let cursor = 0
  const workers = Array.from({ length: Math.min(PACKAGE_TEST_CONCURRENCY, pending.length) }, async () => {
    while (cursor < pending.length) {
      const plan = pending[cursor]
      cursor += 1
      // 并发下各包输出交叠,启动与收尾各打一行包名标记,便于从输出重建时序
      console.log(`RUN   ${plan.name} 测试`)
      if (!await runNpmAsync(['test'], plan.pkgDir, plan.name)) failedPackages.push(plan.name)
      else console.log(`OK    ${plan.name} 测试`)
    }
  })
  const outcomes = await Promise.allSettled(workers)
  for (const outcome of outcomes) {
    if (outcome.status === 'rejected') {
      console.error(`FAIL  测试调度异常: ${outcome.reason?.stack || outcome.reason}`)
      process.exit(1)
    }
  }
  if (failedPackages.length) {
    console.error(`FAIL  测试失败的包: ${failedPackages.join(', ')};零上传,修复后按原范围重跑`)
    process.exit(1)
  }
  console.log('OK    并行测试全部通过')
}

const publishOrder = topoSortPackages(opts.targets)
console.log(`准备顺序(依赖优先): ${publishOrder.join(', ')}`)
checkLogin()
aggregateGate()
const plans = publishOrder.map(dir => preflightOne(dir, opts)).filter(Boolean)
if (opts.dryRun) {
  // 预览已在 preflightOne 打印:不跑测试、不收尾,直接进入 dry-run 上传预览
} else if (opts.skipTest) {
  for (const plan of plans) console.log(`SKIP  ${plan.name} 测试(--skip-test)`)
} else {
  await runAllPackageTests(plans)
}
const prepared = opts.dryRun ? plans : plans.map(plan => finalizeOne(plan)).filter(Boolean)
if (prepared.length) {
  console.log(`\n整批准备完毕，连续上传 ${prepared.length} 个包: ${prepared.map(p => `${p.name}@${p.version}`).join(', ')}`)
  for (const pkg of prepared) uploadOne(pkg, opts)
  if (!opts.dryRun) for (const pkg of prepared) reportPublished(pkg)
}
console.log('\n完成')
