// 用量存储的写前日志:每次表/游标变更先追加一行 JSON,进程崩溃后重放。
// 日志条目语义按「幂等」设计:桶行写绝对行,会话行合并集合,游标整值替换;
// 同一批条目重复重放结果不变。数据文件全部落盘后才轮转日志。
//
// 文件格式($DSH_HOME/usage-dash/journal.jsonl):
//   {"seq":1,"ops":[...],"live":{"sid":"...","seq":12}}
//   {"seq":2,"ops":[...],"seen":["session-..."],"cursor":{...}}
//
// 尾部半写行视为未提交(崩溃中断),加载时丢弃并重写为完整前缀,避免后续追加接在坏行后。

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'

export const JOURNAL_FILE_NAME = 'journal.jsonl'

/**
 * 追加型变更日志。
 */
export class MutationJournal {
  /**
   * @param path - 日志文件绝对路径。
   */
  constructor(path) {
    this.path = path
    this.fd = undefined
    this.entries = []
    this.lastSeq = 0
  }

  /** 读取磁盘上的全部完整条目;半写/损坏的尾部被截断修复,后续追加不再受影响。 */
  load() {
    this.entries = []
    this.lastSeq = 0
    if (!existsSync(this.path)) return this.entries
    const text = readFileSync(this.path, 'utf8')
    if (text === '') return this.entries
    const endsWithNewline = text.endsWith('\n')
    const lines = text.split('\n')
    const parts = endsWithNewline ? lines.slice(0, -1) : lines
    let valid = 0
    for (const line of parts) {
      if (line === '') break
      let entry
      try {
        entry = JSON.parse(line)
      } catch {
        break
      }
      if (
        entry === null || typeof entry !== 'object'
        || typeof entry.seq !== 'number' || !Number.isFinite(entry.seq) || entry.seq <= this.lastSeq
        || !Array.isArray(entry.ops)
      ) break
      this.entries.push(entry)
      this.lastSeq = entry.seq
      valid += 1
    }
    // 最后一行无换行符时下一条追加会与它拼成坏行,同样需要修复
    if (valid < parts.length || (!endsWithNewline && valid === parts.length)) {
      this.#rewrite(this.entries)
    }
    return this.entries
  }

  /**
   * 追加一个变更批次。
   * @param entry - 不含 seq 的条目。
   * @returns 分配的序号。
   */
  append(entry) {
    this.lastSeq += 1
    const record = { seq: this.lastSeq, ...entry }
    this.#write(`${JSON.stringify(record)}\n`)
    this.entries.push(record)
    return record.seq
  }

  #write(text) {
    if (this.fd === undefined) {
      mkdirSync(dirname(this.path), { recursive: true })
      this.fd = openSync(this.path, 'a', 0o600)
    }
    const buffer = Buffer.from(text, 'utf8')
    let written = 0
    while (written < buffer.length) {
      written += writeSync(this.fd, buffer, written, buffer.length - written)
    }
  }

  #rewrite(entries) {
    this.close()
    if (entries.length === 0) {
      rmSync(this.path, { force: true })
      return
    }
    const tmp = `${this.path}.${process.pid}.tmp`
    const text = entries.map((entry) => `${JSON.stringify(entry)}\n`).join('')
    const fd = openSync(tmp, 'w', 0o600)
    try {
      const buffer = Buffer.from(text, 'utf8')
      let written = 0
      while (written < buffer.length) written += writeSync(fd, buffer, written, buffer.length - written)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, this.path)
  }

  close() {
    if (this.fd === undefined) return
    closeSync(this.fd)
    this.fd = undefined
  }

  /**
   * 丢弃已由数据文件承载的条目。
   * @param upto - 已落盘的数据文件覆盖到的最大序号。
   * @param cursorUpto - 已落盘的游标文件覆盖到的最大序号;带游标效果的条目须不超过它才可丢弃。
   */
  rotate(upto, cursorUpto) {
    // 只删连续前缀:中间某条因游标未落盘要保留时,它后面的数据条目也不能删,
    // 否则重启会先重放旧绝对行,再覆盖掉数据文件里更新的值
    let cut = 0
    while (cut < this.entries.length) {
      const entry = this.entries[cut]
      if (entry.seq > upto || (hasCursorEffect(entry) && entry.seq > cursorUpto)) break
      cut += 1
    }
    if (cut === 0) return
    const remaining = this.entries.slice(cut)
    this.close()
    this.entries = remaining
    this.#rewrite(remaining)
  }
}

/** 条目是否携带游标变更(重放时需同时恢复游标文件)。 */
export function hasCursorEffect(entry) {
  return entry.live !== undefined || entry.seen !== undefined || entry.cursor !== undefined
}
