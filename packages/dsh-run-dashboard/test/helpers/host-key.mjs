// 临时 SSH 服务的 host key 夹具。
//
// 不用 ssh2.utils.generateKeyPairSync('ed25519'): 它的 DER 转换会把公钥的前导 0x00
// 当填充删掉(ed25519 公钥是 32 字节随机串, 首字节为 0 的概率约 1/256), 产出 31 字节
// 公钥与 63 字节私钥的畸形 OpenSSH 私钥, ssh2 自己 parseKey 判 Malformed。
// 这里直接从 Node crypto 的 JWK 取 x/d, 按 openssh-key-v1 规范自己拼。

import { generateKeyPairSync, randomBytes } from 'node:crypto'

const SSH_TYPE = 'ssh-ed25519'
const KEY_LEN = 32
const BLOCK = 8

const sshString = (value) => {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8')
  const head = Buffer.alloc(4)
  head.writeUInt32BE(bytes.length, 0)
  return Buffer.concat([head, bytes])
}

const u32 = (value) => {
  const head = Buffer.alloc(4)
  head.writeUInt32BE(value, 0)
  return head
}

// base64url 的 43 字符（无 '=' 填充）经 Node 的 base64 解码即还原为 32 字节
const fixedKey = (text, length) => {
  const bytes = Buffer.from(text.replaceAll('-', '+').replaceAll('_', '/'), 'base64')
  if (bytes.length !== length) throw new Error(`ed25519 字段长度异常: ${bytes.length} != ${length}`)
  return bytes
}

const wrapPem = (base64Body) => {
  const lines = base64Body.match(new RegExp(`.{1,${64}}`, 'g')) ?? []
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines.join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n`
}

export function ed25519HostKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pub = fixedKey(publicKey.export({ format: 'jwk' }).x, KEY_LEN)
  const seed = fixedKey(privateKey.export({ format: 'jwk' }).d, KEY_LEN)
  // OpenSSH 线格式里 ed25519 私钥字段是 seed || public 拼成两倍长度
  const priv = Buffer.concat([seed, pub])

  const pubBlob = Buffer.concat([sshString(SSH_TYPE), sshString(pub)])
  const checkInt = randomBytes(4)
  const privBody = Buffer.concat([
    checkInt, checkInt,
    sshString(SSH_TYPE), sshString(pub), sshString(priv),
    sshString(''),
  ])
  // 填充到块对齐, 填充字节从 1 起递增
  const padLength = (BLOCK - (privBody.length % BLOCK)) % BLOCK
  const padding = Buffer.alloc(padLength)
  for (let i = 0; i < padLength; i += 1) padding[i] = i + 1

  const keyBody = Buffer.concat([
    Buffer.from('openssh-key-v1\0', 'latin1'),
    sshString('none'), sshString('none'), sshString(''),
    u32(1),
    sshString(pubBlob),
    sshString(Buffer.concat([privBody, padding])),
  ])

  return {
    private: wrapPem(keyBody.toString('base64')),
    public: `${SSH_TYPE} ${pubBlob.toString('base64')}`,
  }
}
