// 系统 OpenSSH 展开证书配置，另用真实回环连接验证私钥签名。此夹具不是证书授权中心。
// 已知主机与代理一律钉死到临时文件,-F none,不触用户配置、不依赖 HOME 改写
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, normalize } from 'node:path'
import { once } from 'node:events'
import ssh2 from 'ssh2'
import { probeDockerServer, sshArgv } from '../src/lib/ssh.mjs'
import { ed25519HostKey } from './helpers/host-key.mjs'

const CERT_ALGO = 'ssh-ed25519-cert-v01@openssh.com'
const exec = promisify(execFile)
const run = async (file, args) => {
  try {
    const result = await exec(file, args, { timeout: 20000, windowsHide: true, env: { ...process.env, SSH_AUTH_SOCK: '', SSH_ASKPASS_REQUIRE: 'never' } })
    return { code: 0, stdout: result.stdout, stderr: result.stderr }
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? String(error) }
  }
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-openssh-proof-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const keygen = async name => {
    const path = join(dir, name)
    const result = await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', path])
    assert.equal(result.code, 0, `ssh-keygen 生成 ${name} 失败: ${result.stderr}`)
    if (process.platform === 'win32') await run('icacls', [path, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:F`])
    return path
  }
  const caPath = await keygen('ca key')
  const keyPath = await keygen('user key file')
  const otherPath = await keygen('wrong key file')
  const sign = async (path, keyId) => {
    const result = await run('ssh-keygen', ['-q', '-s', caPath, '-I', keyId, '-n', 'runner', path + '.pub'])
    assert.equal(result.code, 0, `ssh-keygen 签发 ${keyId} 失败: ${result.stderr}`)
  }
  await sign(keyPath, 'proof-cert')
  await sign(otherPath, 'wrong-cert')
  const certDetail = async path => {
    const detail = await run('ssh-keygen', ['-L', '-f', path + '-cert.pub'])
    assert.equal(detail.code, 0, `ssh-keygen -L 无法解析 ${path}-cert.pub: ${detail.stderr}`)
    return detail.stdout
  }
  return { dir, keyPath, otherPath, certDetail }
}

// sshArgv 参数无法注入已知主机钉扎,这里只复用其参数序列并在主机前插入隔离项
function withIsolation(argv, knownHosts) {
  const head = argv.slice(0, argv.lastIndexOf('--'))
  return [...head, '-o', `UserKnownHostsFile="${knownHosts.replaceAll('\\', '/')}"`, '-o', 'GlobalKnownHostsFile=none', '-o', 'IdentityAgent=none', '--', ...argv.slice(argv.lastIndexOf('--') + 1)]
}

// 临时服务只认指定用户公钥；签名阶段不以公钥匹配代替验签。
async function endpoint(t, dir, publicKey) {
  const hostKp = ed25519HostKey()
  const commands = []
  const offers = []
  const sessions = new Set()
  const server = new ssh2.Server({ hostKeys: [hostKp.private] }, client => {
    sessions.add(client)
    client.on('error', () => {}).on('close', () => sessions.delete(client))
    client.on('authentication', auth => {
      if (auth.method === 'publickey' && auth.key?.data) {
        const verified = !!auth.signature && publicKey.verify(auth.blob, auth.signature) === true
        offers.push({ username: auth.username, algo: auth.key.algo, wire: Buffer.from(auth.key.data), verified })
        if (auth.username === 'runner' && auth.key.data.equals(publicKey.getPublicSSH()) && (!auth.signature || verified)) return auth.accept()
      }
      auth.reject(['publickey'])
    }).on('ready', () => client.on('session', accept => accept().on('exec', (open, reject, info) => {
      const stream = open()
      commands.push(info.command)
      if (info.command.includes('docker version')) stream.write('27.1.0\n')
      else stream.write('osproof-ok\n')
      stream.exit(0)
      stream.end()
    })))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { for (const client of sessions) client.end(); server.close() })
  const port = server.address().port
  const knownHosts = join(dir, 'known_hosts')
  const [ktype, keyBody] = hostKp.public.split(' ').slice(0, 2)
  await writeFile(knownHosts, `[127.0.0.1]:${port} ${ktype} ${keyBody}\n`)
  return { port, knownHosts, commands, offers }
}

// ssh -G 以独立参数求值,不发起连接;配置钉扎项一并置于 -G 之前
const dashG = async (server, command, knownHosts) => {
  const argv = withIsolation(sshArgv(server, command), knownHosts)
  const head = argv.slice(0, argv.lastIndexOf('--'))
  const args = [...head, '-G', server.sshHost]
  const result = await run(argv[0], args)
  assert.equal(result.code, 0, `ssh -G 失败: ${result.stderr}`)
  const map = new Map()
  for (const line of result.stdout.split(/\r?\n/)) {
    const space = line.indexOf(' ')
    if (space > 0) {
      const field = line.slice(0, space).toLowerCase()
      if (!map.has(field)) map.set(field, [])
      map.get(field).push(line.slice(space + 1))
    }
  }
  return map
}

test('OpenSSH -G 展开:私钥/证书含空格路径、端口、用户名与 agent IdentityFile=none 按参数生效', async t => {
  const { dir, keyPath, otherPath } = await fixture(t)
  const certPath = keyPath + '-cert.pub'
  const server = { auth: 'key', transport: 'ssh', sshHost: '127.0.0.1', port: 22022, username: 'runner', identityFile: keyPath, certificateFile: certPath }
  const argv = sshArgv(server, 'echo osproof')
  assert.equal(argv[0], 'ssh')
  assert.equal(argv[argv.indexOf('-F') + 1], 'none')
  assert.equal(argv[argv.indexOf('-p') + 1], '22022')
  assert.equal(argv[argv.indexOf('-l') + 1], 'runner')
  assert.equal(argv[argv.indexOf('-i') + 1], keyPath)
  assert.ok(argv.includes(`CertificateFile="${certPath}"`))
  assert.ok(argv.includes('IdentitiesOnly=yes'))
  assert.ok(argv.includes('StrictHostKeyChecking=yes'))
  assert.ok(argv.includes('BatchMode=yes'))
  assert.equal(argv[argv.indexOf('--') + 1], '127.0.0.1')

  const key = await dashG(server, 'echo osproof', join(dir, 'known_hosts'))
  assert.deepEqual(key.get('user'), ['runner'])
  assert.deepEqual(key.get('port'), ['22022'])
  assert.deepEqual(key.get('batchmode'), ['yes'])
  assert.match(key.get('stricthostkeychecking')[0], /^(yes|true)$/)
  assert.deepEqual(key.get('identitiesonly'), ['yes'])
  assert.deepEqual(key.get('preferredauthentications'), ['publickey'])
  assert.deepEqual(key.get('connecttimeout'), ['5'])
  const identityLines = key.get('identityfile') ?? []
  assert.ok(identityLines.length >= 1, `identityfile 必须展开: ${identityLines}`)
  assert.ok(identityLines.every(line => normalize(line) === keyPath), `identityfile 只能是指定私钥: ${identityLines}`)
  const certificateLines = key.get('certificatefile') ?? []
  assert.ok(certificateLines.some(line => normalize(line) === certPath), `certificatefile 展开: ${certificateLines}`)

  const agentArgv = sshArgv({ ...server, auth: 'agent', identityFile: undefined, certificateFile: undefined }, 'echo osproof')
  assert.ok(agentArgv.includes('IdentityFile=none'))
  assert.equal(agentArgv.includes('-i'), false)
  const agent = await dashG({ ...server, auth: 'agent', identityFile: undefined, certificateFile: undefined }, 'echo osproof', join(dir, 'known_hosts'))
  assert.deepEqual(agent.get('user'), ['runner'])
  assert.deepEqual(agent.get('port'), ['22022'])
  const agentIdentities = agent.get('identityfile') ?? []
  assert.ok(agentIdentities.every(line => line.toLowerCase() === 'none'), `agent 模式 identityfile 应为 none: ${agentIdentities}`)
  assert.ok(agentIdentities.every(line => !line.includes(keyPath)), 'agent 模式不得展开出用户密钥')

  const wrongG = await dashG({ ...server, identityFile: otherPath, certificateFile: undefined }, 'echo osproof', join(dir, 'known_hosts'))
  const wrongIdentities = wrongG.get('identityfile') ?? []
  assert.ok(wrongIdentities.every(line => !line.includes('user key file')), `错钥场景不得混入正钥: ${wrongIdentities}`)

  for (const broken of [{ auth: 'password' }, { sshHost: '-o' }, { auth: 'key', identityFile: 'relative/path' }]) {
    assert.throws(() => sshArgv({ ...server, ...broken }, 'echo'), '非法参数必须抛错')
  }
})

test('OpenSSH 临时证书解析与回环公钥验签：正确私钥可运行、错钥及无凭据代理被拒', async t => {
  const { dir, keyPath, otherPath, certDetail } = await fixture(t)
  const detail = await certDetail(keyPath)
  assert.match(detail, new RegExp(`Type: ${CERT_ALGO.replace(/[-@.]/g, '\\$&')} user certificate`))
  assert.match(detail, /Principals:[\s\S]*?runner/)
  const parsed = ssh2.utils.parseKey((await readFile(keyPath + '-cert.pub', 'utf8')).trim())
  const certKey = Array.isArray(parsed) ? parsed[0] : parsed
  assert.equal(certKey.type, CERT_ALGO, 'ssh2 必须能把证书解析为证书类型 Key')

  const publicKey = ssh2.utils.parseKey(await readFile(keyPath + '.pub'))
  const { port, knownHosts, commands, offers } = await endpoint(t, dir, publicKey)
  const keyServer = { auth: 'key', transport: 'ssh', sshHost: '127.0.0.1', port, username: 'runner', identityFile: keyPath, certificateFile: keyPath + '-cert.pub' }

  const positiveArgv = withIsolation(sshArgv(keyServer, 'docker version --format json'), knownHosts)
  const positive = await run(positiveArgv[0], positiveArgv.slice(1))
  assert.equal(positive.code, 0, `用户公钥登录应成功: ${positive.stderr}`)
  assert.match(positive.stdout, /27\.1\.0/)
  const certOffers = offers.filter(item => item.algo === CERT_ALGO)
  assert.ok(offers.some(item => item.verified && item.wire.equals(publicKey.getPublicSSH())), '客户端签名必须通过指定用户公钥的验证')
  assert.ok(certOffers.length > 0, '配置的证书确实提交给了服务端')
  assert.ok(commands.some(line => line.includes('docker version')), `服务端收到的命令: ${commands}`)

  offers.length = 0
  const executed = commands.length
  const wrongServer = { ...keyServer, identityFile: otherPath, certificateFile: otherPath + '-cert.pub' }
  const rejectedArgv = withIsolation(sshArgv(wrongServer, 'docker version --format json'), knownHosts)
  const rejected = await run(rejectedArgv[0], rejectedArgv.slice(1))
  assert.notEqual(rejected.code, 0, '错钥证书必须被拒绝')
  assert.match(rejected.stderr, /Permission denied/)
  assert.ok(offers.some(item => item.algo === CERT_ALGO), '错钥证书 offer 必须到达服务端')
  assert.equal(offers.filter(item => item.wire.equals(publicKey.getPublicSSH())).length, 0, '指定用户公钥不得在错钥场景出现')
  assert.equal(commands.length, executed, '拒绝场景不得执行任何命令')

  offers.length = 0
  const agentServer = { ...keyServer, auth: 'agent', identityFile: undefined, certificateFile: undefined }
  const agentArgv = withIsolation(sshArgv(agentServer, 'docker version --format json'), knownHosts)
  const agentResult = await run(agentArgv[0], agentArgv.slice(1))
  assert.notEqual(agentResult.code, 0, 'agent 无凭据必须被拒绝')
  assert.match(agentResult.stderr, /Permission denied/)
  assert.equal(commands.length, executed, 'agent 场景不得执行任何命令')
  assert.equal(offers.length, 0, 'agent 场景不得出示用户密钥或证书')
})

test('默认密钥参数:省略 -i 与身份钉扎,保留 BatchMode 等边界选项', async t => {
  const { dir, keyPath } = await fixture(t)
  const server = { auth: 'key', transport: 'ssh', sshHost: '127.0.0.1', port: 22022, username: 'runner' }
  const argv = sshArgv(server, 'echo osproof')
  assert.equal(argv.includes('-i'), false, '默认密钥不得带 -i')
  assert.equal(argv.some(item => String(item).startsWith('IdentityFile=')), false, '默认密钥不得钉 IdentityFile')
  assert.ok(argv.includes('IdentitiesOnly=yes'))
  assert.ok(argv.includes('StrictHostKeyChecking=yes'))
  assert.ok(argv.includes('BatchMode=yes'))
  assert.equal(argv[argv.indexOf('-F') + 1], 'none')
  assert.equal(argv[argv.indexOf('-p') + 1], '22022')
  assert.equal(argv[argv.indexOf('-l') + 1], 'runner')
  assert.equal(argv[argv.indexOf('--') + 1], '127.0.0.1')

  // -G 展开:身份回落用户默认密钥文件,不得钉成 none,也不得混入显式路径或证书
  const expanded = await dashG(server, 'echo osproof', join(dir, 'known_hosts'))
  const identities = expanded.get('identityfile') ?? []
  assert.ok(identities.length > 0, `默认密钥必须展开默认身份文件: ${identities}`)
  assert.ok(identities.every(line => line.toLowerCase() !== 'none'), `默认密钥不得钉成 none: ${identities}`)
  assert.ok(identities.every(line => !line.includes('user key file')), `默认密钥不得混入显式路径: ${identities}`)
  assert.deepEqual(expanded.get('identitiesonly'), ['yes'])
  assert.equal((expanded.get('certificatefile') ?? []).length, 0)

  // 边界不变:显式路径仍 -i 展开,agent 仍 IdentityFile=none
  const explicitArgv = sshArgv({ ...server, identityFile: keyPath }, 'echo osproof')
  assert.equal(explicitArgv[explicitArgv.indexOf('-i') + 1], keyPath)
  const agentArgv = sshArgv({ ...server, auth: 'agent' }, 'echo osproof')
  assert.ok(agentArgv.includes('IdentityFile=none'))
  assert.equal(agentArgv.includes('-i'), false)
})

test('探测:默认密钥不做路径预检，显式路径仍先严检', async t => {
  const { dir, keyPath } = await fixture(t)
  const publicKey = ssh2.utils.parseKey(await readFile(keyPath + '.pub'))
  const { port, offers, commands } = await endpoint(t, dir, publicKey)
  // 临时主机不受信任，严格主机校验应在出示用户身份之前终止连接。
  const server = { auth: 'key', transport: 'ssh', sshHost: '127.0.0.1', port, username: 'runner' }
  const result = await probeDockerServer(server, async () => null)
  assert.equal(result.ok, false)
  assert.notEqual(result.reason, 'identity-file-unreadable', `默认密钥不得做路径预检: ${result.reason}`)
  assert.deepEqual(offers, [])
  assert.deepEqual(commands, [])
  const explicit = await probeDockerServer({ ...server, identityFile: join(dir, 'missing-key') }, async () => null)
  assert.equal(explicit.reason, 'identity-file-unreadable')
})
