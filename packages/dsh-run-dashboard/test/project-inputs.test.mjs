import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { projectInputs } from '../src/lib/project-inputs.mjs'
import { ignoredProjectPaths, projectSnapshot } from '../src/lib/project-snapshot.mjs'
import { sdkProfileOf } from '../src/model/sdk-profile.js'

const plan = (folder, config, options) => projectInputs(folder, { config, strategy: 'direct', targetType: 'ssh', ...options })
const off = { policy: 'off', command: '', watch: [] }

async function fixture(t, files) {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'project-inputs-')))
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 5 }))
  for (const path of files) {
    await mkdir(dirname(join(folder, path)), { recursive: true })
    await writeFile(join(folder, path), '')
  }
  return folder
}

test('忽略查询：工作区是仓库子目录时保留例外，快照仍拒绝整批含忽略项的清单', async t => {
  const parent = await fixture(t, ['pkg/a.js', 'pkg/例 外.js', 'pkg/ignored/x.js'])
  const root = join(parent, 'pkg')
  const paths = ['a.js', '例 外.js', 'ignored/x.js']
  assert.deepEqual(await ignoredProjectPaths(root, paths), new Set())
  execFileSync('git', ['init', parent], { stdio: 'ignore' })
  await writeFile(join(parent, '.gitignore'), '/pkg/*.js\n!/pkg/a.js\n/pkg/ignored/\n')
  assert.deepEqual(await ignoredProjectPaths(root, paths), new Set(['例 外.js', 'ignored/x.js']))
  await assert.rejects(projectSnapshot(root, paths), /忽略/)
})

test('P2：入口最近的 Node 项目连同静态资源和外置文件，不含依赖、凭据、嵌套项目和排除项', async t => {
  const folder = await fixture(t, [
    'package.json', 'other.js', 'resource.txt', 'app/package.json', 'app/package-lock.json', 'app/lib/helper.mjs',
    'app/src/main.js', 'app/public/index.html', 'app/secret.key', 'app/credentials.json', 'app/.dsh/data.js',
    'app/.env', 'app/node_modules/mod/index.js', 'app/dist/demo.js', 'app/example/package.json', 'app/example/demo.js',
    'app/sample/pyproject.toml', 'app/sample/app.py', 'app/docs/readme.md', 'app/src/old.test.js', 'app/other.log',
  ])
  const config = { command: 'node', args: ['./app/src/main.js', 'ignore-me'] }
  const input = await plan(folder, config, { extras: ['resource.txt', 'app/src/main.js'], exclude: ['docs', '**/*.test.js', '*.log'] })
  assert.deepEqual(input, {
    kind: 'node', root: 'app', paths: ['app/lib/helper.mjs', 'app/package-lock.json', 'app/package.json', 'app/public/index.html', 'app/src/main.js', 'resource.txt'],
    init: { policy: 'auto', command: 'npm ci', watch: ['package.json', 'package-lock.json'] },
  })
})

test('包管理器 run 的脚本名不是文件；锁文件与工具决定安装方式', async t => {
  for (const [tool, lock, command] of [['npm', '', 'npm install'], ['pnpm', 'pnpm-lock.yaml', 'pnpm install --frozen-lockfile'], ['yarn', 'yarn.lock', 'yarn install --frozen-lockfile'], ['bun', 'bun.lock', null]]) {
    const folder = await fixture(t, ['pkg/package.json', 'pkg/app.js', ...(lock ? [`pkg/${lock}`] : [])])
    const config = { command: tool, args: ['run', 'dev'], options: { cwd: '${workspaceFolder}/pkg' } }
    const result = await plan(folder, config)
    assert.equal(result.root, 'pkg')
    assert.equal(result.kind, 'node')
    assert.deepEqual(result.init, command ? { policy: 'auto', command, watch: ['package.json', ...(lock ? [lock] : [])] } : off)
    const sdkValues = { projectTool: tool, projectArgs: config.args }
    assert.deepEqual(await plan(folder, { ...config, sdkProfileId: 'node', sdkValues }, { profile: sdkProfileOf({}, 'node', sdkValues) }), result)
    const edited = { ...config, args: ['start'], sdkProfileId: 'node', sdkValues: { projectTool: tool, projectArgs: ['start'] } }
    const profile = sdkProfileOf({}, 'node', edited.sdkValues)
    assert.deepEqual(await plan(folder, edited, { profile }), result)
    assert.deepEqual((await plan(folder, edited, { profile, strategy: 'shared' })).init, result.init)
  }
})

test('与工程发现一致：其他语言的嵌套项目不随当前项目交付，Windows 折叠标记大小写', async t => {
  const markers = ['deno.json', 'deno.jsonc', 'manage.py', 'mix.exs', 'build.sbt', 'pubspec.yaml', 'Package.swift',
    'App.csproj', 'App.fsproj', 'App.vbproj', 'go.mod', 'Cargo.toml', 'pom.xml', 'build.gradle.kts', 'Gemfile', 'composer.json']
  const folder = await fixture(t, ['package.json', 'main.js', 'src/local.js', 'case/PACKAGE.JSON', 'dotnet/Test.CSPROJ',
    ...markers.flatMap((name, index) => [`nested/${index}/data.txt`, `nested/${index}/${name}`])])
  const result = await plan(folder, { command: 'node', args: ['main.js'] })
  const regular = process.platform === 'win32' ? [] : ['case/PACKAGE.JSON', 'dotnet/Test.CSPROJ']
  assert.deepEqual(result.paths, [...regular, 'main.js', 'package.json', 'src/local.js'])
})

test('P3：Python 从工作目录的上级识别项目，监听依赖清单，忽略虚拟环境和字节码', async t => {
  const folder = await fixture(t, ['pkg/requirements.txt', 'pkg/src/app.py', 'pkg/src/x.pyc', 'pkg/src/__pycache__/data', 'pkg/.venv/bin/python', 'pkg/venv/foo'])
  const config = { command: 'python3', args: ['app.py'], options: { cwd: 'pkg/src' } }
  const result = await plan(folder, config)
  assert.deepEqual(result, {
    root: 'pkg', kind: 'python', paths: ['pkg/requirements.txt', 'pkg/src/app.py'],
    init: { policy: 'auto', command: 'python3 -m venv .venv && .venv/bin/python -m pip install -r requirements.txt', watch: ['requirements.txt'] },
  })
  const local = await plan(folder, config, { strategy: 'shared', targetType: 'local' })
  assert.equal(local.init.command, process.platform === 'win32' ? 'python -m venv .venv && .venv\\Scripts\\python.exe -m pip install -r requirements.txt' : result.init.command)
})

test('Python 模块方式不把模块名当路径，pyproject.toml 使用项目安装', async t => {
  const folder = await fixture(t, ['pyproject.toml', 'pkg/__main__.py'])
  const result = await plan(folder, { command: 'python', args: ['-m', 'pkg'] })
  assert.deepEqual(result.paths, ['pkg/__main__.py', 'pyproject.toml'])
  assert.deepEqual(result.init, { policy: 'auto', command: 'python3 -m venv .venv && .venv/bin/python -m pip install .', watch: ['pyproject.toml'] })
})

test('P1：本机 Go 模板和裸 go run 不读取尚未构建的输出，不自动传源码', async t => {
  const folder = await fixture(t, ['svc/go.mod', 'svc/cmd/main.go', 'data.txt'])
  const config = { sdkProfileId: 'go', sdkValues: { source: './cmd', output: './bin/service' }, options: { cwd: 'svc' } }
  const result = await plan(folder, config, { profile: sdkProfileOf({}, 'go'), strategy: 'local', extras: ['data.txt'] })
  assert.deepEqual(result, { kind: 'go', root: 'svc', paths: ['data.txt'], init: off })
  const raw = { command: 'go', args: ['run', '.'], options: { cwd: 'svc/cmd' } }
  assert.deepEqual(await plan(folder, raw), { kind: 'go', root: 'svc', paths: [], init: off })
})

test('P5：共享模式仅检查标记和监听文件，不遍历超限项目，不改变容器运行目录', async t => {
  const folder = await fixture(t, ['package.json', 'pnpm-lock.yaml', 'main.js', ...Array.from({ length: 130 }, (_, i) => `mod/x${i}.js`)])
  const config = { sdkProfileId: 'node', sdkValues: { entry: 'main.js' }, options: { cwd: '/container/app' } }
  const shared = await plan(folder, config, { profile: sdkProfileOf({}, 'node'), targetType: 'docker-wsl', strategy: 'shared' })
  assert.deepEqual(shared, { root: '.', kind: 'node', paths: [], init: { policy: 'auto', command: 'pnpm install --frozen-lockfile', watch: ['package.json', 'pnpm-lock.yaml'] } })
  assert.equal(config.options.cwd, '/container/app')
  await assert.rejects(plan(folder, config, { profile: sdkProfileOf({}, 'node'), targetType: 'docker-remote' }), /上限|清单/)
})

test('无标记脚本不扩展到整个工作区；未知命令只能手选额外文件或明确项目根', async t => {
  const folder = await fixture(t, ['app.js', 'other.js', 'demo/a', 'demo/b'])
  const input = await plan(folder, { command: 'node', args: ['app.js'] })
  assert.deepEqual(input, { root: '.', kind: 'node', paths: ['app.js'], init: off })
  const config = { command: 'tool', args: ['run'] }
  await assert.rejects(plan(folder, config), /项目根/)
  assert.deepEqual((await plan(folder, config, { extras: ['demo/a'] })).paths, ['demo/a'])
  assert.deepEqual((await plan(folder, config, { root: 'demo' })).paths, ['demo/a', 'demo/b'])
})

test('自定义模板的匹配范围、排除项和初始化建议共同生效，未匹配标记不初始化', async t => {
  const folder = await fixture(t, ['demo/demo.lock', 'demo/src/main.x', 'demo/src/demo.tmp', 'demo/tmp/skip.x', 'demo/readme', 'single.x'])
  const config = { command: 'tool', options: { cwd: 'demo' } }
  const init = { command: 'demo prepare', watch: ['demo.lock'] }
  const profile = { id: 'demo', project: { markers: ['demo.lock'], include: ['demo.lock', '**/*.x'], exclude: ['tmp/**'], init } }
  assert.deepEqual(await plan(folder, config, { profile }), {
    kind: 'custom', root: 'demo', paths: ['demo/demo.lock', 'demo/src/main.x'], init: { policy: 'auto', ...init },
  })
  assert.deepEqual((await plan(folder, { command: 'tool' }, { profile, root: '.' })).init, off)
})

test('自定义产物按字段取运行目录下的文件，忽略项不能通过指定产物绕过', async t => {
  const folder = await fixture(t, ['demo/build/app.jar', 'demo/main.java', 'config.txt'])
  const config = { sdkValues: { output: './build/app.jar' }, options: { cwd: 'demo' } }
  const profile = { id: 'tool', project: { markers: [], exclude: [], artifact: 'output' } }
  const options = { profile, extras: ['config.txt'] }
  assert.deepEqual((await plan(folder, config, options)).paths, ['config.txt', 'demo/build/app.jar'])
  execFileSync('git', ['init', folder], { stdio: 'ignore' })
  await writeFile(join(folder, '.gitignore'), '*.jar\n')
  await assert.rejects(plan(folder, config, options), /忽略/)
})

test('缓存与本机依赖不论自动扫描、显式项目根、工作目录、入口、资源、产物或直接快照均不可带出', async t => {
  const dirs = ['virtualenv', 'site-packages', 'dist-packages', 'Cache', 'bower_components', 'vendor', 'node_modules', '__pycache__', 'venv']
  const folder = await fixture(t, ['pkg/main.js', 'pkg/package.json', ...dirs.map(dir => `pkg/${dir}/nested/x.js`)])
  const profile = { id: 'tool', project: { markers: [], exclude: [], artifact: 'output' } }
  const config = { command: 'node', args: ['pkg/main.js'] }
  for (const dir of dirs) {
    const root = `pkg/${dir}/nested`
    const path = `${root}/x.js`
    await assert.rejects(plan(folder, { command: 'tool' }, { root }), /缓存/)
    await assert.rejects(plan(folder, { command: 'tool', options: { cwd: root } }, { strategy: 'shared' }), /缓存/)
    await assert.rejects(plan(folder, { command: 'node', args: [path] }), /缓存/)
    await assert.rejects(plan(folder, config, { extras: [path] }), /缓存/)
    await assert.rejects(plan(folder, { sdkValues: { output: path } }, { profile }), /缓存/)
    await assert.rejects(projectSnapshot(folder, [path]), /缓存/)
  }
  assert.deepEqual((await plan(folder, config)).paths, ['pkg/main.js', 'pkg/package.json'])
})

test('可显式选择 dist、build、bin 下的产物，但中间目录链接仍须拒绝', async t => {
  const paths = ['bin/tool', 'build/app.jar', 'dist/app.js']
  const folder = await fixture(t, paths)
  const config = { command: 'tool' }
  assert.deepEqual((await plan(folder, config, { extras: paths })).paths, paths)
  assert.deepEqual((await projectSnapshot(folder, paths)).files.map(file => file.path), paths)
  await symlink(join(folder, 'dist'), join(folder, 'build', 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  const path = 'build/linked/app.js'
  const profile = { id: 'tool', project: { markers: [], exclude: [], artifact: 'output' } }
  await assert.rejects(plan(folder, { sdkValues: { output: path } }, { profile }), /链接/)
  await assert.rejects(projectSnapshot(folder, [path]), /链接/)
})

test('Git 忽略项先于计数剔除，忽略的入口或显式额外文件必须拒绝', async t => {
  const folder = await fixture(t, ['package.json', 'app.js', 'hidden.js', ...Array.from({ length: 129 }, (_, i) => `cacheDir/${i}.js`)])
  execFileSync('git', ['init', folder], { stdio: 'ignore' })
  await writeFile(join(folder, '.gitignore'), '/cacheDir/\n/hidden.js\n')
  const config = { command: 'node', args: ['app.js'] }
  assert.deepEqual((await plan(folder, config)).paths, ['app.js', 'package.json'])
  await assert.rejects(plan(folder, config, { extras: ['hidden.js'] }), /忽略/)
  await assert.rejects(plan(folder, { ...config, args: ['hidden.js'] }), /忽略/)
})

test('Git 忽略的项目标记不得触发自动全仓收集', async t => {
  const folder = await fixture(t, ['package.json', 'app.js', 'other.txt'])
  execFileSync('git', ['init', folder], { stdio: 'ignore' })
  await writeFile(join(folder, '.gitignore'), 'package.json\n')
  await assert.rejects(plan(folder, { command: 'node', args: ['app.js'] }), /忽略/)
})

test('工作区下的独立子仓库同样遵守忽略规则，自动建议和手选快照不能绕过', async t => {
  const folder = await fixture(t, ['pkg/package.json', 'pkg/main.js', 'pkg/lib/internal.js', 'other/a.txt'])
  execFileSync('git', ['init', join(folder, 'pkg')], { stdio: 'ignore' })
  await writeFile(join(folder, 'pkg', '.gitignore'), '/lib/internal.js\n')
  const config = { command: 'node', args: ['pkg/main.js'] }
  const selected = ['other/a.txt', 'pkg/lib/internal.js']
  assert.deepEqual((await plan(folder, config)).paths, ['pkg/main.js', 'pkg/package.json'])
  await assert.rejects(projectSnapshot(folder, selected), /忽略/)
  await assert.rejects(plan(folder, config, { extras: selected }), /忽略/)
})

test('配置明确排除的文件不能被额外资源清单重新纳入', async t => {
  const folder = await fixture(t, ['pkg/package.json', 'pkg/main.js', 'pkg/do-not-send/file'])
  const config = { command: 'node', args: ['pkg/main.js'] }
  await assert.rejects(plan(folder, config, { extras: ['pkg/do-not-send/file'], exclude: ['do-not-send'] }), /排除/)
})

test('通配符按路径段匹配，双星号也覆盖根级文件，普通括号按文件名原样匹配', async t => {
  const folder = await fixture(t, ['package.json', 'main.js', 'root.test.js', 'src/a/b/demo.test.js', 'src/a/b/n.js',
    'src/a/1.js', 'src/a/12.js', 'src/(old)/backup.js', 'src/readme.txt'])
  const exclude = ['**/*.test.js', 'src/*/?.js', 'src/(old)/**']
  const result = await plan(folder, { command: 'node', args: ['main.js'] }, { exclude })
  assert.deepEqual(result.paths, ['main.js', 'package.json', 'src/a/12.js', 'src/a/b/n.js', 'src/readme.txt'])
})

test('不默认附带其他平台编译产物、日志和常见凭据文件', async t => {
  const folder = await fixture(t, ['package.json', 'main.js', 'cli.exe', 'old.jar', 'server.log', 'client_secret.json', 'access-token.json'])
  const result = await plan(folder, { command: 'node', args: ['main.js'] })
  assert.deepEqual(result.paths, ['main.js', 'package.json'])
})

test('P6：候选扫描不跟随链接；入口、项目根、工作目录与手选文件无法绕过边界', async t => {
  const folder = await fixture(t, ['app/package.json', 'app/main.js', 'outside/borrowed.js'])
  await symlink(join(folder, 'outside'), join(folder, 'app', 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  await link(join(folder, 'outside', 'borrowed.js'), join(folder, 'app', 'hard.js'))
  const config = { command: 'node', args: ['app/main.js'] }
  assert.deepEqual((await plan(folder, config)).paths, ['app/main.js', 'app/package.json'])
  for (const [params, options] of [
    [{ args: ['app/linked/borrowed.js'] }], [{ args: ['app/hard.js'] }], [{ args: ['app/missing.js'] }],
    [{ args: ['../escape.js'] }], [{ args: ['/etc/passwd'] }], [{ args: ['C:/outside.js'] }],
    [{ options: { cwd: 'app/linked' } }], [{ options: { cwd: '/host/dir' } }], [{}, { root: '../' }],
    [{}, { root: 'app/linked' }], [{}, { extras: ['app/linked/borrowed.js'] }], [{}, { extras: ['app/.env'] }],
    [{}, { exclude: ['../*'] }], [{}, { exclude: ['main.js'] }],
  ]) {
    await assert.rejects(plan(folder, { ...config, ...params }, options), error => {
      assert.match(error.message, /[\u4e00-\u9fff]/)
      assert.equal(error.message.includes(folder), false)
      return true
    })
  }
})

test('扫描超过深度、容量时整单拒绝，不返回部分候选', async t => {
  const folder = await fixture(t, ['package.json', 'main.js', `${'a/'.repeat(40)}too-deep.js`])
  const config = { command: 'node', args: ['main.js'] }
  await assert.rejects(plan(folder, config), /深度|上限/)
  await writeFile(join(folder, 'main.js'), Buffer.alloc(8 * 1024 * 1024 + 1))
  await assert.rejects(plan(folder, config, { exclude: ['a'] }), /上限/)
})
