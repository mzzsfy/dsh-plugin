// runs-record:运行记录行校验(导入/迁移时的统一口径,不依赖任何存储后端)。
// 校验语义:必须是数组;每行对象、runId 与 jobId 非空字符串;runId 不重复。

export function isValidRunRecord(row) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return false
  if (typeof row.runId !== 'string' || row.runId === '') return false
  if (typeof row.jobId !== 'string' || row.jobId === '') return false
  return true
}

// 校验整份导入:返回 { ok, errors, rows };errors 逐条描述行号与原因(导入被拒时供调用方报告)
export function validateRunRows(parsed) {
  if (!Array.isArray(parsed)) {
    return { ok: false, errors: ['导入内容不是数组'], rows: [] }
  }
  const errors = []
  const seen = new Set()
  for (let i = 0; i < parsed.length; i++) {
    const row = parsed[i]
    if (!isValidRunRecord(row)) {
      errors.push('第 ' + (i + 1) + ' 行不是合法运行记录(缺 runId 或 jobId)')
      continue
    }
    if (seen.has(row.runId)) {
      errors.push('第 ' + (i + 1) + ' 行 runId 重复:' + row.runId)
      continue
    }
    seen.add(row.runId)
  }
  return { ok: errors.length === 0, errors, rows: parsed }
}

// 校验一段 JSON 文本(不落盘):非法 JSON 与结构错误都归入 errors
export function validateRunRowsText(text) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { ok: false, errors: ['导入内容不是合法 JSON:' + String(error && error.message ? error.message : error)], rows: [] }
  }
  return validateRunRows(parsed)
}
