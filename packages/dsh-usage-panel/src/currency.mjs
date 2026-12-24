// 币种归一:序列键、通知状态与展示必须使用同一口径,否则上游大小写/空白差异会裂成多份。
export function normalizeCurrency(value, fallback = 'USD') {
  const text = typeof value === 'string' ? value.trim() : ''
  return text.length > 0 ? text.toUpperCase() : fallback
}
