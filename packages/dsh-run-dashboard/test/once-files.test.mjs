import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'

import { createOnceFiles } from '../src/lib/once-files.mjs'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-once-files-'))
  const dataDir = join(root, 'data')
  const warnings = []
  const files = createOnceFiles({ dataDir, logger: { warn: text => warnings.push(text) } })
  t.after(async () => {
    await files.close()
    await rm(root, { recursive: true, force: true })
  })
  return { dataDir, files, root, warnings }
}

test('open 预建空日志，写入按字节定位，进程结束后保留到用户清理', async t => {
  const { dataDir, files } = await fixture(t)
  const log = await files.open(randomUUID())
  assert.equal(dirname(dirname(log.file)), dataDir)
  assert.equal(await readFile(log.file, 'utf8'), '')
  const first = log.writer.write('中')
  const last = log.writer.write(Buffer.from('a'))
  await log.writer.close()
  assert.deepEqual(await first, { ok: true, byteStart: 0, byteEnd: 3 })
  assert.deepEqual(await last, { ok: true, byteStart: 3, byteEnd: 4 })
  assert.equal(await readFile(log.file, 'utf8'), '中a')

  await log.remove()
  await assert.rejects(readFile(log.file), { code: 'ENOENT' })
  await writeFile(log.file, '新文件')
  await log.remove()
  await files.close()
  assert.equal(await readFile(log.file, 'utf8'), '新文件')
})

test('同名替换文件不能读取或删除，恢复原文件后可重试', async t => {
  const { files } = await fixture(t)
  const { file, writer, remove, openReader, identity } = await files.open(randomUUID())
  await writer.close()
  const opened = await openReader()
  assert.equal(opened.ok, true)
  const stat = await opened.handle.stat({ bigint: true }).finally(() => opened.handle.close())
  assert.equal(identity, `${stat.dev}:${stat.ino}`)
  const original = `${file}.bak`
  await rename(file, original)
  await mkdir(file)
  await assert.rejects(remove())
  await rmdir(file)
  await writeFile(file, '不属于本次命令')
  assert.deepEqual(await openReader(), { ok: false, detail: 'file-missing' })
  await assert.rejects(remove())
  assert.equal(await readFile(file, 'utf8'), '不属于本次命令')

  await rm(file)
  await rename(original, file)
  await Promise.all([remove(), remove()])
  await assert.rejects(readFile(file), { code: 'ENOENT' })
})

test('同宿主同数据目录的两个实例独立；关闭只排空并回收自己的日志', async t => {
  const { files, dataDir } = await fixture(t)
  const id = randomUUID()
  const own = await files.open(id)
  const other = createOnceFiles({ dataDir })
  try {
    const peer = await other.open(id)
    const writing = own.writer.write('tail')
    await Promise.all([files.close(), files.close()])
    assert.deepEqual(await writing, { ok: true, byteStart: 0, byteEnd: 4 })
    assert.equal((await own.writer.write('late')).ok, false)
    await assert.rejects(readFile(own.file), { code: 'ENOENT' })
    assert.equal((await peer.writer.write('peer')).ok, true)
    assert.equal(await readFile(peer.file, 'utf8'), 'peer')
  } finally {
    await other.close()
  }
  assert.deepEqual(await readdir(dataDir), [])
})

test('关闭与在途 open 相遇时不交付写入器，不留下迟到文件，也不再接受新创建', async t => {
  const { files, dataDir } = await fixture(t)
  await files.open(randomUUID())
  const pending = files.open(randomUUID())
  const closing = files.close()
  await Promise.all([assert.rejects(pending), assert.rejects(files.open(randomUUID())), closing])
  await assert.rejects(files.open(randomUUID()))
  assert.deepEqual(await readdir(dataDir), [])
})

test('open 不接受路径、带前缀的 id 或重复 id，不覆盖已有日志', async t => {
  const { files } = await fixture(t)
  const id = randomUUID()
  const [first, duplicate] = await Promise.allSettled([files.open(id), files.open(id)])
  assert.equal(first.status, 'fulfilled')
  assert.equal(duplicate.status, 'rejected')
  const { file, writer } = first.value
  await writer.write('原文')
  for (const invalid of [`../${id}`, `..\\${id}`, `once-${id}`, [id], id]) {
    await assert.rejects(files.open(invalid))
  }
  assert.equal(await readFile(file, 'utf8'), '原文')
  assert.deepEqual(await readdir(dirname(file)), [basename(file)])
})

test('实例目录被替换后拒绝继续创建，关闭也不删除同名新目录', async t => {
  const { files, warnings } = await fixture(t)
  const { file, writer } = await files.open(randomUUID())
  await writer.close()
  const dir = dirname(file)
  await rename(dir, `${dir}.bak`)
  await mkdir(dir)

  await assert.rejects(files.open(randomUUID()))
  await files.close()
  assert.deepEqual(await readdir(dir), [])
  assert.ok(warnings.length > 0)
})

// 独立宿主只关进程写入器，不调用实例 close，留下可验证的真实已退出 PID。
async function leaveLog(dataDir) {
  const module = new URL('../src/lib/once-files.mjs', import.meta.url)
  const script = `
    import { createOnceFiles } from ${JSON.stringify(module.href)}
    import { randomUUID } from 'node:crypto'
    const files = createOnceFiles({ dataDir: process.argv[1] })
    const { file, writer } = await files.open(randomUUID())
    await writer.write('aborted')
    await writer.close()
    process.stdout.write(file)
  `
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', script, dataDir])
  return stdout
}

test('init 单次清扫异常退出的日志，保留活宿主、持久记录、未知文件和链接目标', async t => {
  const { files, root, dataDir } = await fixture(t)
  const abandoned = await leaveLog(dataDir)
  const dir = dirname(abandoned)
  const workspace = join(root, 'workspace')
  const deadPid = basename(dir).split('-')[1]
  const link = join(dataDir, `once-${deadPid}-${randomUUID()}`)
  const live = join(dataDir, `once-${process.ppid}-${randomUUID()}`)
  const reused = join(dataDir, `once-${process.pid}-${randomUUID()}`)
  const persistent = join(dataDir, 'logs')
  for (const path of [workspace, live, reused, persistent]) await mkdir(path)
  await symlink(workspace, link, 'junction')
  const keep = [
    join(workspace, `${randomUUID()}.log`),
    join(live, `${randomUUID()}.log`),
    join(reused, `${randomUUID()}.log`),
    join(persistent, `${randomUUID()}.log`),
    join(dataDir, 'runs.json'),
    join(dir, 'other.log'),
    `${abandoned}.bak`,
  ]
  for (const file of keep) await writeFile(file, '保留')
  const pending = join(dir, `${randomUUID()}.pending`)
  await writeFile(pending, '')

  const init = files.init()
  const parallel = files.init()
  await Promise.all([init, parallel])
  await assert.rejects(readFile(abandoned), { code: 'ENOENT' })
  await assert.rejects(readFile(pending), { code: 'ENOENT' }, '崩溃遗留的 .pending 临时文件也要清扫')
  assert.equal(parallel, init)
  for (const file of keep) assert.equal(await readFile(file, 'utf8'), '保留')
  await writeFile(abandoned, '下一次启动再清')
  await files.init()
  await files.close()
  assert.equal(await readFile(abandoned, 'utf8'), '下一次启动再清')
})

test('宿主退出后，init 不能按旧日志路径删除同名替换文件', async t => {
  const { files, dataDir } = await fixture(t)
  const file = await leaveLog(dataDir)
  await rename(file, `${file}.bak`)
  await writeFile(file, '非原日志')

  await files.init()
  assert.equal(await readFile(file, 'utf8'), '非原日志')
  assert.equal(await readFile(`${file}.bak`, 'utf8'), 'aborted')
})

test('init 和 open 不跟随工作区链接，移除链接后下一次命令可重新建目录', async t => {
  const { files, root, dataDir, warnings } = await fixture(t)
  const workspace = join(root, 'workspace')
  const abandoned = await leaveLog(workspace)
  await symlink(workspace, dataDir, 'junction')
  await files.init()
  await assert.rejects(files.open(randomUUID()))
  assert.ok(warnings.length > 0)
  assert.equal(await readFile(abandoned, 'utf8'), 'aborted')

  await unlink(dataDir)
  const { file } = await files.open(randomUUID())
  assert.equal(await readFile(file, 'utf8'), '')
})
