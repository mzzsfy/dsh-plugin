// 浏览器子进程环境:聚合器把单元 HOME/USERPROFILE 重定向到一次性目录, branded Chrome 据此
// 判定用户数据目录形态, 会把 playwright 传入的显式 --user-data-dir 当作默认目录而拒绝启动
// DevTools(报 browserType.launch: Target page, context or browser has been closed);
// 启动时一律还原真实用户目录, 测试数据隔离由 DSH_HOME 与各数据目录环境承担。
export function browserEnv() {
  const realHome = process.env.DSH_REAL_HOME
  return realHome ? {...process.env, HOME: realHome, USERPROFILE: realHome} : {...process.env}
}
