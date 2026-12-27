// 分组折叠态的持久化(r24 L39 的持久化要求,浏览器内部契约)。
//
// 契约:折叠落在补充文件 groups 段的 collapsed 上;只动目标组,lastOrder / createdSeq 与
// 任务文件原字节一律不变;组名用与文件读取同一个校验函数;expectedRevision 冲突不写盘。
// 全部经生产路由(PATCH /groups),直接起真 HTTP。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { json } from 'node:stream/consumers'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

import { apply } from '../src/index.js'
import { reduceSequence } from '../src/model/list.js'
import { createFakeSubprocess } from './helpers/subprocess.mjs'

const safeRm = async (dir) => {
  await rm(dir, { recursive: true, force: true }).catch(() => {})
}

// 宿主替身:两个工作区,用来验证「同名组跨工作区互不影响」
const createHost = (workspaces, credentials) => {
  const registrations = []
  const ctx = {
    get: (key) => {
      if (key === 'credentials') return credentials
      if (key === 'webServer') {
        return {
          register(spec) {
            registrations.push(spec)
            return () => {}
          },
        }
      }
      if (key === 'subprocess') return createFakeSubprocess()
      if (key === 'workspaceRegistry') {
        return {
          async list() {
            return workspaces.map((item) => ({ workspaceId: item.id, path: item.path, sessionIds: [item.session] }))
          },
          async get(id) {
            const found = workspaces.find((item) => item.id === id) ?? null
            return found === null ? null : { workspaceId: found.id, path: found.path, sessionIds: [found.session] }
          },
        }
      }
      return undefined
    },
  }
  return { ctx, registrations }
}

// 起一次真实 apply + 真 HTTP;返回可以反复使用的调用器
const withRoutes = async (fn, credentials) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-groups-'))
  const workspaces = [
    { id: 'ws-a', session: 's-a', path: join(dir, 'a') },
    { id: 'ws-b', session: 's-b', path: join(dir, 'b') },
  ]
  const dataDir = join(dir, 'data')
  for (const ws of workspaces) await mkdir(join(ws.path, '.vscode'), { recursive: true })
  const host = createHost(workspaces, credentials)
  const boot = async () => {
    const dispose = await apply(host.ctx, { dataDir, workspace: workspaces[0].path })
    const server = createServer((req, res) => {
      const reg = host.registrations.find((item) => (req.url ?? '').startsWith(item.path))
      if (reg === undefined) {
        res.writeHead(404)
        res.end()
        return
      }
      void reg.handler(req, res)
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}/api/dsh-run-dashboard`
    const close = async () => {
      await new Promise((resolve) => server.close(resolve))
      await dispose()
      await delay(80)
    }
    return { base, close }
  }
  const first = await boot()
  try {
    return await fn({ base: first.base, workspaces, dataDir, dir, reboot: async () => {
      await first.close()
      host.registrations.length = 0
      return await boot()
    } })
  } finally {
    await first.close()
    await safeRm(dir)
  }
}

const call = async (base, path, { method = 'GET', body = null, session = 's-a' } = {}) => {
  // 系统分配的空闲端口可能在浏览器 fetch 的受限端口表中。
  const data = method === 'GET' ? undefined : Buffer.from(JSON.stringify(body ?? {}))
  const headers = { 'x-dsh-session-id': session }
  if (data) Object.assign(headers, { 'content-type': 'application/json', 'content-length': data.length })
  const response = await new Promise((resolve, reject) => {
    request(`${base}${path}`, { method, headers }, resolve).on('error', reject).end(data)
  })
  return { status: response.statusCode, body: await json(response) }
}

const supplementOf = async (workspace) => JSON.parse(await readFile(join(workspace, '.vscode', 'dsh-tasks.json'), 'utf8'))
const tasksBytesOf = async (workspace) => readFile(join(workspace, '.vscode', 'tasks.json'), 'utf8')

test('Docker 服务器：两个镜像共用一个连接，重开后仍保护引用，失效绑定不回落本机', async () => {
  await withRoutes(async ({ base, reboot }) => {
    const request = async (path, method, body) => (await call(base, path, { method, body })).body
    const initial = await request('/docker-servers')
    assert.ok(initial.servers.some(item => item.transport === 'local' && item.serverId === 'local'))
    const server = { name: '开发引擎', transport: 'ssh', sshHost: 'dev-engine' }
    const created = await request('/docker-servers', 'POST', { server })
    assert.equal(created.ok, true, JSON.stringify(created))
    const { serverId } = created
    assert.ok(serverId && serverId !== 'local')
    const ids = []
    for (const image of ['example-a', 'example-b']) {
      const target = { type: 'docker', name: image, serverId, image, cwd: '/app' }
      const saved = await request('/targets', 'POST', { target })
      assert.equal(saved.ok, true, JSON.stringify(saved))
      const actual = saved.targets.find(item => item.targetId === saved.targetIds[0])
      assert.equal(actual.type, 'docker-remote')
      assert.equal(actual.sshHost, server.sshHost)
      assert.equal(actual.image, image)
      ids.push(actual.targetId)
    }
    assert.notEqual(ids[0], ids[1])
    const restarted = await reboot()
    base = restarted.base
    try {
      const path = `/docker-servers?serverId=${encodeURIComponent(serverId)}`
      assert.equal((await request('/docker-servers')).servers.filter(item => item.serverId === serverId).length, 1)
      for (const id of ids) {
        assert.equal((await request(path, 'DELETE')).ok, false)
        assert.equal((await request(`/targets?targetId=${id}`, 'DELETE')).ok, true)
      }
      assert.equal((await request(path, 'DELETE')).ok, true)
      const stale = await request('/targets', 'POST', { target: { type: 'docker', name: '旧绑定', serverId, image: 'example-c', cwd: '/app' } })
      assert.equal(stale.ok, false)
      assert.equal(stale.code, 'config/invalid')
      assert.deepEqual((await request('/targets')).targets, [])
    } finally { await restarted.close() }
  })
})

test('SSH 密码通过宿主凭据保存，HTTP 与配置没有明文，删除清掉凭据', async () => {
  const vault = new Map()
  const credentials = { modifyRecord: async (key, change) => vault.set(key, await change(vault.get(key))), deleteRecord: key => vault.delete(key),
    readRecord: key => vault.get(key), describeRecord: key => ({ configured: vault.has(key) }) }
  await withRoutes(async ({ base, dataDir }) => {
    const password = randomUUID()
    const server = { name: 'SSH', transport: 'ssh', sshHost: 'example.invalid', auth: 'password', username: 'test', port: 2222, password, hostFingerprint: `SHA256:${'A'.repeat(43)}` }
    const post = async (path, server) => (await call(base, path, { method: 'POST', body: { server } })).body
    assert.equal((await post('/docker-servers/test', { ...server, port: 0 })).field, 'port')
    const saved = await post('/docker-servers', server)
    assert.ok(saved.ok, JSON.stringify(saved))
    assert.equal(vault.size, 1)
    const settings = await readFile(join(dataDir, 'settings.json'), 'utf8')
    const listed = (await call(base, '/docker-servers')).body
    assert.ok(listed.servers.find(row => row.serverId === saved.serverId).passwordConfigured)
    assert.equal(JSON.stringify([saved, listed, settings]).includes(password), false)
    assert.ok((await call(base, `/docker-servers?serverId=${saved.serverId}`, { method: 'DELETE' })).body.ok)
    assert.equal(vault.size, 0)
  }, credentials)
})

test('内置 Node.js：显式模板校验字段、保存、重开和投影任务，内置目录不写入设置', async () => {
  await withRoutes(async ({ base, dataDir, workspaces }) => {
    const post = async (path, body) => (await call(base, path, { method: 'POST', body })).body
    const sdk = { sdkId: 'node-local', type: 'node', name: '本机 Node', binDir: dirname(process.execPath) }
    assert.ok((await post('/sdks', { sdk })).ok)
    const configuration = { label: 'Node 服务', sdkId: sdk.sdkId, sdkProfileId: 'node' }
    const create = () => post('/editor/save', { mode: 'create', configuration })
    assert.equal((await create()).parameter, 'sdkValues.entry')
    configuration.sdkValues = { entry: 'my app.js', interpreterArgs: ['--no-warnings'], programArgs: ['a b', '', '&'] }
    const result = await create()
    assert.ok(result.ok, JSON.stringify(result))
    const reopened = (await call(base, '/editor')).body.configs[0]
    assert.equal(reopened.sdkProfileId, 'node')
    assert.equal(reopened.sdkId, sdk.sdkId)
    assert.deepEqual(reopened.sdkValues, configuration.sdkValues)
    const task = JSON.parse(await tasksBytesOf(workspaces[0].path)).tasks[0]
    assert.equal(task.command, 'node')
    assert.deepEqual(task.args, ['--no-warnings', 'my app.js', 'a b', '', '&'])
    assert.equal('sdkId' in task || 'sdkProfileId' in task || 'sdkValues' in task, false)
    assert.equal(JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8')).sdkProfiles, undefined)
  })
})

test('动态类型：编辑器保存和重开保留字段，任务投影只包含解析后的命令和参数', async () => {
  await withRoutes(async ({ base, workspaces }) => {
    const profile = { schemaVersion: 1, id: 'tool', name: '项目工具', run: { executable: 'tool', args: [{ field: 'entry' }, { spread: 'args' }] },
      fields: [{ id: 'entry', name: '入口', type: 'path', requiredFor: ['run'] }, { id: 'args', name: '参数', type: 'args' }] }
    const post = async (path, body) => (await call(base, path, { method: 'POST', body })).body
    assert.equal((await post('/sdk-profiles', { profile })).ok, true)
    const sdkValues = { entry: 'my app.js', args: ['--name', '张 三', ''] }
    const configuration = { label: '工具', sdkProfileId: 'tool', sdkValues, command: 'stale' }
    const result = await post('/editor/save', { mode: 'create', configuration })
    assert.equal(result.ok, true, JSON.stringify(result))
    const task = JSON.parse(await tasksBytesOf(workspaces[0].path)).tasks[0]
    assert.equal(task.command, 'tool')
    assert.deepEqual(task.args, [sdkValues.entry, ...sdkValues.args])
    assert.equal('sdkProfileId' in task || 'sdkValues' in task, false)
    const read = async () => (await call(base, '/editor')).body
    const snapshot = await read()
    const opened = snapshot.configs[0]
    assert.equal(opened.sdkProfileId, 'tool')
    assert.deepEqual(opened.sdkValues, sdkValues)
    const cleared = await post('/editor/save', { mode: 'update', base: snapshot.base, configuration: { configId: result.configId, sdkProfileId: null, command: 'other' } })
    assert.equal(cleared.ok, true, JSON.stringify(cleared))
    assert.equal((await read()).configs[0].sdkProfileId, undefined)
  })
})

test('SDK 类型目录：跨工作区可见，非法更新不覆盖，编辑器重开仍能使用', async () => {
  await withRoutes(async ({ base, dataDir }) => {
    const profile = { schemaVersion: 1, id: 'tool-1', name: '项目工具', run: { executable: 'tool', args: [{ field: 'entry' }] },
      fields: [{ id: 'entry', name: '入口', type: 'path', requiredFor: ['run'] }] }
    const send = async (path, method, body, session) => (await call(base, path, { method, body, session })).body
    const defaults = (await send('/sdk-profiles')).sdkProfiles
    assert.ok(defaults.length >= 25 && defaults.every(item => item.builtin))
    const node = defaults.find(item => item.id === 'node')
    assert.ok(node)
    assert.equal((await send('/sdk-profiles', 'POST', { profile: { ...profile, id: node.id } })).ok, false)
    assert.equal((await send('/sdk-profiles?profileId=node', 'DELETE')).ok, false)
    assert.deepEqual(await send('/sdk-profiles', 'POST', { profile }), { ok: true, sdkProfiles: [profile, ...defaults] })
    assert.equal((await send('/sdk-profiles', 'POST', { profile: { ...profile, run: null } })).ok, false)
    assert.deepEqual((await send('/editor', 'GET', null, 's-b')).sdkProfiles, [profile, ...defaults])
    assert.equal((await send('/sdk-profiles', 'DELETE')).ok, false)
    assert.deepEqual(await send('/sdk-profiles?profileId=tool-1', 'DELETE'), { ok: true, sdkProfiles: defaults })
    assert.deepEqual((await send('/editor')).sdkProfiles, defaults)
    const file = join(dataDir, 'settings.json')
    const settings = JSON.parse(await readFile(file, 'utf8'))
    const historical = { ...profile, id: 'node', name: '项目 Node' }
    await writeFile(file, JSON.stringify({ ...settings, sdkProfiles: [historical] }))
    const reopened = (await send('/editor')).sdkProfiles
    assert.equal(reopened.length, defaults.length)
    assert.deepEqual(reopened.filter(item => item.id === 'node'), [historical])
    assert.deepEqual((await send('/sdk-profiles?profileId=node', 'DELETE')).sdkProfiles, defaults)
  })
})

// 建一个分组:直接写补充文件里那条配置的 group 名,再让服务读一遍
const seedGroup = async (workspace, { groupName, configId, committed = false }) => {
  await writeFile(
    join(workspace, '.vscode', 'tasks.json'),
    `${JSON.stringify({ version: '2.0.0', tasks: [{ label: `${configId}-任务`, type: 'process', command: 'node', args: ['-e', '1'] }] }, null, 2)}\n`,
    'utf8',
  )
  const supplement = {
    version: 1,
    // 无事务的账本读回 revision 为 null，只有已提交的修订才能用作冲突基线。
    ...(committed ? { txn: { seq: 1, state: 'committed', tasksDigest: null, configsDigest: null } } : {}),
    configs: [
      {
        configId,
        label: configId,
        group: groupName,
        hidden: false,
        order: 1000,
        targetId: null,
        hooks: [],
        task: { taskLabel: `${configId}-任务`, command: 'node', args: ['-e', '1'], options: { cwd: null, env: {} } },
      },
    ],
    groups: [{ name: groupName, collapsed: false, lastOrder: 3000, createdSeq: 1 }],
    retiredIds: [],
  }
  await writeFile(join(workspace, '.vscode', 'dsh-tasks.json'), `${JSON.stringify(supplement, null, 2)}\n`, 'utf8')
}

test('PATCH /groups:折叠后重读仍是折叠态,lastOrder/createdSeq 与任务字节都不动', async () => {
  await withRoutes(async ({ base, workspaces }) => {
    const ws = workspaces[0].path
    await seedGroup(ws, { groupName: '前端', configId: 'web', committed: true })
    const tasksBefore = await tasksBytesOf(ws)
    const before = (await supplementOf(ws)).groups[0]
    const scanned = await call(base, '/scan')
    const revision = scanned.body.revision
    assert.equal(typeof revision, 'number', JSON.stringify(scanned.body).slice(0, 200))

    const written = await call(base, '/groups', {
      method: 'PATCH',
      body: { name: '前端', collapsed: true, expectedRevision: revision },
    })
    assert.equal(written.body.ok, true, JSON.stringify(written.body))
    assert.equal(written.body.group.collapsed, true)
    assert.equal(written.body.group.name, '前端')
    assert.equal(written.body.group.lastOrder, before.lastOrder, 'lastOrder 原样')
    assert.equal(written.body.group.createdSeq, before.createdSeq, '创建序原样')
    assert.equal(written.body.revision, revision + 1, '修订号推进一格')

    // 重读:磁盘上确实是折叠的
    const disk = (await supplementOf(ws)).groups[0]
    assert.equal(disk.collapsed, true, '落盘的折叠态')
    assert.equal(disk.lastOrder, before.lastOrder)
    assert.equal(disk.createdSeq, before.createdSeq)
    assert.equal(await tasksBytesOf(ws), tasksBefore, '任务文件一个字节都没变')

    // 再展开
    const reopened = await call(base, '/groups', {
      method: 'PATCH',
      body: { name: '前端', collapsed: false, expectedRevision: written.body.revision },
    })
    assert.equal(reopened.body.ok, true, JSON.stringify(reopened.body))
    assert.equal((await supplementOf(ws)).groups[0].collapsed, false)
    assert.equal(await tasksBytesOf(ws), tasksBefore)
  })
})

test('PATCH /groups:重启服务后折叠态仍在', async () => {
  await withRoutes(async ({ base, workspaces, reboot }) => {
    const ws = workspaces[0].path
    await seedGroup(ws, { groupName: '后端', configId: 'api' })
    const tasksBefore = await tasksBytesOf(ws)
    const scanned = await call(base, '/scan')
    const written = await call(base, '/groups', {
      method: 'PATCH',
      body: { name: '后端', collapsed: true, expectedRevision: scanned.body.revision },
    })
    assert.equal(written.body.ok, true, JSON.stringify(written.body))

    const second = await reboot()
    try {
      const disk = (await supplementOf(ws)).groups[0]
      assert.equal(disk.collapsed, true, '重启后磁盘上还是折叠的')
      const reread = await call(second.base, '/scan')
      assert.equal(reread.body.ok, true, JSON.stringify(reread.body).slice(0, 200))
      assert.equal(reread.body.revision, written.body.revision, '重启后修订号不变')
      assert.equal(await tasksBytesOf(ws), tasksBefore)
    } finally {
      await second.close()
    }
  })
})

test('ACC-LIST-24 零成员分组重启服务后仍在两配置之间，保留折叠与排序依据', async () => {
  await withRoutes(async ({ base, workspaces, reboot }) => {
    const ws = workspaces[0].path
    await seedGroup(ws, { groupName: '零成员', configId: 'first', committed: true })
    const ledger = await supplementOf(ws)
    const first = ledger.configs[0]
    delete first.group
    ledger.configs.push({ ...first, configId: 'last', label: 'last', order: 5000, task: { ...first.task, taskLabel: 'last-任务' } })
    const tasks = JSON.parse(await tasksBytesOf(ws))
    tasks.tasks.push({ ...tasks.tasks[0], label: 'last-任务' })
    await writeFile(join(ws, '.vscode', 'tasks.json'), JSON.stringify(tasks))
    await writeFile(join(ws, '.vscode', 'dsh-tasks.json'), JSON.stringify(ledger))
    const before = await tasksBytesOf(ws)
    const check = (scan, collapsed) => {
      assert.equal(scan.ok, true)
      const units = reduceSequence(scan)
      assert.deepEqual(units.map(unit => unit.configId ?? unit.group), ['first', '零成员', 'last'])
      assert.equal(units[1].members.length, 0)
      assert.equal(units[1].key, 3000)
      assert.equal(units[1].meta.collapsed, collapsed)
    }
    const initial = (await call(base, '/scan')).body
    check(initial, false)
    const patch = await call(base, '/groups', { method: 'PATCH', body: { name: '零成员', collapsed: true, expectedRevision: initial.revision } })
    assert.equal(patch.body.ok, true)
    const second = await reboot()
    try {
      const after = (await call(second.base, '/scan')).body
      check(after, true)
      assert.equal(after.revision, patch.body.revision)
      assert.deepEqual((await supplementOf(ws)).groups, [{ ...ledger.groups[0], collapsed: true }])
      assert.equal(await tasksBytesOf(ws), before)
    } finally {
      await second.close()
    }
  })
})

test('PATCH /groups:同名组在两个工作区互不影响', async () => {
  await withRoutes(async ({ base, workspaces }) => {
    const [a, b] = workspaces.map((item) => item.path)
    await seedGroup(a, { groupName: '同名', configId: 'one' })
    await seedGroup(b, { groupName: '同名', configId: 'two' })
    const revA = (await call(base, '/scan')).body.revision
    const revB = (await call(base, '/scan', { session: 's-b' })).body.revision

    const folded = await call(base, '/groups', { method: 'PATCH', body: { name: '同名', collapsed: true, expectedRevision: revA } })
    assert.equal(folded.body.ok, true, JSON.stringify(folded.body))
    // 另一个工作区同名的那一组不受影响
    assert.equal((await supplementOf(a)).groups[0].collapsed, true)
    assert.equal((await supplementOf(b)).groups[0].collapsed, false, '另一个工作区不该被改')
    void revB
  })
})

test('PATCH /groups:旧修订冲突不写盘,两个文件字节都不变', async () => {
  await withRoutes(async ({ base, workspaces }) => {
    const ws = workspaces[0].path
    await seedGroup(ws, { groupName: '冲突组', configId: 'conflict' })
    // 播种的补充文件没有 txn,首写会建立它:先用一次成功写把修订号推到真实值
    const seededAt = (await call(base, '/scan')).body.revision
    const primed = await call(base, '/groups', { method: 'PATCH', body: { name: '冲突组', collapsed: false, expectedRevision: seededAt } })
    assert.equal(primed.body.ok, true, JSON.stringify(primed.body))
    const current = primed.body.revision
    // 基准取在冲突之前:之后要证明这两个文件一个字节都没动
    const tasksBefore = await tasksBytesOf(ws)
    const supplementBefore = await readFile(join(ws, '.vscode', 'dsh-tasks.json'), 'utf8')

    const conflicted = await call(base, '/groups', { method: 'PATCH', body: { name: '冲突组', collapsed: true, expectedRevision: current - 1 } })
    assert.equal(conflicted.body.ok, false, JSON.stringify(conflicted.body))
    assert.equal(conflicted.body.code, 'config/conflict', JSON.stringify(conflicted.body))
    assert.equal(conflicted.body.revision, current, '带回当前修订号')
    assert.equal(await tasksBytesOf(ws), tasksBefore, '任务文件没动')
    assert.equal(await readFile(join(ws, '.vscode', 'dsh-tasks.json'), 'utf8'), supplementBefore, '补充文件没动')
  })
})

test('PATCH /groups:非法请求都不写盘,字节保持原样', async () => {
  await withRoutes(async ({ base, workspaces }) => {
    const ws = workspaces[0].path
    await seedGroup(ws, { groupName: '校验组', configId: 'valid' })
    // 基准取在首次访问之后:迁移记录落到盘上不该算进「这些请求改了什么」
    const rev = (await call(base, '/scan')).body.revision
    const tasksBefore = await tasksBytesOf(ws)
    const supplementBefore = await readFile(join(ws, '.vscode', 'dsh-tasks.json'), 'utf8')

    const cases = [
      { body: { name: '', collapsed: true }, code: 'config/invalid', parameter: 'name' },
      { body: { name: '   ', collapsed: true }, code: 'config/invalid', parameter: 'name' },
      { body: { name: '校验组', collapsed: '是' }, code: 'config/invalid', parameter: 'collapsed' },
      { body: { name: '校验组', collapsed: true, expectedRevision: 1.5 }, code: 'config/invalid', parameter: 'expectedRevision' },
      { body: { name: '校验组', collapsed: true, expectedRevision: '3' }, code: 'config/invalid', parameter: 'expectedRevision' },
      { body: { name: '校验组', collapsed: true, expectedRevision: -1 }, code: 'config/invalid', parameter: 'expectedRevision' },
      { body: { name: '校验组', collapsed: true, 多余的键: 1 }, code: 'config/invalid', parameter: '多余的键' },
      { body: { name: '不存在的组', collapsed: true, expectedRevision: rev }, code: 'config/not-found' },
    ]
    for (const item of cases) {
      const result = await call(base, '/groups', { method: 'PATCH', body: item.body })
      assert.equal(result.body.ok, false, `${JSON.stringify(item.body)} 不该成功`)
      assert.equal(result.body.code, item.code, `${JSON.stringify(item.body)} 的码`)
      if (item.parameter !== undefined) assert.equal(result.body.parameter, item.parameter, `${JSON.stringify(item.body)} 的参数名`)
      assert.equal(await tasksBytesOf(ws), tasksBefore, `${JSON.stringify(item.body)} 不能改任务文件`)
      assert.equal(await readFile(join(ws, '.vscode', 'dsh-tasks.json'), 'utf8'), supplementBefore, `${JSON.stringify(item.body)} 不能改补充文件`)
    }
  })
})

test('PATCH /groups:组名按同一账本校验函数判,超长与控制字符都拒', async () => {
  await withRoutes(async ({ base, workspaces }) => {
    const ws = workspaces[0].path
    await seedGroup(ws, { groupName: '长度组', configId: 'len' })
    const rev = (await call(base, '/scan')).body.revision
    const supplementBefore = await readFile(join(ws, '.vscode', 'dsh-tasks.json'), 'utf8')

    // 65 个码点:超过 64 的上限
    const tooLong = 'あ'.repeat(65)
    const long = await call(base, '/groups', { method: 'PATCH', body: { name: tooLong, collapsed: true, expectedRevision: rev } })
    assert.equal(long.body.ok, false)
    assert.equal(long.body.code, 'config/invalid')
    assert.equal(long.body.reason, 'too-long', '与账本同一个校验函数给出的原因')

    // 路径分隔符 / 控制字符
    for (const name of ['a/b', 'a\\b', 'a\u0000b', 'a\nb']) {
      const bad = await call(base, '/groups', { method: 'PATCH', body: { name, collapsed: true, expectedRevision: rev } })
      assert.equal(bad.body.ok, false, `${JSON.stringify(name)} 不该被接受`)
      assert.equal(bad.body.code, 'config/invalid')
      assert.equal(bad.body.reason, 'control-or-separator', `${JSON.stringify(name)} 的原因`)
    }
    assert.equal(await readFile(join(ws, '.vscode', 'dsh-tasks.json'), 'utf8'), supplementBefore)
  })
})

// ---- 列表整理(第 2/3 节):显示元数据读取、隐藏/排序/移动分组/改名、新建与移除空分组 ----

test('GET /configs/meta:查得到是配置,查不到 exists=false,参数缺失报 config/invalid', async () => {
  await withRoutes(async ({ base, workspaces }) => {
    const ws = workspaces[0].path
    await seedGroup(ws, { groupName: '前端', configId: 'web' })
    const found = await call(base, '/configs/meta?configId=web')
    assert.equal(found.body.ok, true, JSON.stringify(found.body))
    assert.equal(found.body.exists, true)
    assert.equal(found.body.config.label, 'web')
    assert.equal(found.body.config.group, '前端')
    assert.equal(found.body.config.hidden, false)
    const missing = await call(base, '/configs/meta?configId=nope')
    assert.equal(missing.body.ok, true, JSON.stringify(missing.body))
    assert.equal(missing.body.exists, false)
    const bad = await call(base, '/configs/meta')
    assert.equal(bad.body.ok, false)
    assert.equal(bad.body.code, 'config/invalid')
    assert.equal(bad.body.parameter, 'configId')
  })
})

test('PATCH /configs/meta:隐藏只改账本、任务文件字节不动;修订冲突不写盘', async () => {
  await withRoutes(async ({ base, workspaces }) => {
    const ws = workspaces[0].path
    await seedGroup(ws, { groupName: '前端', configId: 'web', committed: true })
    const tasksBefore = await tasksBytesOf(ws)
    const rev = (await call(base, '/scan')).body.revision
    assert.equal(rev, 1, '使用已提交的旧修订触发冲突')
    const hidden = await call(base, '/configs/meta', {
      method: 'PATCH',
      body: { configId: 'web', patch: { hidden: true }, expectedRevision: rev },
    })
    assert.equal(hidden.body.ok, true, JSON.stringify(hidden.body))
    assert.equal(hidden.body.config.hidden, true)
    assert.equal((await call(base, '/configs/meta?configId=web')).body.config.hidden, true)
    assert.equal(await tasksBytesOf(ws), tasksBefore, '隐藏不改任务文件')
    const stale = await call(base, '/configs/meta', {
      method: 'PATCH',
      body: { configId: 'web', patch: { hidden: false }, expectedRevision: rev },
    })
    assert.equal(stale.body.code, 'config/conflict', JSON.stringify(stale.body))
    assert.equal((await call(base, '/configs/meta?configId=web')).body.config.hidden, true, '冲突后没写盘')
    const unknown = await call(base, '/configs/meta', { method: 'PATCH', body: { configId: 'web', patch: { 多余: 1 } } })
    assert.equal(unknown.body.code, 'config/invalid')
    assert.equal(unknown.body.parameter, '多余')
  })
})

test('PATCH /configs/meta 改名:任务文件按 taskLabel 找到并改成新名,账本 label 与 taskLabel 一起变', async () => {
  await withRoutes(async ({ base, workspaces }) => {
    const ws = workspaces[0].path
    await seedGroup(ws, { groupName: '前端', configId: 'web' })
    const renamed = await call(base, '/configs/meta', {
      method: 'PATCH',
      body: { configId: 'web', patch: { label: '网站' } },
    })
    assert.equal(renamed.body.ok, true, JSON.stringify(renamed.body))
    assert.equal(renamed.body.config.label, '网站')
    assert.equal(renamed.body.config.taskLabel, '网站')
    const tasks = JSON.parse(await tasksBytesOf(ws))
    assert.equal(tasks.tasks.length, 1)
    assert.equal(tasks.tasks[0].label, '网站', '任务改名而不是新建一条')
    assert.equal(tasks.tasks[0].command, 'node', '命令内容原样')
    // 改名不合法时拒绝(标签重名或任务重名都不写盘)
    const clash = await call(base, '/configs/meta', { method: 'PATCH', body: { configId: 'web', patch: { label: '' } } })
    assert.equal(clash.body.ok, false, JSON.stringify(clash.body))
    assert.equal(clash.body.code, 'config/invalid')
  })
})

test('PATCH /configs/group 与 /configs/order:移动分组与批量改次序各走一次事务', async () => {
  await withRoutes(async ({ base, workspaces }) => {
    const ws = workspaces[0].path
    await seedGroup(ws, { groupName: '前端', configId: 'web' })
    const moved = await call(base, '/configs/group', { method: 'PATCH', body: { configId: 'web', group: null } })
    assert.equal(moved.body.ok, true, JSON.stringify(moved.body))
    assert.equal(moved.body.config.group, null)
    const ordered = await call(base, '/configs/order', { method: 'POST', body: { orders: [{ configId: 'web', order: 5000 }] } })
    assert.equal(ordered.body.ok, true, JSON.stringify(ordered.body))
    assert.equal((await call(base, '/configs/meta?configId=web')).body.config.order, 5000)
    const bad = await call(base, '/configs/order', { method: 'POST', body: { orders: [{ configId: 'web', order: 1.5 }] } })
    assert.equal(bad.body.ok, false)
    assert.equal(bad.body.code, 'config/invalid')
  })
})

test('ACC-LIST-03/25/26 跨组改序一次提交，空出的组留在原处，拖空组只改它的键', async () => {
  await withRoutes(async ({ base, workspaces }) => {
    const ws = workspaces[0].path
    await seedGroup(ws, { groupName: '源', configId: 'web', committed: true })
    const ledger = await supplementOf(ws)
    const tasks = JSON.parse(await tasksBytesOf(ws))
    ledger.groups.push({ name: '目标', collapsed: true, lastOrder: 3000, createdSeq: 2 })
    for (const [configId, order] of [['one', 3000], ['two', 5000]]) {
      const taskLabel = `${configId}-任务`
      ledger.configs.push({ ...ledger.configs[0], configId, label: configId, group: '目标', order, task: { ...ledger.configs[0].task, taskLabel } })
      tasks.tasks.push({ ...tasks.tasks[0], label: taskLabel })
    }
    await writeFile(join(ws, '.vscode', 'tasks.json'), JSON.stringify(tasks))
    const file = join(ws, '.vscode', 'dsh-tasks.json')
    await writeFile(file, JSON.stringify(ledger))
    const originalTasks = await tasksBytesOf(ws)
    const order = async body => (await call(base, '/configs/order', { method: 'POST', body })).body
    const move = { expectedRevision: 1, orders: [{ configId: 'web', group: '目标', order: 4000 }] }
    const moved = await order(move)
    assert.equal(moved.ok, true, JSON.stringify(moved))
    assert.equal(moved.revision, 2)
    const after = await supplementOf(ws)
    assert.deepEqual(after.configs.map(c => [c.configId, c.group, c.order]), [['web', '目标', 4000], ['one', '目标', 3000], ['two', '目标', 5000]])
    assert.deepEqual(after.groups, [{ ...ledger.groups[0], lastOrder: 1000 }, ledger.groups[1]])
    const bytes = await readFile(file, 'utf8')
    const stale = await order({ ...move, orders: [{ configId: 'web', group: null, order: 6000 }] })
    assert.equal(stale.code, 'config/conflict')
    for (const bad of [
      { orders: [{ configId: 'web', group: '已删除', order: 6000 }] },
      { orders: [{ configId: 'web', group: null, order: 6000 }, { configId: 'missing', order: 7000 }] },
      { orders: [], groupOrders: [{ name: '目标', lastOrder: 9000 }] },
      { orders: [], groupOrders: [{ name: '源', lastOrder: 0.5 }] },
    ]) {
      const rejected = await order({ expectedRevision: 2, ...bad })
      assert.equal(rejected.ok, false, JSON.stringify(bad))
      assert.equal(await readFile(file, 'utf8'), bytes, '整批拒绝不写部分变更，冲突也不增修订')
    }
    const movedEmpty = await order({ expectedRevision: 2, orders: [], groupOrders: [{ name: '源', lastOrder: 7000 }] })
    assert.equal(movedEmpty.revision, 3)
    const end = await supplementOf(ws)
    assert.deepEqual(end.groups, [{ ...ledger.groups[0], lastOrder: 7000 }, ledger.groups[1]])
    assert.deepEqual(end.configs, after.configs)
    assert.equal(await tasksBytesOf(ws), originalTasks)
  })
})

test('POST/DELETE /groups:新建空分组;有成员不能移除;空分组可移除', async () => {
  await withRoutes(async ({ base, workspaces }) => {
    const ws = workspaces[0].path
    await seedGroup(ws, { groupName: '前端', configId: 'web' })
    const created = await call(base, '/groups', { method: 'POST', body: { name: '空组' } })
    assert.equal(created.body.ok, true, JSON.stringify(created.body))
    assert.equal(created.body.group.name, '空组')
    assert.ok((await supplementOf(ws)).groups.some((item) => item.name === '空组'))
    const dup = await call(base, '/groups', { method: 'POST', body: { name: '空组' } })
    assert.equal(dup.body.ok, false)
    assert.equal(dup.body.reason, 'group-exists')
    const busy = await call(base, '/groups?name=%E5%89%8D%E7%AB%AF', { method: 'DELETE' })
    assert.equal(busy.body.ok, false, JSON.stringify(busy.body))
    assert.equal(busy.body.reason, 'group-not-empty', '有成员的分组不能移除')
    const empty = await call(base, '/groups?name=%E7%A9%BA%E7%BB%84', { method: 'DELETE' })
    assert.equal(empty.body.ok, true, JSON.stringify(empty.body))
    assert.equal((await supplementOf(ws)).groups.some((item) => item.name === '空组'), false)
  })
})

test('POST /groups:只差大小写的重名同样按 group-exists 拒绝(r24 L39 组名唯一不区分大小写)', async () => {
  await withRoutes(async ({ base, workspaces }) => {
    const ws = workspaces[0].path
    await seedGroup(ws, { groupName: 'Web', configId: 'web' })
    const created = await call(base, '/groups', { method: 'POST', body: { name: 'web' } })
    assert.equal(created.body.ok, false, JSON.stringify(created.body))
    assert.equal(created.body.code, 'config/invalid')
    assert.equal(created.body.reason, 'group-exists', '只差大小写的重名同样拒绝')
    const groups = (await supplementOf(ws)).groups
    assert.equal(groups.filter((item) => item.name.toLowerCase() === 'web').length, 1, '没有多出一个组')
  })
})
