#!/usr/bin/env node
// 把运行看板的 client 半区打成宿主可直接 <script> 执行的自注册产物。
//
// 宿主 0.2.2-rc.5 的 dsh-client-modules 读取 exports["./client"] 指向的原始文件,
// 用 document.createElement('script') 加载:不解析 ESM,也不追相对 import。
// 所以交付物必须是一个已经拼好的浏览器脚本,里面恰好一次
// window.__ModuleLoader__.load({ id, factory })。
//
// 真实客户端仍是 src/client.js:它自己就是自注册格式,React 与 ReactDOM 经 factory 的
// require 由宿主模块表解析,因此打进产物的部分只有它自己以及它 import 的纯 ESM 模块
// (src/client/** 与 src/shared/**)。watcher 用 packages/dsh-stock-assistant 的 esbuild。
//
// 用法:
//   node scripts/build-client.mjs            写入 lib/client.js
//   node scripts/build-client.mjs --check     只校验产物是否与源码同步(不写盘)

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// 面板是唯一入口:配置编辑器由 src/client.js 相对 import 进来,一起进同一个 IIFE,
// 面板那次自注册里同时交出编辑器的导出面,不再有第二个 exports 子路径
export const ENTRY = join(PACKAGE_ROOT, 'src', 'client.js')
export const DEFAULT_OUT = join(PACKAGE_ROOT, 'lib', 'client.js')
export const PACKAGE_NAME = '@mzzsfy/dsh-run-dashboard'

const localRequire = createRequire(import.meta.url)

// esbuild 是本包的开发依赖(与仓库其他包同版本),解析顺序交给 Node:
// 包内 node_modules → 仓库根解析桥。不从别的包的 node_modules 里取
export function loadEsbuild() {
  try {
    return localRequire('esbuild')
  } catch {
    throw new Error('找不到 esbuild:在包目录(或仓库根)执行 npm install 安装开发依赖')
  }
}

export const BUILD_OPTIONS = Object.freeze({
  bundle: true,
  // 宿主只执行普通脚本:不产出任何 import/export 语句
  format: 'iife',
  platform: 'browser',
  target: ['chrome120', 'safari17'],
  // 自注册外壳由入口自己写,esbuild 只负责把相对 import 内联并保守转译
  external: ['react', 'react-dom', 'react-dom/client', '@mzzsfy/dsh-common-tools/client'],
  legalComments: 'none',
  charset: 'utf8',
  logLevel: 'silent',
})

const NORMALIZE = (text) => text.replace(/\r\n/g, '\n')

export async function bundleClient({ root = PACKAGE_ROOT, entry = ENTRY, outDir = null, outFile = null } = {}) {
  const esbuild = loadEsbuild()
  const result = await esbuild.build({
    ...BUILD_OPTIONS,
    entryPoints: [entry],
    absWorkingDir: root,
    write: false,
    outfile: 'client.js',
  })
  if (result.errors?.length > 0) throw new Error(result.errors.map((error) => error.text).join('\n'))
  const text = NORMALIZE(result.outputFiles[0].text)
  const target = outFile ?? (outDir === null ? DEFAULT_OUT : join(outDir, 'client.js'))
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, text, 'utf8')
  return { outFile: target, id: PACKAGE_NAME, bytes: Buffer.byteLength(text), text }
}

/** 只构建不落盘:返回产物文本。--check 与测试都用它,不产生临时文件 */
export async function buildText({ root = PACKAGE_ROOT, entry = ENTRY } = {}) {
  const esbuild = loadEsbuild()
  const result = await esbuild.build({
    ...BUILD_OPTIONS,
    entryPoints: [entry],
    absWorkingDir: root,
    write: false,
    outfile: 'client.js',
  })
  if (result.errors?.length > 0) throw new Error(result.errors.map((error) => error.text).join(NEWLINE))
  return NORMALIZE(result.outputFiles[0].text)
}

export async function checkClient({ root = PACKAGE_ROOT, entry = ENTRY, outFile = DEFAULT_OUT } = {}) {
  const expected = await buildText({ root, entry })
  let actual = null
  try {
    actual = NORMALIZE(await readFile(outFile, 'utf8'))
  } catch {
    return { ok: false, reason: 'missing', outFile }
  }
  return actual === expected ? { ok: true, outFile } : { ok: false, reason: 'stale', outFile }
}

/** 产物里 __ModuleLoader__.load 出现的次数:必须恰好一次。 */
export function loadCallCount(source) {
  return (source.match(/__ModuleLoader__\.load\(/g) ?? []).length
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  if (process.argv.includes('--check')) {
    const result = await checkClient()
    if (result.ok === false) {
      console.error(`client 产物不同步(${result.reason}): ${result.outFile}`)
      process.exit(1)
    }
    console.log(`client 产物已同步: ${result.outFile}`)
  } else {
    const result = await bundleClient()
    console.log(`client 产物已写出: ${result.outFile} (${result.bytes} 字节)`)
  }
}
