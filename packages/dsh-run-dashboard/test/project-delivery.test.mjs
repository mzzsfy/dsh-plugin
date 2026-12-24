import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deliveryCommand, deliveryInput, receiverSource } from '../src/lib/project-delivery.mjs'

const python = process.platform === 'win32' ? 'python' : 'python3'
const available = spawnSync(python, ['-I', '-c', 'import sys; assert sys.version_info >= (3,8)']).status === 0
const generation = () => randomUUID().replaceAll('-', '')
const file = (path, text) => ({ path, data: Buffer.from(text), sha256: createHash('sha256').update(text).digest('hex'), executable: false })
const payload = (...files) => deliveryInput({ files })
async function isolated(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rd-project-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const receive = (action, id, input) => spawnSync(python, ['-I', '-c', receiverSource, dir, id, action], { input, encoding: 'utf8', timeout: 15_000 })
  const upload = (id, input) => {
    const result = receive('put', id, input)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), `ready:${id}`)
    return join(dir, `dsh-rd-project-${id}`, 'files')
  }
  return { dir, receive, upload }
}

test('项目交付：只允许受管代和操作，文件名、内容绝不进入 SSH 命令', () => {
  const id = generation()
  for (const bad of ['../../root', '', '1234', id + ' ']) assert.throws(() => deliveryCommand('put', bad))
  assert.throws(() => deliveryCommand('clear', id))
  const command = deliveryCommand('put', id)
  assert.ok(command.includes(id))
  assert.ok(command.startsWith('exec python3 -I -c '))
  assert.doesNotMatch(command, /entry\.js|private-content/)
})

test('项目交付：Git SSH 折叠连续反斜杠后仍可收发且拒绝反斜杠路径', { skip: !available }, async t => {
  const { dir } = await isolated(t)
  const id = generation()
  const source = receiverSource.replaceAll('\\\\', '\\')
  const send = (action, input) => spawnSync(python, ['-I', '-c', source, dir, id, action], { input, encoding: 'utf8', timeout: 15_000 })
  const good = send('put', payload(file('src/订单 1.csv', 'A,3,125')))
  assert.equal(good.status, 0, good.stderr)
  assert.equal(good.stdout.trim(), `ready:${id}`)
  assert.equal(send('drop').status, 0)
  assert.notEqual(send('put', payload(file('src\\bad.csv', 'invalid'))).status, 0)
  assert.equal(existsSync(join(dir, `dsh-rd-project-${id}`)), false)
})

test('项目交付：改名、删除、中文、前一代运行和无关文件互不影响，实际执行 A → B', { skip: !available }, async t => {
  const { dir, receive, upload } = await isolated(t)
  await writeFile(join(dir, 'untouched'), 'keep')
  const first = generation(), second = generation()
  const a = upload(first, payload(file('entry.js', `require('./旧 名')`), file('旧 名.js', `console.log('A')`)))
  const run = cwd => execFileSync(process.execPath, ['entry.js'], { cwd, encoding: 'utf8' }).trim()
  assert.equal(run(a), 'A')
  const b = upload(second, payload(file('entry.js', `if (require('fs').existsSync('旧 名.js')) throw Error('残留'); require('./src/替换')`), file('src/替换.js', `console.log('B')`)))
  assert.equal(run(b), 'B')
  assert.equal(run(a), 'A')
  assert.notEqual(receive('put', first, payload(file('entry.js', 'changed'))).status, 0)
  assert.equal(run(a), 'A')
  assert.equal(receive('drop', first).status, 0)
  assert.equal(existsSync(a), false)
  assert.equal(receive('drop', first).status, 0)
  assert.equal(run(b), 'B')
  assert.equal(await readFile(join(dir, 'untouched'), 'utf8'), 'keep')
})

test('项目交付：断流、摘要不符、路径逃逸均不产生可运行副本，拒绝清理无归属目录', { skip: !available }, async t => {
  const { dir, receive } = await isolated(t)
  const valid = file('main.js', 'payload')
  for (const input of [payload(valid).subarray(0, -1), payload({ ...valid, sha256: '0'.repeat(64) }), payload(file('../outside', 'x')), payload(valid, valid)]) {
    const id = generation()
    const result = receive('put', id, input)
    assert.notEqual(result.status, 0)
    assert.ok(!result.stdout.includes('ready'))
    assert.equal(existsSync(join(dir, `dsh-rd-project-${id}`)), false)
  }
  const id = generation()
  const path = join(dir, `dsh-rd-project-${id}`)
  await writeFile(path, 'unrelated')
  assert.notEqual(receive('drop', id).status, 0)
  assert.equal(await readFile(path, 'utf8'), 'unrelated')
})
