// 本机 SDK 探测:按类型在常见安装位置与 PATH 上找版本可执行程序,返回候选 bin 目录。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, delimiter } from 'node:path'

import { detectLocalSdks } from '../src/lib/sdk-detect.mjs'
import { BUILTIN_SDK_PROFILES } from '../src/model/builtin-sdk-profiles.js'

const WINDOWS = process.platform === 'win32'
const profileOf = (id) => BUILTIN_SDK_PROFILES.find((item) => item.id === id)
const temp = (prefix) => mkdtempSync(join(tmpdir(), prefix))
const cleanup = (dir) => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
const exeName = (name) => (WINDOWS ? `${name}.exe` : name)
// 不做宿主扫描:scanDirs 置空,探测只用用例注入的 env,不去扫真实安装(/usr/lib/jvm 等)
const NO_SCAN = Object.freeze([])

const putExe = (dir, name) => {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, exeName(name))
  writeFileSync(file, 'x')
  if (!WINDOWS) chmodSync(file, 0o755)
  return file
}

test('本机发现:按 PATH 与环境变量列目录，不试跑版本命令', async t => {
  const root = temp('sdk-detect-')
  try {
    const javaHome = join(root, 'jdk-21')
    const bin = join(javaHome, 'bin')
    putExe(bin, 'java')
    // PATH 上也放一份不同的安装
    const other = join(root, 'other')
    putExe(other, 'java')

    const run = t.mock.fn(async () => ({ stdout: 'unexpected', stderr: '' }))
    const items = await detectLocalSdks({
      type: 'java',
      profile: profileOf('java'),
      env: { JAVA_HOME: javaHome, PATH: other },
      run,
      scanDirs: NO_SCAN,
    })
    const dirs = items.map((item) => item.binDir)
    assert.ok(dirs.includes(bin), 'JAVA_HOME 下的 bin 目录在候选里')
    assert.ok(dirs.includes(other), 'PATH 上的目录在候选里')
    assert.equal(run.mock.callCount(), 0)
    assert.ok(items.every(item => item.version === null))
  } finally { cleanup(root) }
})

test('本机探测:没有可执行文件时不给候选', async () => {
  const root = temp('sdk-detect-none-')
  try {
    const items = await detectLocalSdks({
      type: 'java',
      profile: profileOf('java'),
      env: { JAVA_HOME: join(root, 'missing'), PATH: '' },
      run: async () => ({ stdout: '', stderr: '' }),
      scanDirs: NO_SCAN,
    })
    assert.deepEqual(items, [])
  } finally { cleanup(root) }
})

test('本机探测:类型没有版本命令或未知类型时返回空', async () => {
  const items = await detectLocalSdks({ type: 'generic', profile: null, env: { PATH: '' } })
  assert.deepEqual(items, [])
})
