import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { chmod, link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectPaths, projectSnapshot } from '../src/lib/project-snapshot.mjs'

const windows = process.platform === 'win32'
async function fresh(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'snapshot-')))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }))
  return root
}

const rejects = (root, paths, pattern) => assert.rejects(() => projectSnapshot(root, paths), error => {
  assert.match(error.message, pattern)
  assert.equal(error.message.includes(root), false)
  return true
})

test('文件清单：按 UTF-8 字节排序，支持连字符、中文、空格和构建产物，不改原数组', () => {
  const input = ['子目录/说明.txt', 'src/my-page.js', 'dist/app.jar', 'build/main.class', 'a b.txt', 'Z.TXT']
  const sorted = projectPaths(input)
  assert.deepEqual(sorted, ['Z.TXT', 'a b.txt', 'build/main.class', 'dist/app.jar', 'src/my-page.js', '子目录/说明.txt'])
  assert.equal(input[0], '子目录/说明.txt')
})

test('文件清单：非规范名称、非法路径、链接式设备名、缓存与密钥均拒绝', () => {
  for (const path of [null, 1, '', ' a', 'a ', 'a.', 'a/b.', 'src/ n', 'a\0b', 'a\rb', 'a\nb', 'a\x7fb', 'a\\b', '../x', '/x', './a', 'a//b',
    'C:/x', 'C:\\x', 'a:note', 'a<b', 'a>b', 'a"b', 'a|b', 'a?b', 'a*b', 'con', 'com1.txt', 'aux.log.bak', 'LPT9.log', 'nul',
    '.git/config', 'dir/.hidden', '.env', 'sub/.env.production', 'id_rsa', 'id_ed25519', 'server.pem', 'tls.key', 'client.pfx', 'sign.jks',
    'node_modules/a', 'pkg/node_modules/a', '__pycache__/a', 'dir/.venv/a', 'e\u0301', '\ud800']) {
    assert.throws(() => projectPaths([path]), /路径/, String(path))
  }
})

test('手动清单和确认后重新取快照均排除凭据，不能借子目录或大小写绕过', async t => {
  const root = await fresh(t)
  for (const path of ['dummy.ppk', 'id_ed25519_sk', 'credentials.json', 'sub/KEY.PPK', 'service-account/app.js']) {
    assert.throws(() => projectPaths([path]), /密钥/, path)
    await rejects(root, [path], /密钥/)
  }
})

test('文件清单：文件数上下限与重复项；仅 Windows 折叠大小写', () => {
  const paths = Array.from({ length: 128 }, (_, i) => `f${i}`)
  assert.equal(projectPaths(paths).length, paths.length)
  for (const invalid of ['a', [], [...paths, 'extra']]) assert.throws(() => projectPaths(invalid), /清单/)
  assert.throws(() => projectPaths(['a', 'a']), /重复/)
  if (windows) assert.throws(() => projectPaths(['a', 'A']), /重复/)
  else assert.deepEqual(projectPaths(['a', 'A']), ['A', 'a'])
})

test('项目快照：只读选中的文件，二进制与空文件不变，摘要和执行位对应实际内容', async t => {
  const root = await fresh(t)
  await mkdir(join(root, 'src'))
  await writeFile(join(root, 'src', 'my-page.js'), '甲乙')
  await chmod(join(root, 'src', 'my-page.js'), 0o755)
  await writeFile(join(root, 'a b'), Buffer.from([0, 255, 0]))
  await writeFile(join(root, 'empty'), '')
  await writeFile(join(root, 'unlisted'), 'outside-manifest')
  const { files, bytes } = await projectSnapshot(root, ['src/my-page.js', 'empty', 'a b'])
  assert.deepEqual(files.map(file => file.path), ['a b', 'empty', 'src/my-page.js'])
  assert.deepEqual(files[0].data, Buffer.from([0, 255, 0]))
  assert.equal(files[1].data.length, 0)
  assert.equal(files[2].data.toString(), '甲乙')
  assert.equal(files[2].sha256, createHash('sha256').update('甲乙').digest('hex'))
  assert.equal(files[2].executable, !windows)
  assert.equal(bytes, Buffer.byteLength('甲乙') + 3)
})

test('项目快照：根目录异常、缺文件和目录均不能作为文件上传，不暴露宿主路径', async t => {
  const root = await fresh(t)
  await mkdir(join(root, 'dir'))
  await writeFile(join(root, 'file'), 'x')
  await rejects(root, ['missing'], /存在|访问/)
  await rejects(root, ['dir'], /普通|目录/)
  await rejects(join(root, 'missing'), ['a'], /工作区/)
  await rejects(join(root, 'file'), ['a'], /工作区/)
})

test('项目快照：合计恰好 8 MiB 可用，多一个字节即拒绝', async t => {
  const root = await fresh(t)
  const max = 8 * 1024 * 1024
  await writeFile(join(root, 'a'), Buffer.alloc(max - 1))
  await writeFile(join(root, 'b'), 'b')
  assert.equal((await projectSnapshot(root, ['a', 'b'])).bytes, max)
  await writeFile(join(root, 'b'), 'bb')
  await rejects(root, ['a', 'b'], /上限/)
})

test('项目快照：工作区本身和子目录的链接均拒绝，硬链拒绝；真实目录不受影响', async t => {
  const parent = await fresh(t)
  const root = join(parent, 'root')
  const outside = join(parent, 'outside')
  await mkdir(join(root, 'real'), { recursive: true })
  await mkdir(outside)
  await writeFile(join(root, 'real', 'a'), 'ok')
  await writeFile(join(outside, 'file'), 'outside')
  for (const [name, dest] of [['linked', outside], ['inside', join(root, 'real')]]) {
    await symlink(dest, join(root, name), windows ? 'junction' : 'dir')
  }
  await link(join(outside, 'file'), join(root, 'hard'))
  await rejects(root, ['linked/file'], /链接/)
  await rejects(root, ['inside/a'], /链接/)
  await rejects(join(root, 'inside'), ['a'], /链接/)
  await rejects(root, ['hard'], /硬链/)
  if (!windows) {
    await symlink(join(root, 'real', 'a'), join(root, 'alias'))
    await rejects(root, ['alias'], /链接|普通/)
    execFileSync('mkfifo', [join(root, 'pipe')])
    await rejects(root, ['pipe'], /普通/)
  }
  assert.equal((await projectSnapshot(root, ['real/a'])).files[0].data.toString(), 'ok')
})

test('项目快照：工作区是仓库子目录时遵守父级忽略规则与例外，不受外部 Git 变量重定向', async t => {
  const parent = await fresh(t)
  execFileSync('git', ['init', parent], { stdio: 'ignore' })
  const root = join(parent, 'inner')
  await mkdir(root)
  await writeFile(join(parent, '.gitignore'), '/inner/*.txt\n!/inner/keep.txt\n')
  await writeFile(join(root, 'blocked.txt'), 'no')
  await writeFile(join(root, 'keep.txt'), 'yes')
  const previous = process.env.GIT_DIR
  process.env.GIT_DIR = join(parent, 'missing')
  try {
    await rejects(root, ['blocked.txt'], /忽略/)
    const result = await projectSnapshot(root, ['keep.txt'])
    assert.equal(result.files[0].data.toString(), 'yes')
  } finally {
    if (previous === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = previous
  }
})

test('项目快照：仓库损坏导致无法校验忽略规则时停止读取', async t => {
  const root = await fresh(t)
  await writeFile(join(root, '.git'), '')
  await writeFile(join(root, 'a.txt'), 'x')
  await rejects(root, ['a.txt'], /仓库|忽略/)
})
