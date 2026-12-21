import { test } from 'node:test'
import assert from 'node:assert/strict'

import { parseFailureFacts } from '../src/failure.mjs'

test('parseFailureFacts 只接受可解释的失败载荷', () => {
  assert.deepEqual(parseFailureFacts({ code: 'UPSTREAM', message: 'boom', status: 502 }), {
    code: 'UPSTREAM',
    message: 'boom',
    status: 502,
  })
  assert.deepEqual(parseFailureFacts({ message: '只有描述' }), { code: 'UNKNOWN', message: '只有描述' })
  assert.equal(parseFailureFacts(undefined), undefined)
  assert.equal(parseFailureFacts(null), undefined)
  assert.equal(parseFailureFacts('boom'), undefined)
  assert.equal(parseFailureFacts({}), undefined)
  assert.equal(parseFailureFacts([]), undefined)
  assert.equal(parseFailureFacts({ code: 401, message: [], status: '401' }), undefined)
  assert.equal(parseFailureFacts({ code: ' ', message: '\t', status: NaN }), undefined)
})

test('parseFailureFacts 只取嵌套错误,不混入外层的状态和描述', () => {
  const payload = {
    code: 'UPSTREAM', message: 'the request failed', status: 502,
    error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context length exceeded' },
  }
  assert.deepEqual(parseFailureFacts(payload), {
    code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context length exceeded',
  })
})

test('parseFailureFacts 非对象或数组形式的 error 不遮蔽外层事实', () => {
  for (const error of [null, 'unauthorized', []]) {
    assert.deepEqual(parseFailureFacts({ error, code: 'AUTH', message: 'invalid api key', status: 401 }), {
      code: 'AUTH', message: 'invalid api key', status: 401,
    })
  }
})

test('parseFailureFacts 缺少描述时优先使用错误码,其次使用 HTTP 状态', () => {
  assert.deepEqual(parseFailureFacts({ code: 'INVALID_ARGS', message: ' ', status: 400 }), {
    code: 'INVALID_ARGS', message: 'INVALID_ARGS', status: 400,
  })
  assert.deepEqual(parseFailureFacts({ code: ' ', status: 503 }), {
    code: 'UNKNOWN', message: 'HTTP 503', status: 503,
  })
})
