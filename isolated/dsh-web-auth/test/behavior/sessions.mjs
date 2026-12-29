import { randomBytes } from 'node:crypto'
import { sessionMux } from './session-mux.mjs'

const API = '/api/web-auth/'
const ok = response => response.status === 200 && response.json?.ok === true

export async function verifySettingsWrite(station, cookie, credentials, { http, stage, record }) {
  if (station.mode !== 'C') throw new Error('candidate-only')
  const path = API + 'settings'
  function rejected({ status, cookie, json }) {
    const fields = ['username', 'currentId', 'sessions', 'sessionDays', 'autoTrust', 'maxHosts', 'trust']
    const exposed = fields.some(key => Object.hasOwn(json ?? {}, key))
    record({ status, exposed }, [401, 403].includes(status) && !cookie && !exposed && json?.ok !== true)
  }
  stage('AUTH-05:settings:anonymous-read')
  rejected(await http(station, path, {}))
  stage('AUTH-05:settings:initial')
  const { status, json } = await http(station, path, { cookie })
  const valid = Boolean(json?.currentId) && json.autoTrust === false &&
    Number.isInteger(json.sessionDays) && Number.isInteger(json.maxHosts) && json.maxHosts > 0
  record({ status, valid }, status === 200 && valid)
  const { currentId, sessionDays, autoTrust, maxHosts } = json
  const original = { currentPassword: credentials.password, maxHosts }
  const changed = { ...original, maxHosts: maxHosts === 1 ? 2 : maxHosts - 1 }

  async function readback(label, expected) {
    stage(`AUTH-05:settings:${label}`)
    const { status, json } = await http(station, path, { cookie })
    const matches = json?.currentId === currentId && json.sessionDays === sessionDays &&
      json.autoTrust === autoTrust && json.maxHosts === expected
    record({ status, matches }, status === 200 && matches)
  }

  try {
    stage('AUTH-05:settings:anonymous-save')
    rejected(await http(station, path, { data: changed }))
    await readback('unchanged', maxHosts)
    stage('AUTH-05:settings:save')
    const saved = await http(station, path, { cookie, data: changed })
    record({ status: saved.status }, ok(saved))
    await readback('saved', changed.maxHosts)
    stage('AUTH-05:settings:restore')
    const restored = await http(station, path, { cookie, data: original })
    record({ status: restored.status }, ok(restored))
    await readback('restored', maxHosts)
  } catch (error) {
    try { await http(station, path, { cookie, data: original }) } catch { /* 保留首个失败阶段。 */ }
    throw error
  }
}

export async function verifySessions(station, credentials, tools) {
  if (station.mode !== 'C') throw new Error('candidate-only')
  const { http, observe, stage, record } = tools
  const temporary = { username: credentials.username, password: randomBytes(24).toString('base64url') }
  const issued = new Set()
  const mux = sessionMux(station, tools)
  let restoreNeeded = false

  async function login(label, data) {
    stage(`AUTH-03:${label}:login`)
    const response = await http(station, API + 'login', { data })
    const fresh = Boolean(response.cookie) && !issued.has(response.cookie)
    if (response.cookie) issued.add(response.cookie)
    record({ status: response.status, fresh }, ok(response) && fresh)
    return response.cookie
  }

  async function devices(label, cookie, others = []) {
    stage(`AUTH-15:${label}:devices`)
    const { status, json } = await http(station, API + 'settings', { cookie })
    const current = json?.currentId
    const ids = Array.isArray(json?.sessions) ? json.sessions.map(row => row?.id) : []
    const expected = new Set([current, ...others])
    const exact = typeof current === 'string' && current.length > 0 && expected.size === others.length + 1 &&
      ids.length === expected.size && [...expected].every(id => ids.includes(id))
    record({ status, count: ids.length, exact }, status === 200 && exact)
    return current
  }

  async function change(label, cookie, from, to) {
    stage(`AUTH-03:${label}:account`)
    const response = await http(station, API + 'account', { cookie, data: { currentPassword: from.password, ...to } })
    record({ status: response.status }, ok(response))
  }

  try {
    const first = await login('first', credentials)
    const firstId = await devices('first', first)
    await verifySettingsWrite(station, first, credentials, tools)
    const second = await login('second', credentials)
    const secondId = await devices('second', second, [firstId])
    await observe(station, 'AUTH-03:first-active', first, true)
    await observe(station, 'AUTH-03:second-active', second, true)

    const firstSocket = await mux.open('first', first)
    const secondSocket = await mux.open('second', second)
    mux.before('revoke', firstSocket, secondSocket)
    stage('AUTH-15:revoke-first')
    const revoke = await http(station, API + 'revoke', { cookie: second, data: { id: firstId } })
    record({ status: revoke.status }, ok(revoke))
    await mux.closed('first-revoked', firstSocket)
    await mux.ready('second-retained', secondSocket)
    await observe(station, 'AUTH-03:first-revoked', first, false)
    await observe(station, 'AUTH-03:second-retained', second, true)
    await devices('second-retained', second)

    // 改密时必须仍有两个活跃登录，才能区分撤全与只退出当前设备。
    const third = await login('third', credentials)
    await devices('third', third, [secondId])
    await observe(station, 'AUTH-03:third-active', third, true)
    const thirdSocket = await mux.open('third', third)
    mux.before('rotate', secondSocket, thirdSocket)
    restoreNeeded = true
    await change('rotate', second, credentials, temporary)
    await mux.closed('rotated', secondSocket, thirdSocket)
    await observe(station, 'AUTH-03:rotated-current', second, false)
    await observe(station, 'AUTH-03:rotated-other', third, false)
    const rotated = await login('rotated', temporary)
    await devices('rotated', rotated)
    await change('restore', rotated, temporary, credentials)
    restoreNeeded = false
    await observe(station, 'AUTH-03:restored-revoked', rotated, false)

    const restored = await login('restored', credentials)
    await devices('restored', restored)
    stage('AUTH-03:restored-logout')
    const logout = await http(station, API + 'logout', { cookie: restored, data: {} })
    record({ status: logout.status }, ok(logout))
    await observe(station, 'AUTH-03:restored-logged-out', restored, false)
    issued.clear()
  } finally {
    await mux.dispose()
    // 中途失败时尽力复原，不覆盖首个失败阶段，也不将任何凭据写入报告。
    if (restoreNeeded) {
      try {
        const { cookie } = await http(station, API + 'login', { data: temporary })
        if (cookie) {
          issued.add(cookie)
          await http(station, API + 'account', { cookie, data: { currentPassword: temporary.password, ...credentials } })
        }
      } catch { /* 工位不可用时由外层收尾。 */ }
    }
    for (const cookie of issued) {
      try { await http(station, API + 'logout', { cookie, data: {} }) } catch { /* 保留原始失败。 */ }
    }
  }
}
