// 只有显式调用真机测试脚本才启用本机容器；远程测试还需要单独授权。
import { spawnSync } from 'node:child_process'

const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', 'test/containers.test.mjs', 'test/targets.test.mjs'], {
  stdio: 'inherit',
  env: { ...process.env, DSH_TEST_WSLC_CONTAINERS: '1' },
})
if (result.error) throw result.error
process.exitCode = result.status ?? 1
