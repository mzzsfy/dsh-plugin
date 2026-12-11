// POST /runs/file 端到端:真实 HTTP + 假 PTY 通道,验证代码详情页按钮背后的那条路由。
// 覆盖:四种语言的启动文档、java 类路径来源、被拒绝的输入、瞬时配置不落盘、
// 同一文件不叠加实例、以及 /runs/file 不会被当成 runId 为 file 的实例。
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

import { createRegistry } from '../src/lib/registry.mjs'
import { loadConfigs, saveConfigs } from '../src/lib/config.mjs'
import { createRouter, FILE_CONFIG_PREFIX, RUN_FILE_PATH } from '../src/routes.mjs'
import { withRouteGate } from '../src/route-gate.mjs'
import { FakeWebServer, makeCtx, json } from './support/fake-host.mjs'

const quiet = { warn() {}, info() {}, error() {} }
const API = '/api/run-dashboard'

// 假 PTY 通道:spawn 时把 argv 记下来,输出由测试注入
function fakeSubprocess() {
  const handles = []
  return {
    handles,
    async spawnTerminal(spec) {
      let resolveDone
      const done = new Promise((resolve) => { resolveDone = resolve })
      const handle = {
        pid: 0,
        done,
        argv: spec.argv,
        cwd: spec.cwd,
        env: spec.env,
        terminates: 0,
        output: { on: () => {} },
        async signalForeground() { return 0 },
        async inspectForeground() { return { processGroupId: 0, inputWaiting: false } },
        async terminate() { handle.terminates += 1 },
        settle: (outcome) => resolveDone(outcome ?? { exitCode: 0, signal: null }),
      }
      handles.push(handle)
      return handle
    },
  }
}

async function boot(t, { configs, registryOptions, platform = 'win32' } = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'rd-runfile-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  if (configs !== undefined) {
    const dir = join(workspace, '.dsh', 'run')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'configs.json'), configs, 'utf8')
  }
  const subprocess = fakeSubprocess()
  const webServer = new FakeWebServer()
  const ctx = makeCtx(webServer, { services: { subprocess } })
  // 平台必须由测试构造:shell 选择与 .bat 载体都由 runner → buildLaunch 按它决定,
  // 漏传会回落到宿主 process.platform,同一份用例在 Linux CI 上变成 /bin/bash -c
  const registry = createRegistry({ ctx, logger: quiet, graceMs: 20, terminateTimeoutMs: 20, platform, ...registryOptions })
  const router = createRouter({
    ctx,
    registry,
    runtimes: null,
    dataDir: join(workspace, 'data'),
    platform,
    // 工作区在请求期由解析器给出;这里固定成临时工作区(等价于当前会话就打开着它)
    environmentOf: async () => ({
      ok: true,
      cwd: workspace,
      workspaceSource: 'session',
      workspaceReason: '测试固定工作区',
      shell: platform === 'win32' ? 'cmd.exe' : '/bin/sh',
      sessionId: null,
      platform,
    }),
    configs: {
      load: () => loadConfigs(workspace, { platform }),
      save: (document) => saveConfigs(workspace, document, { platform }),
      capabilities: () => ({ subprocessService: true, spawnTerminal: true }),
      defaultShell: () => (platform === 'win32' ? 'cmd.exe' : '/bin/sh'),
    },
    logger: quiet,
  })
  webServer.register({ kind: 'prefix', path: API, handler: withRouteGate(ctx, (req, res) => router.handle(req, res)) })
  const port = await webServer.listen()
  t.after(async () => {
    await registry.dispose()
    await webServer.close()
  })
  // 在工作目录下造一个真实文件:路由要 stat 它(存在但不是普通文件才在入口拒绝)
  const write = async (relative, content = '') => {
    const target = join(workspace, ...relative.split('/'))
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
    return target
  }
  return { workspace, port, subprocess, registry, write }
}

const postJson = (port, path, body) => json(port, path, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})
const runFile = (port, absolutePath) => postJson(port, RUN_FILE_PATH, { absolutePath })
const argvText = (handle) => handle.argv.join(' ')

test('POST /runs/file:node 文件以 node + 工作目录投影启动,实例归属 file:<文件名>', async (t) => {
  const { port, subprocess, write } = await boot(t)
  const target = await write('demo/a.js', 'console.log(1)\n')
  const response = await runFile(port, target)
  assert.equal(response.status, 201)
  assert.equal(response.body.run.configId, `${FILE_CONFIG_PREFIX}:a.js`)
  assert.equal(response.body.run.name, 'a.js')
  assert.equal(response.body.run.state, 'running')
  assert.equal(subprocess.handles.length, 1)
  const text = argvText(subprocess.handles[0])
  assert.ok(text.includes('node'), text)
  assert.ok(text.includes(join('demo', 'a.js')) || text.includes('demo/a.js'), text)
})

test('POST /runs/file:python 走 python 命令,go 走 shellCommand(.bat 载体)', async (t) => {
  const { port, subprocess, write } = await boot(t)
  const py = await runFile(port, await write('tool.py', 'print(1)\n'))
  assert.equal(py.status, 201)
  assert.equal(py.body.run.configId, `${FILE_CONFIG_PREFIX}:tool.py`)
  assert.ok(argvText(subprocess.handles[0]).includes('python'), argvText(subprocess.handles[0]))

  const other = await boot(t)
  const go = await runFile(other.port, await other.write('main.go', 'package main\n'))
  assert.equal(go.status, 201)
  assert.equal(other.subprocess.handles.length, 1)
  // 整串命令落 .bat:argv 里只有脚本路径,命令文本不进任何 argv 元素
  assert.ok(other.subprocess.handles[0].argv.some((item) => String(item).toLowerCase().endsWith('.bat')), argvText(other.subprocess.handles[0]))
})

// 同一份用例在 posix 下必须得到确定结论:整串命令走 -c,不产生 .bat 载体。
// 平台由构造给出,因此这条在 Windows 与 Linux 上都跑,而不是靠宿主碰巧。
test('POST /runs/file:posix 下整串命令走 -c,不产生 .bat 载体', async (t) => {
  const { port, subprocess, write } = await boot(t, { platform: 'linux' })
  const go = await runFile(port, await write('main.go', 'package main\n'))
  assert.equal(go.status, 201)
  const argv = subprocess.handles[0].argv
  assert.ok(!argv.some((item) => String(item).toLowerCase().endsWith('.bat')), `posix 不该有 .bat 载体: ${argvText(subprocess.handles[0])}`)
  assert.ok(argv.includes('-c'), `posix 整串命令走 -c: ${argvText(subprocess.handles[0])}`)
  assert.ok(!argv.includes('/d') && !argv.includes('/s') && !argv.includes('/c'), `posix 不该出现 cmd 开关: ${argvText(subprocess.handles[0])}`)
})

test('POST /runs/file:java 用工程 build.outputs 作类路径,mainClass 推导进命令', async (t) => {
  const configs = JSON.stringify({
    version: '1',
    configurations: [{
      id: 'app',
      cwd: '${workspace}',
      build: { command: 'mvn', args: ['-q', 'compile'], outputs: ['target/custom-classes'] },
      run: { command: 'java', args: ['-cp', '${workspace}/target/custom-classes', '${mainClass}'] },
    }],
  })
  const { port, subprocess, write, workspace } = await boot(t, { configs })
  const target = await write('src/main/java/com/demo/App.java', 'class App {}\n')
  const response = await runFile(port, target)
  assert.equal(response.status, 201)
  assert.equal(response.body.run.configId, `${FILE_CONFIG_PREFIX}:App.java`)
  assert.equal(subprocess.handles.length, 1)
  const text = argvText(subprocess.handles[0])
  assert.ok(text.includes('com.demo.App'), text)
  assert.ok(text.includes('custom-classes'), text)
  // cwd 落在源文件所在目录(由 resolveCwd 归一):相对路径的程序数据跟着文件走
  assert.equal(resolve(subprocess.handles[0].cwd), resolve(workspace, 'src', 'main', 'java', 'com', 'demo'))
})

test('POST /runs/file:java 缺编译产物时报 file/classpath,不起进程', async (t) => {
  const { port, subprocess, write } = await boot(t)
  const response = await runFile(port, await write('src/main/java/com/demo/App.java', 'class App {}\n'))
  assert.equal(response.status, 400)
  assert.equal(response.body.error.code, 'file/classpath')
  assert.equal(subprocess.handles.length, 0)
})

test('POST /runs/file:同目录下探测到 target/classes 即用它;声明优先于探测', async (t) => {
  const { port, subprocess, write } = await boot(t)
  // 探测基准是文件所在目录(cwd):在它下面放编译产物
  await write('src/main/java/com/demo/target/classes/Marker.class', '')
  const target = await write('src/main/java/com/demo/App.java', 'class App {}\n')
  const response = await runFile(port, target)
  assert.equal(response.status, 201, JSON.stringify(response.body.error ?? ''))
  assert.ok(argvText(subprocess.handles[0]).includes('classes'))
  // 配置里声明了产物时以声明为准,即使目录里探测不到 target/classes
  const other = await boot(t, {
    configs: JSON.stringify({
      version: '1',
      configurations: [{
        id: 'app', cwd: '${workspace}',
        build: { command: 'mvn', args: ['compile'], outputs: ['out/declared'] },
        run: { command: 'java', args: ['-cp', '${workspace}/out/declared', '${mainClass}'] },
      }],
    }),
  })
  const declared = await other.write('src/main/java/com/demo/App.java', 'class App {}\n')
  assert.equal((await runFile(other.port, declared)).status, 201)
  const text = argvText(other.subprocess.handles[0])
  assert.ok(text.includes('declared'), text)
})

test('POST /runs/file:瞬时配置不落盘,工作区配置字节不变', async (t) => {
  const configs = JSON.stringify({ version: '1', configurations: [{ id: 'keep', run: { command: 'node', args: ['-v'] } }] })
  const { port, write, workspace } = await boot(t, { configs })
  const file = join(workspace, '.dsh', 'run', 'configs.json')
  const before = await readFile(file, 'utf8')
  assert.equal((await runFile(port, await write('x.mjs', '0\n'))).status, 201)
  assert.equal(await readFile(file, 'utf8'), before, '运行当前文件不得改写工作区配置')
  const listed = await json(port, `${API}/configs`)
  assert.deepEqual(listed.body.configurations.map((entry) => entry.id), ['keep'])
})

test('POST /runs/file:同一文件第二次点击不再起第二个常驻实例', async (t) => {
  const { port, subprocess, write } = await boot(t)
  const target = await write('y.js', '0\n')
  assert.equal((await runFile(port, target)).status, 201)
  const again = await runFile(port, target)
  assert.equal(again.status, 400)
  assert.equal(again.body.error.code, 'registry/limit')
  assert.equal(subprocess.handles.length, 1)
})

test('POST /runs/file:不支持的语言、目录、非法字段全部明确拒绝且不起进程', async (t) => {
  const { port, subprocess, write, workspace } = await boot(t)
  const unsupported = await runFile(port, await write('a.rs', 'fn main() {}\n'))
  assert.equal(unsupported.status, 400)
  assert.equal(unsupported.body.error.code, 'file/unsupported')
  assert.ok(unsupported.body.error.message.includes('.py'), '文案要列出可运行类型')

  // 目录必须先真的存在才能测到"存在但不是文件":探测不到的路径按"别处的文件"放行
  const folder = join(workspace, 'src')
  await mkdir(folder, { recursive: true })
  const directory = await runFile(port, folder)
  assert.equal(directory.status, 400)
  assert.equal(directory.body.error.code, 'file/not-file')

  for (const body of [{}, { absolutePath: '' }, { absolutePath: 42 }, { absolutePath: 'relative/a.js' }]) {
    const response = await postJson(port, RUN_FILE_PATH, body)
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.equal(response.body.error.code, 'file/path', JSON.stringify(body))
  }
  assert.equal(subprocess.handles.length, 0)
})

test('POST /runs/file:文件本机不可见时不拦,但 cwd 不存在仍拒绝', async (t) => {
  const { port, subprocess } = await boot(t)
  const response = await runFile(port, '/no/such/dir/a.js')
  assert.equal(response.body.error.code, 'config/cwd')
  assert.equal(subprocess.handles.length, 0)
})

test('/runs/file 不与 runId 撞:GET 是 405,不被当成 id 为 file 的实例', async (t) => {
  const { port } = await boot(t)
  const response = await json(port, RUN_FILE_PATH)
  assert.equal(response.status, 405)
  assert.equal(response.body.error.code, 'request/method')
})

test('POST /runs/file:空 body 按缺字段处理,非法 JSON 收敛成 request/json', async (t) => {
  const { port } = await boot(t)
  const empty = await json(port, RUN_FILE_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '' })
  assert.equal(empty.status, 400)
  assert.equal(empty.body.error.code, 'file/path')
  const broken = await json(port, RUN_FILE_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })
  assert.equal(broken.status, 400)
  assert.equal(broken.body.error.code, 'request/json')
})
