// 火山方舟套餐额度:数据面卡片地址决定套餐,控制面 OpenAPI 需要 AK/SK 签名。
import { createHash, createHmac } from 'node:crypto'

const OPENAPI_HOST = 'open.volcengineapi.com'
const API_VERSION = '2024-01-01'
const DEFAULT_REGION = 'cn-beijing'
const SERVICE = 'ark'
const CONTENT_TYPE = 'application/json; charset=utf-8'
const SIGNED_HEADERS = 'host;x-date;x-content-sha256;content-type'

function urlPath(baseUrl) {
  try {
    return new URL(baseUrl).pathname.toLowerCase()
  } catch {
    return ''
  }
}

function volcenginePlan(baseUrl) {
  const path = urlPath(baseUrl)
  const under = (prefix) => path === prefix || path.startsWith(prefix + '/')
  if (under('/api/plan')) return 'agent'
  if (under('/api/coding')) return 'coding'
  return null
}

function volcengineRegion(baseUrl) {
  try {
    const labels = new URL(baseUrl).hostname.toLowerCase().split('.')
    return labels.find((label) => label.startsWith('cn-') || label.startsWith('ap-')) || DEFAULT_REGION
  } catch {
    return DEFAULT_REGION
  }
}

function encodeRFC3986(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => {
    return '%' + char.charCodeAt(0).toString(16).toUpperCase()
  })
}

function volcengineCanonicalQuery(action, region) {
  return [
    ['Action', action],
    ['Region', region],
    ['Version', API_VERSION],
  ]
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map(([key, value]) => encodeRFC3986(key) + '=' + encodeRFC3986(value))
    .join('&')
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

function hmacSha256(key, value) {
  return createHmac('sha256', key).update(value).digest()
}

function formatXDate(now) {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
}

// 火山 OpenAPI 的 canonical headers 固定顺序,算法名、scope 结尾与密钥派生均不同于标准 SigV4。
function volcengineSign({ accessKeyId, secretAccessKey, region, canonicalQuery, body = '', now = new Date() }) {
  const xDate = formatXDate(now)
  const shortDate = xDate.slice(0, 8)
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')
  const xContentSha256 = sha256Hex(payload)
  const canonicalHeaders = [
    'host:' + OPENAPI_HOST,
    'x-date:' + xDate,
    'x-content-sha256:' + xContentSha256,
    'content-type:' + CONTENT_TYPE,
  ].join('\n') + '\n'
  const canonicalRequest = [
    'POST',
    '/',
    canonicalQuery,
    canonicalHeaders,
    SIGNED_HEADERS,
    xContentSha256,
  ].join('\n')
  const credentialScope = shortDate + '/' + region + '/' + SERVICE + '/request'
  const stringToSign = [
    'HMAC-SHA256',
    xDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n')
  const dateKey = hmacSha256(secretAccessKey, shortDate)
  const regionKey = hmacSha256(dateKey, region)
  const serviceKey = hmacSha256(regionKey, SERVICE)
  const signingKey = hmacSha256(serviceKey, 'request')
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex')
  return {
    authorization: 'HMAC-SHA256 Credential=' + accessKeyId + '/' + credentialScope
      + ', SignedHeaders=' + SIGNED_HEADERS + ', Signature=' + signature,
    xDate,
    xContentSha256,
  }
}

function buildVolcengineRequest({ baseUrl, accessKeyId, secretAccessKey, now = new Date() }) {
  const plan = volcenginePlan(baseUrl)
  if (plan === null) throw new Error('火山方舟 API 基础地址需包含 /api/plan 或 /api/coding 路径')
  if (typeof accessKeyId !== 'string' || accessKeyId.trim().length === 0) throw new Error('未配置火山方舟 AccessKey ID')
  if (typeof secretAccessKey !== 'string' || secretAccessKey.trim().length === 0) throw new Error('未配置火山方舟 AccessKey Secret')
  const region = volcengineRegion(baseUrl)
  const action = plan === 'agent' ? 'GetAFPUsage' : 'GetCodingPlanUsage'
  const canonicalQuery = volcengineCanonicalQuery(action, region)
  const signed = volcengineSign({
    accessKeyId: accessKeyId.trim(),
    secretAccessKey: secretAccessKey.trim(),
    region,
    canonicalQuery,
    body: '',
    now,
  })
  return {
    plan,
    action,
    url: 'https://' + OPENAPI_HOST + '/?' + canonicalQuery,
    method: 'POST',
    headers: {
      Authorization: signed.authorization,
      'X-Date': signed.xDate,
      'X-Content-Sha256': signed.xContentSha256,
      'Content-Type': CONTENT_TYPE,
    },
  }
}

export {
  volcenginePlan,
  volcengineRegion,
  volcengineCanonicalQuery,
  volcengineSign,
  buildVolcengineRequest,
}
