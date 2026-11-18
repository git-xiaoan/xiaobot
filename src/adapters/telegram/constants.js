/**
 * Telegram 适配套常量
 */

/** 已实现的动作（未列出的不声明，内核会返回 10002） */
export const TELEGRAM_ACTIONS = [
    'send_message',
    'delete_message',
    'get_self_info',
    'get_user_info',
    'get_group_info',
    'get_group_member_info',
    'set_group_name',
    'leave_group',
];

/** 出站可发送的消息段 */
export const TELEGRAM_SEGMENTS = [
    'text',
    'mention',
    'mention_all',
    'image',
    'voice',
    'audio',
    'video',
    'file',
    'location',
    'reply',
];

/**
 * 存储键：message_id → chat_id
 *
 * Telegram 撤回需要 chat_id，而 v12 的 delete_message 只给 message_id，
 * 因此收发消息时都要写入缓存。
 */
export const CHAT_OF_MESSAGE_KEY = (messageId) => `chat:${messageId}`;
