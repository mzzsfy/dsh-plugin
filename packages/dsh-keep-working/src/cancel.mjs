/**
 * 取消原因归一:把"人的决定"与"宿主级中断"分开。
 *
 * 宿主 `turn/end` 的取消记为 `{ kind: 'aborted', reason: { kind } }`。只有 `user`
 * 是用户按停止键:那是唯一的"用户主动停",目标原样保留、等人工处理。其余包括
 * `parent`(父 agent 收手、子 agent 释放)、`disposed`(宿主重启/会话销毁)、`hook`
 * (账号态失效)与 `legacy`(旧格式日志导入合成)都不是人的决定,重启或重新登录后
 * 照样要补。识别不出的取消(缺 `reason`、宿主新增 kind)也按非人工处理:目标还在
 * 就该继续,用户真要收手会去暂停或清除目标。
 */

const USER_CANCEL_CAUSES = new Set(['user'])

/** 是否为宿主级取消(非用户主动停止)。 */
export function isHostCancel(reason) {
  return reason?.kind === 'aborted' && !USER_CANCEL_CAUSES.has(reason.reason?.kind)
}
