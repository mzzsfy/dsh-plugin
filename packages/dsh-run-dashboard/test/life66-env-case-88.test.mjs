import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mergeEnv } from '../src/lib/targets.mjs'

const layers = {
  base: Object.freeze({ Sample: 'base', SAMPLE: 'base2', Path: 'host', untouched: 'keep' }),
  sdk: { binDir: 'sdkbin', env: { sample: 'sdk', PATH: 'sdkpath' } },
  overrides: { sAmPlE: 'config', path: 'custom' },
}

test('ACC-LIFE-66 Windows 本地环境合并删除每一层同名旧拼写，只保留最后一种拼法', () => {
  assert.deepEqual(mergeEnv({ ...layers, platform: 'windows' }), {
    sAmPlE: 'config', path: 'sdkbin;custom', untouched: 'keep',
  })
})

test('ACC-LIFE-66 POSIX 字节精确匹配，大小写、Unicode 组合形式不同的键分别保留', () => {
  const env = mergeEnv({ ...layers, platform: 'posix', overrides: { ...layers.overrides, SAMPLE: 'same', 'é': 'combined', 'e\u0301': 'split' } })
  assert.deepEqual(env, {
    Sample: 'base', SAMPLE: 'same', sample: 'sdk', sAmPlE: 'config', untouched: 'keep',
    Path: 'host', PATH: 'sdkbin:sdkpath', path: 'custom', 'é': 'combined', 'e\u0301': 'split',
  })
})
