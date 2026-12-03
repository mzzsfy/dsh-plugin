import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const fileName = (id) => `${createHash('sha256').update(id).digest('hex')}.json`

/** 每个会话独立落盘，其他会话的故障不影响本项。 */
export function recoveryJournal(home, warn) {
  const directory = join(home, 'keep-working-recovery')
  const pathOf = (id) => join(directory, fileName(id))
  return {
    has(id) {
      try {
        readFileSync(pathOf(id))
        return true
      } catch (error) {
        if (error.code === 'ENOENT') return false
        throw error
      }
    },
    list(onReadError) {
      let names
      try {
        names = readdirSync(directory)
      } catch (error) {
        if (error.code === 'ENOENT') return []
        throw error
      }
      const entries = []
      for (const name of names) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
        let text
        try {
          text = readFileSync(join(directory, name), 'utf8')
        } catch (error) {
          if (error.code !== 'ENOENT') onReadError?.(error)
          continue
        }
        try {
          const entry = JSON.parse(text)
          if (typeof entry.id !== 'string' || fileName(entry.id) !== name ||
              !Number.isSafeInteger(entry.seq) || entry.seq < 0 || !Number.isSafeInteger(entry.turn) ||
              !Number.isFinite(entry.dueAt) || (entry.messageId !== undefined && typeof entry.messageId !== 'string')) {
            throw new Error('补发记录无效')
          }
          entries.push(entry)
        } catch (error) {
          if (error.code !== 'ENOENT') warn(`读取补发记录失败: ${error.message}`)
        }
      }
      return entries
    },
    put(entry) {
      mkdirSync(directory, { recursive: true })
      const path = pathOf(entry.id)
      const temporary = `${path}.${randomUUID()}.tmp`
      try {
        writeFileSync(temporary, JSON.stringify(entry), { flag: 'wx' })
        renameSync(temporary, path)
      } catch (error) {
        try { rmSync(temporary, { force: true }) } catch {}
        throw error
      }
    },
    remove(id) {
      rmSync(pathOf(id), { force: true })
    },
  }
}
