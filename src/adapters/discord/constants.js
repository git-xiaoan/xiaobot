/**
 * Discord 适配套常量
 *
 * 集中声明能力与协议常量，便于与 `actions.js` 的实际实现对账。
 */

/** 真正实现的动作（Discord 没有好友关系模型，因此不声明 get_friend_list） */
export const DISCORD_ACTIONS = [
    'send_message',
    'delete_message',
    'get_self_info',
    'get_user_info',
    'get_group_info',
    'get_group_list',
    'get_group_member_info',
    'get_group_member_list',
    'set_group_name',
    'leave_group',
];

/** 出站可用的消息段（媒体仅支持 URL） */
export const DISCORD_SEGMENTS = ['text', 'mention', 'mention_all', 'image', 'file', 'video'];

/**
 * Discord Gateway intents 位
 *
 * 适配器会映射私信与成员变动事件，因此默认必须包含对应 intent，
 * 否则「映射代码写得对、真实环境收不到事件」。
 * MESSAGE_CONTENT 还需在 Discord 开发者后台手动开启。
 */
const INTENTS = Object.freeze({
    GUILDS: 1 << 0,
    GUILD_MEMBERS: 1 << 1,
    GUILD_MESSAGES: 1 << 9,
    DIRECT_MESSAGES: 1 << 12,
    MESSAGE_CONTENT: 1 << 15,
});

/** 默认 intents：频道 + 成员 + 频道消息 + 私信 + 消息内容 = 37379 */
export const DEFAULT_INTENTS =
    INTENTS.GUILDS | INTENTS.GUILD_MEMBERS | INTENTS.GUILD_MESSAGES | INTENTS.DIRECT_MESSAGES | INTENTS.MESSAGE_CONTENT;

/** 消息内容上限（Discord 硬限制） */
export const CONTENT_LIMIT = 2000;

/** 存储键前缀：message_id → channel_id，用于撤回 */
export const MESSAGE_CHANNEL_KEY = (messageId) => `msg:${messageId}`;

/** 存储键前缀：user_id → DM channel_id，避免重复建 DM */
export const DM_CHANNEL_KEY = (userId) => `dm:${userId}`;
