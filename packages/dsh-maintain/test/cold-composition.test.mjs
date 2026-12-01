import test from 'node:test'
import assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assertColdComposition } from '../src/cold-composition.mjs'

const core = '@deepseek-ai/dsh-base'
const removed = '@third/remove'
const retained = '@third/keep'
const shared = '@different-scope/shared'
const management = '@mzzsfy/dsh-maintain'
const row = (id, name, extra) => ({ id, name, ...extra })

// 测试安装槽只提供目标宿主的公开数据 API；插件入口一律不可执行。
const appBoot = `
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve, isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
export const PROFILE_PATCH_FILENAME = 'cordis.patch.yml'
export const createRuntimeResolution = async ({ installAnchor, profile }) => ({
  entries: profile.layers.filter(layer => layer.packageDir.startsWith(resolve(dirname(installAnchor), '../..')))
    .map(layer => ({ name: layer.packageName, packageDir: layer.packageDir, declarer: installAnchor, scope: 'installation' })),
})
export const readProfileManifest = (_, dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
export const assertBundlePlatform = () => {}
export const readProfileVersionExemptions = () => ({})
export const evaluatePluginCompatibility = () => undefined
export const bundlePatchPaths = (dir, { patch }) => [patch].flat().map(p => join(dir, p))
export const resolveBundleDir = (_, name, anchor, profile) => {
  for (const root of [resolve(dirname(anchor), '../..'), join(profile, 'node_modules')]) {
    const dir = join(root, name)
    if (existsSync(join(dir, 'package.json'))) return dir
  }
  throw Error('missing bundle: ' + name)
}
export const loadOverlayPatches = (_, file) => {
  const patches = JSON.parse(readFileSync(file, 'utf8'))
  const anchor = rows => rows.forEach(row => {
    if (isAbsolute(row.name)) row.name = pathToFileURL(row.name).href
    if (row.group && Array.isArray(row.config)) anchor(row.config)
  })
  for (const patch of patches) if (patch.insert) anchor(patch.insert)
  return patches
}
export const loadOptionalPatches = (name, file) => existsSync(file) ? loadOverlayPatches(name, file) : undefined
export function composeEntries(layers, warn) {
  const out = [], ids = new Map()
  const index = rows => rows.forEach(row => {
    ids.set(row.id, row)
    if (row.group && Array.isArray(row.config)) index(row.config)
  })
  for (const patch of structuredClone(layers.flat())) {
    const { id, name, insert, ...overrides } = patch
    const target = ids.get(id)
    if (insert) {
      if (id && !target) { warn('patch insert: entry ' + JSON.stringify(id) + ' not found'); continue }
      const targetRows = id ? target.config : out
      targetRows.push(...insert)
      index(insert)
    } else if (!target) warn('patch: entry ' + JSON.stringify(id) + ' not found')
    else if (name && name !== target.name) warn('patch: name mismatch')
    else Object.assign(target, overrides)
  }
  return out
}
`

async function put(path, contents) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, typeof contents === 'string' ? contents : JSON.stringify(contents))
}

async function fixture(t, { keepPatches, removePatches, keepDependencies = { [shared]: '*' }, omitApi = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'maintain-cold-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const profileDir = join(home, 'profiles', 'web')
  const candidateSlot = join(root, 'install-b')
  const installed = join(candidateSlot, 'node_modules')
  const candidatePackage = join(installed, '@deepseek-ai', 'dsh')
  const appBootDir = join(installed, '@deepseek-ai', 'dsh-app-boot')
  const profileManifest = join(profileDir, 'package.json')
  const before = [core, management, removed, retained]
  const after = [core, management, retained]
  await put(profileManifest, { dsh: { profile: { bundles: before } } })
  await put(join(profileDir, 'cordis.yml'), 'do not touch')
  await put(join(candidatePackage, 'package.json'), { name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' })
  if (!omitApi) {
    await put(join(appBootDir, 'package.json'), { name: '@deepseek-ai/dsh-app-boot', version: '0.2.2-rc.5', main: 'index.mjs' })
    await put(join(appBootDir, 'index.mjs'), appBoot)
    const officialDir = join(installed, '@deepseek-ai', 'dsh-official-bundles')
    await put(join(officialDir, 'package.json'), { name: '@deepseek-ai/dsh-official-bundles', version: '0.2.2-rc.5', main: 'index.mjs' })
    await put(join(officialDir, 'index.mjs'), 'export const RETIRED_BUNDLES = new Set(), INSTALLATION_OWNED_PROFILE_TUPLES = {}')
  }
  const profileModules = join(profileDir, 'node_modules')
  async function bundle(modules, name, patches, dependencies) {
    const dir = join(modules, name)
    await put(join(dir, 'package.json'), { name, main: './plugin.mjs', dependencies, ...(patches && { dsh: { bundle: { patch: './cordis.patch.yml' } } }) })
    await put(join(dir, 'plugin.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(join(root, 'executed'))}, 'plugin ran'); throw Error('executed profile plugin');`)
    if (patches) await put(join(dir, 'cordis.patch.yml'), patches)
  }
  await bundle(installed, core, [{ insert: [row('core', core)] }])
  await bundle(profileModules, management, [{ insert: [row('maintain', management)] }])
  await bundle(profileModules, removed, removePatches ?? [{ insert: [row('remove', removed), row('remove-shared', shared)] }])
  await bundle(profileModules, retained, keepPatches ?? [{ insert: [row('keep', retained), row('keep-shared', shared)] }], keepDependencies)
  await bundle(profileModules, shared)
  return {
    root, profileDir, home, profileManifest, profileModules, appBootDir,
    options: { candidatePackage, candidateSlot, profileDir, home, overlays: [], before, after, disabled: [{ name: removed }] },
  }
}

function assertUntouched(f) {
  return Promise.all([
    assert.rejects(readFile(join(f.root, 'executed')), { code: 'ENOENT' }),
    assert.doesNotReject(async () => assert.equal(await readFile(join(f.profileDir, 'cordis.yml'), 'utf8'), 'do not touch')),
    assert.doesNotReject(async () => assert.deepEqual(JSON.parse(await readFile(f.profileManifest, 'utf8')).dsh.profile.bundles, f.options.before)),
  ])
}

test('冷组合接受已删行 id+config 覆盖的缺失警告，同时保留带非空 profile、home 与 CLI 层的现有行', async (t) => {
  const f = await fixture(t)
  await put(join(f.profileDir, 'cordis.patch.yml'), [{ id: 'remove', name: removed, config: { old: true } }])
  await put(join(f.home, 'cordis.patch.yml'), [{ id: 'keep', config: { changed: 'home' } }])
  const overlay = join(f.root, 'overlay.yml')
  await put(overlay, [{ id: 'maintain', config: { changed: 'cli' } }])
  await assert.doesNotReject(assertColdComposition({ ...f.options, overlays: [overlay] }))
  await assertUntouched(f)
})

test('冷组合拒绝留存 bundle 以新 id 和模块子路径重新声明被移除包', async (t) => {
  const f = await fixture(t, { keepPatches: [{ insert: [row('another-id', `${removed}/subpath`)] }] })
  await assert.rejects(assertColdComposition(f.options), /@third\/remove/)
  await assertUntouched(f)
})

test('冷组合拒绝留存 bundle 通过配置组替换重新导入独占的异 scope 部件', async (t) => {
  const f = await fixture(t, { keepPatches: [
    { insert: [row('kept-group', 'cordis:group', { group: true, config: [] })] },
    { id: 'kept-group', config: [row('alias-id', shared)] },
  ] })
  await assert.rejects(assertColdComposition(f.options), /组|shared|重新导入/)
  await assertUntouched(f)
})

test('冷组合拒绝 bundle 层改写组配置并随被移除的组丢失保留组件', async (t) => {
  const f = await fixture(t, {
    removePatches: [{ insert: [row('group', 'cordis:group', { group: true, config: [row('collision', removed)] })] }],
    keepPatches: [{ id: 'group', config: [row('collision', retained)] }],
  })
  await assert.rejects(assertColdComposition(f.options), /组.*配置覆盖/)
  await assertUntouched(f)
})

test('冷组合拒绝第三方 bundle 中不可判定的配置表达式', async (t) => {
  const f = await fixture(t, { keepPatches: [{ insert: [row('keep', retained, { config: { __jsExpr: 'arbitrary()' } })] }] })
  await assert.rejects(assertColdComposition(f.options), /__jsExpr/)
  await assertUntouched(f)
})

test('冷组合拒绝将被移除 bundle 的独占部件改用另一个导出重新装载', async (t) => {
  const f = await fixture(t, { keepPatches: [{ insert: [row('reintroduced', `${shared}/extra.mjs`)] }], keepDependencies: {} })
  await put(join(f.profileModules, shared, 'extra.mjs'), 'throw Error("never import")')
  await assert.rejects(assertColdComposition(f.options), /重新导入.*@different-scope\/shared/)
  await assertUntouched(f)
})

test('冷组合拒绝保留层插入到被移除组后丢失组件，即使原层复用了该子行 id', async (t) => {
  const f = await fixture(t, {
    removePatches: [
      { id: 'group', insert: [row('same-id', removed)] },
      { insert: [row('group', 'cordis:group', { group: true, config: [] })] },
    ],
    keepPatches: [{ id: 'group', insert: [row('same-id', retained)] }],
  })
  await assert.rejects(assertColdComposition(f.options), /补丁警告|重复/)
  await assertUntouched(f)
})

test('冷组合拒绝独立包名下与已删入口同一个物理文件的硬链接', async (t) => {
  const alias = '@another/alias'
  const f = await fixture(t, { keepPatches: [{ insert: [row('other', alias)] }] })
  const dir = join(f.profileModules, alias)
  await put(join(dir, 'package.json'), { name: alias, main: './actual.mjs' })
  await link(join(f.profileModules, removed, 'plugin.mjs'), join(dir, 'actual.mjs'))
  await assert.rejects(assertColdComposition(f.options), /重新导入.*@another\/alias/)
  await assertUntouched(f)
})

for (const source of ['profile', 'home', 'cli']) {
  test(`冷组合拒绝 ${source} 层的绝对路径插入，即便路径使用另一个名称`, async (t) => {
    const f = await fixture(t)
    const file = source === 'cli' ? join(f.root, 'overlay.yml') : join(source === 'profile' ? f.profileDir : f.home, 'cordis.patch.yml')
    const plugin = join(f.profileModules, removed, 'plugin.mjs')
    const patches = [{ insert: [row('different-id', source === 'cli' ? pathToFileURL(plugin).href : plugin)] }]
    await put(file, patches)
    await assert.rejects(assertColdComposition({ ...f.options, overlays: source === 'cli' ? [file] : [] }), /插入|路径/)
    await assertUntouched(f)
  })
}

test('冷组合拒绝仅安装在 profile 的伪造宿主 API', async (t) => {
  const f = await fixture(t, { omitApi: true })
  const hijack = join(f.profileModules, '@deepseek-ai', 'dsh-app-boot')
  await put(join(hijack, 'package.json'), { name: '@deepseek-ai/dsh-app-boot', version: '0.2.2-rc.5', main: 'index.mjs' })
  await put(join(hijack, 'index.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(join(f.root, 'executed'))}, 'hijack');`)
  await assert.rejects(assertColdComposition(f.options), /宿主.*API/)
  await assertUntouched(f)
})

test('冷组合拒绝槽内 API 包的入口越槽链接', async (t) => {
  const f = await fixture(t, { omitApi: true })
  await put(join(f.appBootDir, 'package.json'), { name: '@deepseek-ai/dsh-app-boot', version: '0.2.2-rc.5', main: 'index.mjs' })
  const foreign = join(f.root, 'other-install')
  await put(join(foreign, 'index.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(join(f.root, 'executed'))}, 'hijack');`)
  await symlink(foreign, join(f.appBootDir, 'foreign'), process.platform === 'win32' ? 'junction' : 'dir')
  await put(join(f.appBootDir, 'package.json'), { name: '@deepseek-ai/dsh-app-boot', main: 'foreign/index.mjs' })
  await assert.rejects(assertColdComposition(f.options), /宿主.*API.*槽/)
  await assertUntouched(f)
})

test('冷组合加载宿主 API 时拒绝候选槽外的传递依赖', async (t) => {
  const f = await fixture(t)
  const foreign = join(f.root, 'outside.mjs')
  await put(foreign, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(join(f.root, 'executed'))}, 'hijack');`)
  await put(join(f.appBootDir, 'index.mjs'), `import ${JSON.stringify(pathToFileURL(foreign).href)};\n${appBoot}`)
  await assert.rejects(assertColdComposition(f.options), /宿主.*依赖.*槽/)
  await assertUntouched(f)
})

test('冷组合拒绝未知 overlay、保留条目重排或与读取清单不一致', async (t) => {
  const f = await fixture(t)
  await assert.rejects(assertColdComposition({ ...f.options, overlays: undefined }), /overlay/)
  await assert.rejects(assertColdComposition({ ...f.options, overlays: [{ id: 'maintain', disabled: false }] }), /overlay.*解析快照/)
  await assert.rejects(assertColdComposition({ ...f.options, after: [...f.options.after].reverse() }), /顺序/)
  await assert.rejects(assertColdComposition({ ...f.options, before: [...f.options.before].reverse(), after: [...f.options.after].reverse() }), /清单/)
  assert.deepEqual((await readdir(f.profileDir)).sort(), ['cordis.yml', 'node_modules', 'package.json'])
})

// 安装槽是独立的可选集成输入；profile 与 home 始终从临时夹具生成。
const installedCandidate = process.env.DSH_COLD_COMPOSITION_TEST_PACKAGE
if (installedCandidate) {
  test('真实宿主公开 API 接受默认 Web、preset/group、动态官方行和多层配置', async (t) => {
    const f = await fixture(t, { omitApi: true })
    const web = '@deepseek-ai/dsh-web-app'
    const before = [core, web, ...f.options.before.slice(1)]
    const after = before.filter(name => name !== removed)
    await put(f.profileManifest, { dsh: { profile: { bundles: before } } })
    await put(join(f.profileDir, 'cordis.patch.yml'), [{ id: 'remove', name: removed, config: { old: true } }])
    await put(join(f.home, 'cordis.patch.yml'), [{ id: 'hmr', config: { root: [] } }])
    const overlay = join(f.root, 'overlay.yml')
    await put(overlay, [{ id: 'remove', disabled: true }])
    const options = { ...f.options, candidatePackage: installedCandidate, candidateSlot: undefined, before, after, overlays: [overlay] }
    await assert.doesNotReject(assertColdComposition(options))
    await assertUntouched({ ...f, options })
  })
}
