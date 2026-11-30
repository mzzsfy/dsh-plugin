/**
 * 取消原因归一:把"人的决定"与"宿主级中断"分开。
 *
 * 宿主 `turn/end` 的取消记为 `{ kind: 'aborted', reason: { kind } }`。`user` 是用户
 * 按停止键,`parent` 是父 agent 收手;这两类保留队列等人工处理。`disposed`(宿主
 * 重启/会话销毁)、`hook`(账号态失效)与 `legacy`(旧格式日志导入合成)不是人的
 * 决定,值得在重启或重新登录后补一次。识别不出的取消(缺 `reason`、宿主新增 kind)
 * 一律按人的决定处理:宁可等人,不替人拉起。
 */

const HOST_CANCEL_CAUSES = new Set(['disposed', 'legacy', 'hook'])

/** 是否为宿主级取消(非用户主动停止)。 */
export function isHostCancel(reason) {
  return reason?.kind === 'aborted' && HOST_CANCEL_CAUSES.has(reason.reason?.kind)
}
