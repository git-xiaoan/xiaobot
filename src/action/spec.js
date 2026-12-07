/**
 * OneBot v12 标准动作的参数契约
 *
 * 只描述「哪些字段必填」，不做平台差异判断。
 * 不在表里的动作不做参数校验：无参动作与扩展动作。
 */

/** 标准动作的必填参数 */
export const REQUIRED_PARAMS = Object.freeze({
    delete_message: ['message_id'],
    get_user_info: ['user_id'],
    get_group_info: ['group_id'],
    get_group_member_info: ['group_id', 'user_id'],
    get_group_member_list: ['group_id'],
    set_group_name: ['group_id', 'group_name'],
    leave_group: ['group_id'],
});

/**
 * `send_message` 的目标字段依赖 `detail_type`
 *
 * `guild_id` 可选：部分平台没有 guild 概念，事件与 `Bot.sendChannel(null, …)` 都不带它。
 */
export const SEND_TARGET_FIELDS = Object.freeze({
    private: ['user_id'],
    group: ['group_id'],
    channel: ['channel_id'],
});

/** 字段是否算「已提供」：空字符串与 null 视为未提供 */
export function hasValue(value) {
    return value !== undefined && value !== null && value !== '';
}
