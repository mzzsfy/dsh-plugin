import assert from 'node:assert/strict'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { planColdSelection } from '../../../packages/dsh-maintain/src/cold-selection.mjs'
import { isSafeModeProtectedPlugin, scanProfilePlugins } from '../../../packages/dsh-maintain/src/plugin-compat.mjs'
import { enumeratePackages } from '../../../scripts/compat/profile.mjs'
import { packageDirs } from '../../../scripts/install-externals.mjs'
import { isolationDirectory } from '../src/isolation.mjs'

const repo = fileURLToPath(new URL('../../../', import.meta.url))
const compat = join(repo, '.compat')
const server = { host: '127.0.0.1', port: 9296 }
const candidate = '@mzzsfy/dsh-web-auth'
const linkDir = (target, path) => symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir')

function station(t) {
  mkdirSync(compat, { recursive: true })
  assert.ok(lstatSync(compat).isDirectory())
  const root = mkdtempSync(join(compat, 'auth-unit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dirs = {
    DSH_HOME: join(root, 'home'),
    DSH_CRON_BOARD_DATA_DIR: join(root, 'data', 'cron'),
    DSH_HISTORY_CACHE_DIR: join(root, 'data', 'history'),
    DSH_USAGE_PANEL_DATA_DIR: join(root, 'data', 'usage'),
  }
  for (const path of Object.values(dirs)) mkdirSync(path, { recursive: true })
  return { root, env: { ...dirs, DSH_WEB_AUTH_LAB: '1' } }
}

test('显式开启的新工位仅返回本工位私有目录，不创建或覆盖内容', (t) => {
  const { env } = station(t)
  const expected = join(env.DSH_HOME, 'web-auth-lab')
  assert.equal(isolationDirectory(env, server), expected)
  assert.equal(existsSync(expected), false)
  mkdirSync(expected)
  assert.equal(isolationDirectory(env, { host: '::1', port: 9310 }), expected)
})

test('未显式开启、宿主未绑定、非回环或非隔离端口一律拒绝', (t) => {
  const { env } = station(t)
  for (const flag of [undefined, '', 'true', 1, '0']) {
    assert.throws(() => isolationDirectory({ ...env, DSH_WEB_AUTH_LAB: flag }, server))
  }
  for (const port of [undefined, 0, 3080, 9295, 9311, 9300.5, '9300', NaN]) {
    assert.throws(() => isolationDirectory(env, { ...server, port }))
  }
  for (const host of [undefined, '', '0.0.0.0', '::', '192.0.2.1', '127.example', '127.0.0.1.example', 'localhost']) {
    assert.throws(() => isolationDirectory(env, { ...server, host }))
  }
})

test('四个目录均须为同一工位内独立存在的实目录', (t) => {
  const { root, env } = station(t)
  const other = station(t)
  const file = join(root, 'file')
  writeFileSync(file, '')
  for (const key of Object.keys(env).filter(key => key !== 'DSH_WEB_AUTH_LAB')) {
    const overlap = key === 'DSH_HOME' ? env.DSH_HISTORY_CACHE_DIR : env.DSH_HOME
    const traversal = [root, '..', basename(root), 'home'].join(sep)
    for (const path of [undefined, '', 'home', root, compat, repo, other.env[key], overlap, file,
      dirname(env.DSH_HISTORY_CACHE_DIR), join(root, 'missing'), traversal]) {
      assert.throws(() => isolationDirectory({ ...env, [key]: path }, server), `${key}: ${path}`)
    }
  }
})

test('工位、父路径、数据目录与私有目录都不能通过链接重定向', (t) => {
  const { root, env } = station(t)
  const other = station(t)
  const alias = `${root}-link`
  linkDir(root, alias)
  t.after(() => unlinkSync(alias))
  const aliased = Object.fromEntries(Object.entries(env).map(([key, path]) => [key, path.replace(root, alias)]))
  assert.throws(() => isolationDirectory(aliased, server))
  linkDir(other.root, join(root, 'redirect'))
  assert.throws(() => isolationDirectory({ ...env, DSH_HOME: join(root, 'redirect', 'home') }, server))
  linkDir(other.env.DSH_HISTORY_CACHE_DIR, join(root, 'external-cache'))
  assert.throws(() => isolationDirectory({ ...env, DSH_HISTORY_CACHE_DIR: join(root, 'external-cache') }, server))
  const target = join(env.DSH_HOME, 'web-auth-lab')
  linkDir(other.env.DSH_HOME, target)
  assert.throws(() => isolationDirectory(env, server))
  unlinkSync(target)
  writeFileSync(target, '')
  assert.throws(() => isolationDirectory(env, server))
})

test('复制安装的候选包只接受自身所在工位', async (t) => {
  const { env } = station(t)
  const copy = join(env.DSH_HOME, 'profiles', 'web', 'node_modules', candidate, 'src', 'isolation.mjs')
  mkdirSync(dirname(copy), { recursive: true })
  copyFileSync(new URL('../src/isolation.mjs', import.meta.url), copy)
  const lab = await import(pathToFileURL(copy))
  assert.equal(lab.isolationDirectory(env, server), join(env.DSH_HOME, 'web-auth-lab'))
  const other = station(t)
  assert.throws(() => lab.isolationDirectory(other.env, server))
})

test('复制到普通目录的包不能借用另一个隔离工位的有效环境', async (t) => {
  const { env } = station(t)
  const temp = mkdtempSync(join(tmpdir(), 'auth-nonlab-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const copy = join(temp, 'isolation.mjs')
  copyFileSync(new URL('../src/isolation.mjs', import.meta.url), copy)
  const outside = await import(pathToFileURL(copy))
  assert.throws(() => outside.isolationDirectory(env, server))
})

test('AUTH-14 冷启动仅按显式完整包名保留候选，预览不改清单', async (t) => {
  const { env } = station(t)
  const profile = join(env.DSH_HOME, 'profiles', 'web')
  const bundles = ['@mzzsfy/dsh-maintain', candidate, '@other/dsh-web-auth', '@mzzsfy/dsh-tunnel']
  const inventory = bundles.map(name => ({ name, enabled: true, installed: true, availability: 'profile' }))
  const file = join(profile, 'package.json')
  const before = JSON.stringify({ dsh: { profile: { bundles } } })
  mkdirSync(profile, { recursive: true })
  writeFileSync(file, before)
  const defaults = await planColdSelection(profile, inventory, [])
  assert.deepEqual(defaults.after, ['@mzzsfy/dsh-maintain'])
  const selected = await planColdSelection(profile, inventory, [candidate], { explicit: true })
  assert.deepEqual(selected.after, ['@mzzsfy/dsh-maintain', candidate])
  await assert.rejects(planColdSelection(profile, inventory, ['dsh-web-auth'], { explicit: true }), { code: 'COLD_WHITELIST_UNSELECTABLE' })
  assert.equal(readFileSync(file, 'utf8'), before)
})

test('AUTH-14 显式保留不能豁免候选的宿主兼容性检查', async () => {
  assert.equal(isSafeModeProtectedPlugin(candidate), false)
  assert.equal(isSafeModeProtectedPlugin(candidate, [candidate]), true)
  const report = await scanProfilePlugins({
    profileDir: join(compat, 'fixture', 'home', 'profiles', 'web'),
    pluginManager: { listBundles: async () => [{ name: candidate, enabled: true, installed: true, availability: 'profile' }] },
    targetVersion: '0.0.1',
    strict: true,
    safeModeWhitelist: [candidate],
    readFileImpl: async () => JSON.stringify({ name: candidate, engines: { dsh: '>=1' } }),
    loadEvaluator: () => ({ readExemptions: () => ({}), evaluate: manifest => ({ requirements: manifest.engines }) }),
  })
  assert.deepEqual(report.protectedPlugins.map(({ name, status }) => ({ name, status })), [{ name: candidate, status: 'block' }])
  assert.deepEqual(report.safeModeCandidates, [])
})

test('私有候选不在批量发布、开发挂载和默认兼容装载的包集合内', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(manifest.name, candidate)
  assert.equal(manifest.private, true)
  // 批量脚本有顶层副作用，只读检查是否显式引入了隔离目录或候选包。
  for (const script of ['dev-link.mjs', 'publish.mjs']) {
    const source = readFileSync(join(repo, 'scripts', script), 'utf8')
    assert.doesNotMatch(source, /['"`]isolated(?:[/\\]|['"`])|['"`](?:@mzzsfy\/)?dsh-web-auth['"`]/, script)
  }
  assert.equal(existsSync(join(repo, 'packages', 'dsh-web-auth')), false)
  const dirs = packageDirs(repo)
  assert.ok(dirs.some(dir => basename(dir) === 'dsh-maintain'))
  for (const dir of [repo, ...dirs]) {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    assert.notEqual(pkg.name, candidate)
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      assert.equal(pkg[section]?.[candidate], undefined, `${pkg.name} ${section}`)
    }
  }
  const { all, bundles } = enumeratePackages()
  assert.ok(!all.includes(candidate) && !bundles.includes(candidate))
})
