// 人工显式运行，真实系统回收不进入自动化入口。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { trashPath } from '../src/trash.mjs'

for (const filename of ['a.jsonl', 'a b.jsonl']) {
  test(`trashPath 真实执行: ${filename}`, { skip: process.platform !== 'win32' || process.env.DSH_TEST_REAL_TRASH !== '1' }, async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'dsh trash test '))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const file = path.join(dir, filename)
    await writeFile(file, '{"header":1}\n')
    await trashPath(file)
    await assert.rejects(access(file), { code: 'ENOENT' })
  })
}
