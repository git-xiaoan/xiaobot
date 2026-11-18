/**
 * 控制台帮助文本
 *
 * 所有指令以 `/` 开头（与插件命令前缀一致）。
 * 控制台不认识的名字会退化为消息发给插件，所以 `/echo hi` 依然可用。
 */
export const HELP_TEXT = `可用指令（以 / 开头；不认识的指令会作为消息发给插件）

  会话
    /ctx                        查看当前会话
    /cd private <user_id>       切换到私聊
    /cd group <group_id>        切换到群聊
    /cd channel <guild> <chan>  切换到频道
    /as <user_id>               切换「发送者」身份（默认 20001）

  消息
    <任意文本>                   发送文本消息到当前会话
    /say <文本>                  同上，显式写法
    /at <user_id|all> <文本>     发送「@某人 + 文本」消息
    /reply <message_id> <文本>   发送引用回复
    /recall [message_id]        撤回消息（默认撤回上一条）

    正文里可用 [路径] 插入媒体：图片 / 语音 / 音频 / 视频按扩展名或文件头自动识别
      /say 你好，[temp/cache/a.png]，这是我的照片
      /say 语音在 [temp/cache/b.mp3] 里，你听听

  通知（会自动同步模拟世界状态）
    /ev notice friend_add <user_id>
    /ev notice friend_decrease <user_id>
    /ev notice friend_recall <message_id>
    /ev notice group_increase <user_id> [operator_id]
    /ev notice group_decrease <user_id> [operator_id]
    /ev notice group_recall <message_id>

  请求
    /ev request friend <user_id> [备注]
    /ev request group <user_id> [备注]

  元事件
    /ev meta heartbeat [interval_ms]
    /ev meta connect

  好友 / 群 管理（会同步状态并上抛对应通知）
    /friend list | /friend add <user_id> [昵称] | /friend del <user_id>
    /group list | /group create <id> [名称] | /group members <id>
    /group join <id> <user_id> | /group leave <id> <user_id> | /group kick <id> <user_id>
    /group notice <id>                       查看群公告
    /group notice add <id> <内容>            新增公告
    /group notice del <id> <notice_id>       删除公告

  其它
    /mock                       查看模拟世界摘要
    /reset                      重置模拟数据
    /help                       显示本帮助
    /quit                       退出控制台（不会停止进程）

  提示：控制台指令优先于同名插件命令；不认识的指令会原样作为消息发送。`;
