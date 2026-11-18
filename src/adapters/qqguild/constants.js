/**
 * QQ 频道适配套常量
 */

/**
 * 默认订阅的网关事件位掩码
 *
 * - `1 << 30` PUBLIC_GUILD_MESSAGES：公域频道内被 @ 的消息
 * - `1 << 12` DIRECT_MESSAGE：私信消息
 * - `1 << 1`  GUILD_MEMBERS：频道成员增减
 * - `1 << 0`  GUILDS：频道基础信息
 *
 * 私域频道的 `GUILD_MESSAGES`（`1 << 9`）需要单独申请并追加。
 */
export const DEFAULT_INTENTS = (1 << 30) | (1 << 12) | (1 << 1) | (1 << 0);

/** 等待 READY 的时长（仅告警，不阻塞启动） */
export const READY_TIMEOUT = 15_000;

/** 支持的动作（只声明真正实现的） */
export const QQGUILD_ACTIONS = [
    'send_message',
    'delete_message',
    'get_self_info',
    'get_group_info',
    'get_group_list',
    'get_group_member_info',
    'get_group_member_list',
];

/** 支持发送的消息段 */
export const QQGUILD_SEGMENTS = ['text', 'mention', 'mention_all', 'reply', 'image', 'file', 'video', 'voice', 'audio'];

/** 存储键：message_id → channel_id，供撤回回查 */
export const MESSAGE_CHANNEL_KEY = (messageId) => `message-channel:${messageId}`;
