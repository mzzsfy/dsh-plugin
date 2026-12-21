// 只在模拟宿主派生的 Node 样本内运行。外壳可能已经退出，按创建测试的 worker 判活。
const owner = Number(process.env.DSH_RD_TEST_OWNER)
const { existsSync } = require('node:fs')
const stopFile = process.env.DSH_RD_TEST_STOP
if (Number.isSafeInteger(owner) && owner > 0) {
  const checkOwner = () => {
    if (stopFile && existsSync(stopFile)) process.exit(1)
    try {
      process.kill(owner, 0)
    } catch (error) {
      if (error.code === 'ESRCH') process.exit(1)
    }
  }
  checkOwner()
  setInterval(checkOwner, 500).unref()
  // PID 可能复用，或者外壳在停止瞬间又拉起了子命令。样本不能无限常驻。
  setTimeout(() => process.exit(1), 2 * 60 * 1000).unref()
}
