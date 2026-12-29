import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, openSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'

const DAY = 24 * 60 * 60 * 1000
const MAX_TIMEOUT = 2 ** 31 - 1
const MAX_SESSIONS = 32
const DEFAULTS = { sessionDays: 30, autoTrust: false, maxHosts: 100 }
const WINDOW_MS = 60 * 1000
const PER_SOURCE = 5
const GLOBAL_LIMIT = 20
const SALT_BYTES = 16
const KEY_BYTES = 32
const TOKEN_BYTES = 32
const TOKEN_LENGTH = Math.ceil(TOKEN_BYTES * 8 / 6)
const scryptAsync = promisify(scrypt)
const KDF = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }
const digest = token => createHash('sha256').update(token).digest('hex')
const failure = (status, message) => Object.assign(new Error(message), { status })
const unavailable = () => failure(503, '账号存储不可用，请联系本机管理员')
const unauthorized = () => failure(401, '请重新登录')

export function usernameOf(value) {
  const name = typeof value === 'string' ? value.trim() : ''
  if (!name || [...name].length > 64 || /[\p{Cc}\p{Cs}]/u.test(name)) throw failure(400, '用户名无效')
  return name
}

function validPassword(value) {
  if (typeof value !== 'string' || value.length > 2 * 128 || !value.isWellFormed()) return false
  const length = [...value].length
  return length >= 12 && length <= 128
}

export function checkNewPassword(password) {
  // 浏览器的密码框会移除回车和换行，不能创建无法原样输入的口令。
  if (!validPassword(password) || /[\r\n]/.test(password)) {
    throw failure(400, '密码须为 12 至 128 个字符，不能包含回车或换行')
  }
}

function checkPolicy({ sessionDays, autoTrust, maxHosts }) {
  if (sessionDays !== undefined && (!Number.isInteger(sessionDays) || sessionDays < 1 || sessionDays > 180)) {
    throw failure(400, '会话有效期须为 1 至 180 天')
  }
  if (maxHosts !== undefined && (!Number.isInteger(maxHosts) || maxHosts < 1 || maxHosts > 4096)) {
    throw failure(400, '入口容量须为 1 至 4096 的整数')
  }
  if (autoTrust !== undefined && typeof autoTrust !== 'boolean') throw failure(400, '自动登记开关无效')
}

function storedPolicy({ days, trust, capacity }) {
  if (trust !== 0 && trust !== 1) throw unavailable()
  const policy = { sessionDays: days, autoTrust: trust === 1, maxHosts: capacity }
  try { checkPolicy(policy) } catch { throw unavailable() }
  return policy
}

async function derive(password, salt) {
  try { return await scryptAsync(password, salt, KEY_BYTES, KDF) } catch { throw failure(503, '口令处理暂时不可用') }
}

async function credentials(username, password) {
  const name = usernameOf(username)
  checkNewPassword(password)
  const salt = randomBytes(SALT_BYTES)
  return { name, salt, verifier: await derive(password, salt) }
}

function audienceOf(value) {
  if (typeof value !== 'string' || !value || value.length > 512 || /[\p{Cc}\p{Cs}]/u.test(value)) {
    throw failure(400, '访问入口无效')
  }
  return value
}

function limiter(now) {
  let attempts = []
  return source => {
    const time = now()
    attempts = attempts.filter(item => item.until > time)
    if (attempts.length >= GLOBAL_LIMIT || attempts.filter(item => item.source === source).length >= PER_SOURCE) {
      throw failure(429, '尝试过于频繁，请稍后再试')
    }
    // 先占用配额再异步派生，防止并行登录跳过失败上限。
    const item = { source, until: time + WINDOW_MS }
    attempts.push(item)
    return () => { attempts = attempts.filter(attempt => attempt !== item) }
  }
}

function openStore(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, 'accounts.sqlite')
  const marker = join(directory, 'accounts.initialized')
  const file = lstatSync(path, { throwIfNoEntry: false })
  const mark = lstatSync(marker, { throwIfNoEntry: false })
  if (!file && !mark) {
    // 先独占留下标记：建库中断或数据库丢失都不能再次进入首注。
    writeFileSync(marker, '1', { flag: 'wx', mode: 0o600 })
    closeSync(openSync(path, 'wx', 0o600))
  } else if (!file?.isFile() || !mark?.isFile() || !file.size) {
    throw unavailable()
  }
  const db = new DatabaseSync(path, { timeout: 1000 })
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL')
    if (!file) {
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE admin (
          id INTEGER PRIMARY KEY CHECK(id=1), username TEXT, salt BLOB, verifier BLOB,
          initialized INTEGER NOT NULL DEFAULT 0 CHECK(initialized IN (0,1)),
          days INTEGER NOT NULL, trust INTEGER NOT NULL, capacity INTEGER NOT NULL,
          CHECK ((initialized=0 AND username IS NULL AND salt IS NULL AND verifier IS NULL) OR
                 (initialized=1 AND username IS NOT NULL AND salt IS NOT NULL AND verifier IS NOT NULL))
        ) STRICT;
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, audience TEXT NOT NULL,
          label TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL
        ) STRICT;`)
      db.prepare('INSERT INTO admin (id, days, trust, capacity) VALUES (1, ?, ?, ?)')
        .run(DEFAULTS.sessionDays, Number(DEFAULTS.autoTrust), DEFAULTS.maxHosts)
      db.exec('COMMIT')
    }
    if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw unavailable()
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function openAccounts({ directory, onRevoke = () => {}, onFault = () => {}, now = Date.now }) {
  let db
  let settingUp = false
  const reserve = limiter(now)
  const active = new Map()

  function notify(ids) {
    let failed = false
    for (const id of ids) {
      clearTimeout(active.get(id))
      active.delete(id)
      try { onRevoke(id) } catch { failed = true }
    }
    if (failed) fault()
  }

  function close() {
    const store = db
    db = undefined
    try { store?.close() } catch { throw unavailable() } finally { notify([...active.keys()]) }
  }

  function fault() {
    if (db) {
      try { close() } catch { /* 仍需通知宿主关闭入口。 */ }
      try { onFault() } catch { /* 不暴露宿主内部错误。 */ }
    }
    throw unavailable()
  }

  function access(operation) {
    if (!db) throw unavailable()
    try { return operation() } catch (error) {
      if (error.status && error.status < 500) throw error
      fault()
    }
  }

  function write(operation) {
    return access(() => {
      db.exec('BEGIN IMMEDIATE')
      try {
        const result = operation()
        db.exec('COMMIT')
        return result
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    })
  }

  // 计时器只负责主动收回空闲连接，准入时仍独立校验绝对截止时间。
  function track(session, checkedAt) {
    const { id, expiresAt } = session
    const wake = (at = now()) => {
      const delay = expiresAt - at
      if (delay > 0) {
        active.set(id, setTimeout(wake, Math.min(delay, MAX_TIMEOUT)).unref())
      } else {
        try { revoke({ id }) } catch { /* 存储异常已关闭实例，不能从计时器抛出。 */ }
      }
    }
    if (!active.has(id)) wake(checkedAt)
    return session
  }

  function admin() {
    const row = db.prepare('SELECT username, salt, verifier, initialized, days, trust, capacity FROM admin WHERE id=1').get()
    if (!row) throw unavailable()
    if (row.initialized === 1) {
      if (row.salt?.length !== SALT_BYTES || row.verifier?.length !== KEY_BYTES) throw unavailable()
      try { if (usernameOf(row.username) !== row.username) throw unavailable() } catch { throw unavailable() }
    } else if (row.initialized !== 0 || row.username !== null || row.salt !== null || row.verifier !== null ||
        db.prepare('SELECT id FROM sessions LIMIT 1').get()) throw unavailable()
    return { ...row, policy: storedPolicy(row) }
  }

  function policy() {
    return access(admin).policy
  }

  function issue({ audience, label }, days) {
    const id = randomUUID()
    const token = randomBytes(TOKEN_BYTES).toString('base64url')
    const created = now()
    const expiresAt = created + days * DAY
    const device = typeof label === 'string' ? label.replace(/[\p{Cc}\p{Cs}]/gu, '').slice(0, 128) : ''
    const removed = db.prepare(`DELETE FROM sessions WHERE expires<=? OR id IN (
      SELECT id FROM sessions WHERE expires>? ORDER BY created DESC, rowid DESC LIMIT -1 OFFSET ?
    ) RETURNING id`).all(created, created, MAX_SESSIONS - 1)
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, digest(token), audienceOf(audience), device, created, expiresAt)
    return { removed, session: { id, token, expiresAt } }
  }

  function signIn(input, authorize) {
    const { removed, session } = write(() => issue(input, authorize().days))
    notify(removed.map(row => row.id))
    return track(session)
  }

  const initialized = () => access(admin).initialized === 1
  async function setup(input) {
    const conflict = () => failure(409, '当前无法初始化，请重新获取账号状态')
    if (initialized() || settingUp) throw conflict()
    settingUp = true
    try {
      const { name, salt, verifier } = await credentials(input.username, input.password)
      return signIn(input, () => {
        const result = db.prepare('UPDATE admin SET username=?, salt=?, verifier=?, initialized=1 WHERE id=1 AND initialized=0')
          .run(name, salt, verifier)
        if (!result.changes) throw conflict()
        return admin()
      })
    } finally { settingUp = false }
  }

  async function authenticate({ username, password, ip, id }) {
    const row = access(admin)
    const release = reserve(ip || id || 'unknown')
    const denied = () => failure(401, '用户名或密码错误')
    if (!row.verifier || !validPassword(password)) throw denied()
    const candidate = await derive(password, row.salt)
    if (!timingSafeEqual(candidate, row.verifier) || typeof username !== 'string' || username.trim() !== row.username) {
      throw denied()
    }
    release()
    // await 期间可能已改密或重置，提交时必须再次确认当前凭据版本。
    return () => {
      const current = admin()
      if (current.username !== row.username || !timingSafeEqual(row.salt, current.salt)) throw denied()
      return current
    }
  }

  async function login(input) {
    const recheck = await authenticate(input)
    return signIn(input, recheck)
  }

  function lookup({ token, audience }) {
    return access(() => {
      if (typeof token !== 'string' || token.length !== TOKEN_LENGTH || typeof audience !== 'string') return
      const row = db.prepare('SELECT id, expires FROM sessions WHERE digest=? AND audience=?').get(digest(token), audience)
      if (!row) return
      if (!admin().initialized) throw unavailable()
      // 首次调度与本次读取使用同一时点，避免已通知撤销又返回同一行。
      const checkedAt = now()
      if (row.expires <= checkedAt) return revoke({ id: row.id })
      return track({ id: row.id, expiresAt: row.expires }, checkedAt)
    })
  }

  function requireSession(id) {
    if (typeof id !== 'string' || !db.prepare('SELECT id FROM sessions WHERE id=? AND expires>?').get(id, now())) {
      throw unauthorized()
    }
  }

  function settings({ id }) {
    return access(() => {
      const sessions = db.prepare(`SELECT id, label, created AS createdAt, expires AS expiresAt
        FROM sessions WHERE expires>? ORDER BY created DESC`).all(now()).map(row => ({ ...row }))
      if (!sessions.some(session => session.id === id)) throw unauthorized()
      const row = admin()
      return { username: row.username, ...row.policy, sessions }
    })
  }

  async function authorizeEdit({ id, currentPassword, ip }) {
    access(() => requireSession(id))
    const username = access(admin).username
    const recheck = await authenticate({ username, password: currentPassword, ip, id })
    return () => {
      requireSession(id)
      return recheck()
    }
  }

  async function configure(input) {
    const { sessionDays, autoTrust, maxHosts } = input
    checkPolicy(input)
    const recheck = await authorizeEdit(input)
    write(() => {
      const current = recheck()
      db.prepare('UPDATE admin SET days=?, trust=?, capacity=? WHERE id=1')
        .run(sessionDays ?? current.days, Number(autoTrust ?? current.trust), maxHosts ?? current.capacity)
    })
  }

  function revoke({ id }) {
    if (typeof id !== 'string' || !id) throw failure(400, '会话标识无效')
    const result = write(() => db.prepare('DELETE FROM sessions WHERE id=?').run(id))
    if (result.changes || active.has(id)) notify([id])
  }

  function replaceAccount({ name, salt, verifier }, recheck) {
    const removed = write(() => {
      recheck()
      db.prepare('UPDATE admin SET username=?, salt=?, verifier=? WHERE id=1').run(name, salt, verifier)
      return db.prepare('DELETE FROM sessions RETURNING id').all()
    })
    notify(removed.map(({ id }) => id))
  }

  async function change(input) {
    const { username, password, currentPassword } = input
    if (username === undefined && password === undefined) throw failure(400, '请输入新账号或新密码')
    const recheck = await authorizeEdit(input)
    const next = await credentials(username === undefined ? access(admin).username : username,
      password === undefined ? currentPassword : password)
    replaceAccount(next, recheck)
  }

  async function reset({ username, password }) {
    if (!initialized()) throw failure(409, '账号尚未初始化')
    replaceAccount(await credentials(username, password), admin)
  }

  try {
    db = openStore(directory)
    admin()
    db.prepare('SELECT id, label, digest, audience, created, expires FROM sessions LIMIT 1').get()
    db.prepare('DELETE FROM sessions WHERE expires<=?').run(now())
  } catch {
    close()
    throw unavailable()
  }
  return { initialized, setup, login, lookup, policy, settings, configure, revoke, change, reset, close }
}
