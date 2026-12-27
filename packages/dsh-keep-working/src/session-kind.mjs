// 子 agent 会话判定:origin 权威;无 origin 的旧记录按 parentSession +
// delegationDepth(普通 fork 的 depth 为 0,不算)
export function isDerivedSessionHeader(header) {
  if (!header) return false
  if (header.origin !== undefined) return header.origin === 'subagent'
  return typeof header.parentSession === 'string' && header.parentSession.trim() !== '' &&
    Number.isSafeInteger(header.delegationDepth) && header.delegationDepth >= 1
}
