// 火山方舟控制面签名:计划/区域识别、canonical query 与 V4 变体签名结构。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { __test } from '../src/index.js'

const {
  volcenginePlan,
  volcengineRegion,
  volcengineCanonicalQuery,
  volcengineSign,
  buildVolcengineRequest,
} = __test

test('火山方舟:卡片地址路径区分 Agent Plan 与 Coding Plan', () => {
  for (const url of [
    'https://ark.cn-beijing.volces.com/api/plan',
    'https://ark.cn-beijing.volces.com/api/plan/v3',
    'https://ark.cn-beijing.volces.com/api/plan/',
  ]) {
    assert.equal(volcenginePlan(url), 'agent', url)
  }
  for (const url of [
    'https://ark.cn-beijing.volces.com/api/coding',
    'https://ark.cn-shanghai.volces.com/api/coding/v3',
    'https://ark.cn-beijing.volces.com/api/coding/',
  ]) {
    assert.equal(volcenginePlan(url), 'coding', url)
  }
  assert.equal(volcenginePlan('https://ark.cn-beijing.volces.com/api/v3'), null)
})

test('火山方舟:区域从数据面域名派生,无法识别回落默认区域', () => {
  assert.equal(volcengineRegion('https://ark.cn-beijing.volces.com/api/coding'), 'cn-beijing')
  assert.equal(volcengineRegion('https://ark.cn-shanghai.volces.com/api/coding/v3'), 'cn-shanghai')
  assert.equal(volcengineRegion('https://example.com/api/coding'), 'cn-beijing')
})

test('火山方舟:canonical query 按 key 排序', () => {
  assert.equal(
    volcengineCanonicalQuery('GetAFPUsage', 'cn-beijing'),
    'Action=GetAFPUsage&Region=cn-beijing&Version=2024-01-01',
  )
})

test('火山方舟:签名头结构、空 body 哈希与确定性', () => {
  const region = 'cn-beijing'
  const query = volcengineCanonicalQuery('GetAFPUsage', region)
  const now = new Date('2024-06-21T00:00:00Z')
  const signed = volcengineSign({
    accessKeyId: 'AKLTtest',
    secretAccessKey: 'secretkey',
    region,
    canonicalQuery: query,
    body: '',
    now,
  })
  assert.equal(signed.xDate, '20240621T000000Z')
  assert.equal(
    signed.xContentSha256,
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  )
  assert.match(
    signed.authorization,
    /^HMAC-SHA256 Credential=AKLTtest\/20240621\/cn-beijing\/ark\/request, SignedHeaders=host;x-date;x-content-sha256;content-type, Signature=4ceb5e7c3c834fe8604cccf04eeec5ab09045d2e5a36723921f8cea691b0a186$/,
  )
  const repeated = volcengineSign({
    accessKeyId: 'AKLTtest',
    secretAccessKey: 'secretkey',
    region,
    canonicalQuery: query,
    body: '',
    now,
  })
  assert.equal(repeated.authorization, signed.authorization)
  assert.equal(repeated.xDate, signed.xDate)
  assert.equal(repeated.xContentSha256, signed.xContentSha256)
})

test('火山方舟:Agent Plan 请求构造选择 GetAFPUsage 并复用签名', () => {
  const request = buildVolcengineRequest({
    baseUrl: 'https://ark.cn-shanghai.volces.com/api/plan',
    accessKeyId: 'AKLTtest',
    secretAccessKey: 'secretkey',
    now: new Date('2024-06-21T00:00:00Z'),
  })
  assert.equal(request.plan, 'agent')
  assert.equal(request.action, 'GetAFPUsage')
  assert.equal(request.method, 'POST')
  assert.equal(
    request.url,
    'https://open.volcengineapi.com/?Action=GetAFPUsage&Region=cn-shanghai&Version=2024-01-01',
  )
  assert.equal(request.headers['Content-Type'], 'application/json; charset=utf-8')
  assert.match(request.headers.Authorization, /Credential=AKLTtest\/20240621\/cn-shanghai\/ark\/request/)
})
