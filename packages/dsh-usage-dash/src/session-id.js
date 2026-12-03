// 会话 id 两种形态并存:宿主运行时与磁盘档案用带前缀的完整 id,持久层快照可能只给裸 uuid。
// 不归一就让游标永不命中(每次 boot 全量回扫)、同一会话在索引里写两条(计数虚高),
// 故所有入口(实时事件、回扫、补扫、游标、索引列)统一到带前缀形态。
// 只认 uuid 形态的裸 id:历史数据里还有非 uuid 的会话键,补前缀会改坏它们。
const SESSION_ID_PREFIX = 'session-'
const BARE_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function normalizeSessionId(id) {
  if (typeof id !== 'string' || id === '') return id
  if (id.startsWith(SESSION_ID_PREFIX)) return id
  return BARE_UUID_PATTERN.test(id) ? `${SESSION_ID_PREFIX}${id}` : id
}