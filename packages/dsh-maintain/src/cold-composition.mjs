import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import * as nodeModule from 'node:module'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { parentPort, Worker, workerData } from 'node:worker_threads'

const { createRequire, isBuiltin, registerHooks } = nodeModule
const DSH = '@deepseek-ai/dsh'
const HOST_BOOT = '@deepseek-ai/dsh-app-boot'
const OFFICIAL = '@deepseek-ai/dsh-official-bundles'
const HOST_PATH = ['node_modules', ...DSH.split('/')]
const PROBE = 'dsh-maintain 冷组合'
const WORKER_TASK = 'dsh-maintain/cold-composition'
const WORKER_TIMEOUT_MS = 60 * 1000
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const SUBPATH_PART = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/
const GROUP = 'cordis:group'
const PRESET = '@deepseek-ai/dsh-agent-preset'
const ROW_FIELDS = new Set(['id', 'name', 'config', 'group', 'disabled', 'inject', 'intercept', 'isolate'])
const USER_OVERRIDE_FIELDS = new Set(['id', 'name', 'config', 'disabled', 'inject', 'intercept', 'isolate'])
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function check(ok, reason) {
  if (!ok) throw new Error(`${PROBE}: ${reason}`)
}

const mapping = (value) => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
const text = (value) => typeof value === 'string' && value.trim() === value && value.length > 0
const absolute = (value) => typeof value === 'string' && isAbsolute(value)
const packageName = (value) => typeof value === 'string' && PACKAGE_NAME.test(value) && !isBuiltin(value)
const sameOrder = (left, right) => Array.isArray(left) && left.length === right.length && left.every((v, i) => v === right[i])
const contains = (parent, child) => {
  const path = relative(parent, child)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}
const samePath = (a, b) => relative(a, b) === ''

function validateInputs({ candidatePackage, candidateSlot, profileDir, home, overlays, before, after, disabled }) {
  check([candidatePackage, profileDir, home].every(absolute) && (candidateSlot === undefined || absolute(candidateSlot)), '需要明确的安装槽、profile 与 home 路径')
  check(Array.isArray(overlays), '缺少已知的 CLI overlay 清单')
  check(overlays.every(absolute), 'CLI overlay 必须全部为实际重启 argv 的绝对文件路径，不能用当前宿主的解析快照')
  check([before, after].every(list => Array.isArray(list) && list.every(packageName) && new Set(list).size === list.length), 'bundle 清单包含无效或重复的名称')
  check(Array.isArray(disabled) && disabled.every(row => row && packageName(row.name)), '禁用清单无效')
  const names = new Set(disabled.map(row => row.name))
  check(names.size === disabled.length && [...names].every(name => before.includes(name)) && sameOrder(after, before.filter(name => !names.has(name))), '保留 bundle 的顺序或禁用清单不一致')
}

function statIfPresent(path) {
  try { return lstatSync(path) } catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

function readManifest(dir) {
  const file = join(dir, 'package.json')
  check(statSync(file).isFile(), 'package.json 不是常规文件')
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  check(mapping(manifest), 'package.json 不是映射')
  return manifest
}

async function loadHostApi(slot, installAnchor, name, version) {
  try {
    const requireFromHost = createRequire(installAnchor)
    const entry = realpathSync(requireFromHost.resolve(name))
    check(contains(slot, entry), `宿主 API ${name} 入口越出候选槽`)
    const pkg = requireFromHost.resolve.paths(name).map(path => join(path, name))
      .find(path => statIfPresent(join(path, 'package.json')))
    check(pkg && contains(slot, realpathSync(pkg)) && contains(realpathSync(pkg), entry), `宿主 API ${name} 不属于候选槽内的软件包`)
    const manifest = readManifest(pkg)
    check(manifest.name === name && manifest.version === version, `宿主 API ${name} 与候选槽版本不符`)
    return await import(pathToFileURL(entry).href)
  } catch (error) {
    throw new Error(`${PROBE}: 无法加载候选槽宿主 API ${name}: ${error.message}`)
  }
}

function readPatch(api, file, optional = false) {
  const info = statIfPresent(file)
  if (info === undefined && optional) return []
  check(info?.isFile(), `补丁 ${file} 不存在或不是常规文件`)
  return api.loadOverlayPatches(PROBE, file)
}

function assertData(value, label, allowExpression, seen = new WeakSet(), parentKey = '') {
  if (value === null || ['boolean', 'number', 'string'].includes(typeof value)) return
  check((mapping(value) || Array.isArray(value)) && !seen.has(value), `${label} 含无法核验的结构或循环引用`)
  seen.add(value)
  for (const [key, field] of Object.entries(value)) {
    const platformDisabled = allowExpression === 'platform' && parentKey === 'disabled'
      && typeof field === 'string' && /^process\.platform (?:===|!==) ['"][a-z0-9]+['"]$/.test(field)
    check(!DANGEROUS_KEYS.has(key) && (key !== '__jsExpr' || ((allowExpression === 'official' || platformDisabled) && typeof field === 'string')), `${label} 含无法核验的配置键 ${key}`)
    assertData(field, label, allowExpression, seen, key)
  }
  seen.delete(value)
}

function visitRows(rows, visit, label) {
  check(Array.isArray(rows), `${label} 不是行列表`)
  for (const row of rows) {
    check(mapping(row) && (row.id === undefined || text(row.id)) && text(row.name) && Object.keys(row).every(key => ROW_FIELDS.has(key)), `${label} 含无法核验的装载行`)
    check(row.group === undefined || row.group === null || typeof row.group === 'boolean', `${label} 含动态组标记`)
    check(row.disabled === undefined || row.disabled === null || typeof row.disabled === 'boolean' || (mapping(row.disabled) && typeof row.disabled.__jsExpr === 'string'), `${label} 含无法核验的 disabled`)
    visit(row)
    if (row.group || row.name === GROUP) {
      check(row.group === true && row.name === GROUP, `${label} 含非标准组入口 ${row.name}`)
      visitRows(row.config, visit, label)
    } else if (row.name === PRESET) {
      check(mapping(row.config), `${label} 含无法核验的 preset 配置`)
      visitRows(row.config.plugins, visit, label)
    }
  }
}

function validateBundlePatches(patches, name, trusted) {
  const inserted = []
  for (const patch of patches) {
    check(mapping(patch) && Object.keys(patch).every(key => key === 'insert' || ROW_FIELDS.has(key)), `bundle ${name} 含未知补丁`)
    assertData(patch, `bundle ${name}`, trusted ? 'official' : 'platform')
    if (Object.hasOwn(patch, 'insert')) {
      check((patch.id === undefined || text(patch.id)) && Object.keys(patch).every(key => key === 'id' || key === 'insert'), `bundle ${name} 含无法核验的插入补丁`)
      visitRows(patch.insert, row => inserted.push(row), name)
    } else {
      check(text(patch.id) && (patch.name === undefined || text(patch.name)) && !Object.hasOwn(patch, 'group'), `bundle ${name} 含无法核验的组或行覆盖`)
    }
  }
  return inserted
}

function validateUserPatches(patches, label) {
  for (const patch of patches) {
    check(mapping(patch) && !Object.hasOwn(patch, 'insert') && Object.keys(patch).every(key => USER_OVERRIDE_FIELDS.has(key)), `${label} 包含无法核验的自定义插入或覆盖`)
    check(text(patch.id) && (patch.name === undefined || text(patch.name)), `${label} 包含无效的 id/name 覆盖`)
    assertData(patch, label, false)
  }
}

function bundleLayers(api, { before, after, profileDir }, installAnchor, slot, version, official) {
  const exemptions = before.length ? api.readProfileVersionExemptions(profileDir) : {}
  return before.map(packageName => {
    const packageDir = realpathSync(api.resolveBundleDir(PROBE, packageName, installAnchor, profileDir))
    const manifest = readManifest(packageDir)
    const bundle = manifest.dsh?.bundle
    check(manifest.name === packageName && mapping(bundle) && !official.RETIRED_BUNDLES.has(packageName), `目标宿主无法确认 bundle ${packageName}`)
    api.assertBundlePlatform(bundle.platforms, process.platform)
    if (after.includes(packageName)) {
      const issue = api.evaluatePluginCompatibility(manifest, exemptions, version)
      check(issue === undefined || issue.exempted, `目标宿主会跳过不兼容的保留 bundle ${packageName}`)
    }
    const patchPaths = api.bundlePatchPaths(packageDir, bundle)
    const patches = patchPaths.flatMap(file => {
      check(contains(packageDir, realpathSync(file)), `bundle ${packageName} 补丁路径越界`)
      return readPatch(api, file)
    })
    const ownedPackages = new Set([packageName, ...['dependencies', 'peerDependencies', 'optionalDependencies'].flatMap(field => Object.keys(manifest[field] ?? {}))])
    return { packageName, packageDir, patchPaths, patches, ownedPackages, inserted: validateBundlePatches(patches, packageName, contains(slot, packageDir)) }
  })
}

function rowIndex(rows) {
  const index = new Map()
  const add = (entries) => {
    for (const row of entries) {
      check(text(row.id) && !index.has(row.id), `重复或无法核验的装载行 id ${row.id}`)
      index.set(row.id, row)
      if (row.group) add(row.config)
    }
  }
  add(rows)
  return index
}

function compose(api, layers) {
  const warnings = []
  const rows = api.composeEntries(layers, warning => warnings.push(warning))
  visitRows(rows, () => {}, '组合结果')
  return { rows, warnings, index: rowIndex(rows) }
}

function rowSpecifier(name) {
  const parts = name.split('/')
  const root = parts.splice(0, name.startsWith('@') ? 2 : 1).join('/')
  check(packageName(root) && parts.every(part => SUBPATH_PART.test(part)), `无法核验模块路径或动态入口 ${name}`)
  check(root !== '@deepseek-ai/cordis-plugin-include' && root !== '@deepseek-ai/cordis-plugin-group' && (root !== PRESET || name === PRESET), `无法核验自定义树入口 ${name}`)
  return root
}

function ancestorSelfReference(profileDir) {
  let current = dirname(profileDir)
  while (true) {
    if (statIfPresent(join(current, 'package.json'))) {
      const manifest = readManifest(current)
      return manifest.exports == null ? undefined : manifest.name
    }
    const parent = dirname(current)
    if (parent === current || basename(current) === 'node_modules') return undefined
    current = parent
  }
}

// 只解析文件与 manifest，不 import profile 模块。优先 profile 本地包，再用宿主纯 API 提供的包映射。
function moduleIdentity(name, profileDir, selfReferences, resolution) {
  if (name === GROUP) return null
  const root = rowSpecifier(name)
  check(!selfReferences.has(root), `无法核验 profile exports 自引用模块 ${name}`)
  try {
    const local = join(profileDir, 'node_modules', root)
    let dir, anchor
    if (statIfPresent(local)) {
      dir = realpathSync(local)
      anchor = pathToFileURL(join(profileDir, 'cordis.yml')).href
    } else {
      const entry = resolution.entries.find(item => item.name === root)
      check(entry, '未找到宿主映射')
      dir = realpathSync(entry.packageDir)
      anchor = pathToFileURL(entry.declarer).href
    }
    const manifest = readManifest(dir)
    check(manifest.name === root, `实际归属 ${manifest.name} 与声明不符`)
    const module = realpathSync(fileURLToPath(import.meta.resolve(name, anchor)))
    const file = statSync(module, { bigint: true })
    check(contains(dir, module) && file.isFile() && file.ino !== 0n, '模块入口越出所属包或无可核验的文件标识')
    return { root, module, fileKey: `${file.dev}/${file.ino}` }
  } catch (error) {
    throw new Error(`${PROBE}: 无法核验模块 ${name}: ${error.message}`)
  }
}

function leafRow(row) {
  if (!row.group) return row
  const { config, ...metadata } = row
  return metadata
}

async function verify(options) {
  const { candidatePackage, candidateSlot, profileDir, home, overlays, before, after, disabled } = options
  const slot = realpathSync(candidateSlot ?? dirname(dirname(dirname(candidatePackage))))
  const hostDir = realpathSync(candidatePackage)
  check(samePath(join(slot, ...HOST_PATH), hostDir), '候选宿主不在指定安装槽')
  const profileRoot = realpathSync(profileDir)
  check(!contains(profileRoot, slot) && !contains(slot, profileRoot), '候选安装槽与 profile 不能交叠')
  check(typeof registerHooks === 'function', '当前 Node 不支持隔离宿主 API 依赖')
  // 解析可以检查 profile 文件，执行只允许候选槽自己的模块及 Node 内置模块。
  registerHooks({ load(url, context, next) {
    check(url.startsWith('node:') || (url.startsWith('file:') && contains(slot, realpathSync(fileURLToPath(url)))), '宿主 API 依赖越出候选槽')
    return next(url, context)
  } })
  const installAnchor = join(hostDir, 'package.json')
  check(samePath(realpathSync(installAnchor), installAnchor), '候选宿主清单链接越界')
  const host = readManifest(hostDir)
  check(host.name === DSH && text(host.version), '候选安装槽不包含已验证的 DSH 宿主')
  const api = await loadHostApi(slot, installAnchor, HOST_BOOT, host.version)
  const official = await loadHostApi(slot, installAnchor, OFFICIAL, host.version)
  check(['composeEntries', 'loadOverlayPatches', 'resolveBundleDir', 'bundlePatchPaths', 'createRuntimeResolution', 'assertBundlePlatform', 'readProfileVersionExemptions', 'evaluatePluginCompatibility'].every(name => typeof api[name] === 'function') && api.PROFILE_PATCH_FILENAME === 'cordis.patch.yml', '目标宿主缺少可靠的纯组合 API')
  check(official.RETIRED_BUNDLES instanceof Set && mapping(official.INSTALLATION_OWNED_PROFILE_TUPLES), '目标宿主缺少官方 bundle API')

  const profileManifest = readManifest(profileDir)
  const selfReferences = new Set([profileManifest.exports == null ? undefined : profileManifest.name, ancestorSelfReference(profileDir)])
  check(sameOrder(profileManifest.dsh?.profile?.bundles, before), '磁盘 profile bundle 清单与 before 不符')
  const retiredTuple = official.INSTALLATION_OWNED_PROFILE_TUPLES[basename(profileDir)]
  check(!sameOrder(retiredTuple, before) && !sameOrder(retiredTuple, after), '目标宿主会自动改写该官方 bundle 清单')
  check(!statIfPresent(join(profileDir, '.dsh-module-fallback')), '存在旧版依赖投影，无法可靠核验冷启动模块路径')
  const disabledNames = new Set(disabled.map(row => row.name))
  const layers = bundleLayers(api, options, installAnchor, slot, host.version, official)
  const keptLayers = layers.filter(layer => !disabledNames.has(layer.packageName))
  const droppedLayers = layers.filter(layer => disabledNames.has(layer.packageName))
  const carrierIds = new Set(layers.flatMap(layer => layer.inserted.filter(row => row.group || row.name === PRESET).map(row => row.id)))
  for (const layer of layers) {
    for (const patch of layer.patches) {
      check(!Object.hasOwn(patch, 'config') || !carrierIds.has(patch.id), `bundle ${layer.packageName} 包含无法核验的组/preset 配置覆盖 ${patch.id}`)
    }
  }
  const patchFile = api.PROFILE_PATCH_FILENAME
  const custom = [
    ['profile 层', readPatch(api, join(profileDir, patchFile), true)],
    ['home 层', readPatch(api, join(home, patchFile), true)],
    ['CLI overlay', overlays.flatMap(file => readPatch(api, file))],
  ]
  for (const [label, patches] of custom) validateUserPatches(patches, label)

  const baseline = compose(api, layers.map(layer => layer.patches))
  for (const [label, patches] of custom) {
    for (const patch of patches) {
      const target = baseline.index.get(patch.id)
      check(!Object.hasOwn(patch, 'config') || !(target?.group || target?.name === PRESET), `${label} 包含无法核验的组/preset 配置覆盖 ${patch.id}`)
    }
  }
  const customPatches = custom.map(([, patches]) => patches)
  const original = compose(api, [...layers.map(layer => layer.patches), ...customPatches])
  const candidate = compose(api, [...keptLayers.map(layer => layer.patches), ...customPatches])
  check(![...original.warnings, ...candidate.warnings].some(warning => warning.startsWith('patch insert:')), '组合有未生效的插入补丁警告，无法证明装载行归属')
  const droppedIds = new Set(droppedLayers.flatMap(layer => layer.inserted.map(row => row.id)).filter(text))
  const droppedDirs = droppedLayers.map(layer => layer.packageDir)
  const expectedDropped = new Set([...droppedIds].filter(id => original.index.has(id) && !candidate.index.has(id)))
  // 普通覆盖缺失时只会空操作；若插入目标消失，保留层的行也会丢失。
  const allowedWarnings = new Set([...expectedDropped].map(id => `patch: entry ${JSON.stringify(id)} not found`))
  const oldWarnings = [...original.warnings]
  for (const warning of candidate.warnings) {
    const index = oldWarnings.indexOf(warning)
    if (index >= 0) oldWarnings.splice(index, 1)
    else check(allowedWarnings.has(warning), `目标组合新增无法核验的补丁警告：${warning}`)
  }

  const createResolution = (active) => api.createRuntimeResolution({
    installAnchor, home, profile: { name: basename(profileDir), dir: profileDir, layers: active, patchPath: join(profileDir, patchFile), patches: [], skippedBundles: [] },
  })
  const [beforeResolution, afterResolution] = await Promise.all([createResolution(layers), createResolution(keptLayers)])
  const installedPackages = new Set(afterResolution.entries.filter(entry => entry.scope === 'installation').map(entry => entry.name))
  const sharedModules = new Set(keptLayers.flatMap(layer => layer.inserted.flatMap(row => {
    if (row.name === GROUP) return []
    const root = rowSpecifier(row.name)
    return layer.ownedPackages.has(root) || installedPackages.has(root) ? [row.name] : []
  })))
  const droppedRoots = new Set(), droppedModules = new Set()
  for (const layer of droppedLayers) {
    for (const row of layer.inserted) {
      const identity = moduleIdentity(row.name, profileDir, selfReferences, beforeResolution)
      if (!identity) continue
      droppedRoots.add(identity.root)
      if (!sharedModules.has(row.name)) droppedModules.add(identity.fileKey)
    }
  }
  visitRows(candidate.rows, row => {
    if (row.name === GROUP) return
    check(!disabledNames.has(rowSpecifier(row.name)), `被移除 bundle 的模块重新导入：${row.name}`)
    const identity = moduleIdentity(row.name, profileDir, selfReferences, afterResolution)
    const previous = moduleIdentity(row.name, profileDir, selfReferences, beforeResolution)
    check(samePath(previous.module, identity.module) && previous.fileKey === identity.fileKey, `保留模块 ${row.name} 的实际入口因禁用而改变`)
    check(!droppedDirs.some(dir => contains(dir, identity.module)) && !droppedModules.has(identity.fileKey)
      && (!droppedRoots.has(identity.root) || sharedModules.has(row.name)), `被移除 bundle 的模块重新导入：${row.name}`)
  }, '目标组合')
  for (const [id, row] of original.index) {
    const next = candidate.index.get(id)
    check(expectedDropped.has(id) || (next && isDeepStrictEqual(leafRow(row), leafRow(next))), `保留装载行 ${id} 在目标组合中丢失或被覆盖`)
  }
  for (const id of candidate.index.keys()) check(original.index.has(id), `目标组合引入了未批准的装载行 ${id}`)
}

/** 只读核验：调用方负责禁用资格、锁定候选安装槽及核验与落盘之间的变更。 */
export async function assertColdComposition(options) {
  validateInputs(options)
  const { candidatePackage, candidateSlot, profileDir, home, overlays, before, after, disabled } = options
  await new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { task: WORKER_TASK, options: { candidatePackage, candidateSlot, profileDir, home, overlays, before, after, disabled: disabled.map(({ name }) => ({ name })) } },
      execArgv: ['--experimental-import-meta-resolve'],
      env: {},
    })
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve()
      void worker.terminate()
    }
    const timer = setTimeout(() => finish(new Error(`${PROBE}: 目标宿主组合核验超时`)), WORKER_TIMEOUT_MS)
    worker.once('message', result => finish(result?.ok === true ? null : new Error(result?.error ?? `${PROBE}: 无有效核验结果`)))
    worker.once('error', finish)
    worker.once('exit', code => finish(new Error(`${PROBE}: 核验 worker 未返回结果 (${code})`)))
  })
}

if (parentPort && workerData?.task === WORKER_TASK) {
  try {
    await verify(workerData.options)
    parentPort.postMessage({ ok: true })
  } catch (error) {
    parentPort.postMessage({ ok: false, error: String(error?.message ?? error) })
  }
}
