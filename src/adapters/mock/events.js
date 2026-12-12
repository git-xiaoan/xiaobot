import { toAltMessage } from '../../shared/message/message.js';
import { newId, nowSeconds } from '../../shared/util.js';

/**
 * Mock 事件构造器
 *
 * 覆盖 OneBot v11 能产生的全部事件类别：
 * 消息 / 通知 / 请求 / 元事件。
 * 全部输出符合 OneBot v12 结构（`type` + `detail_type` + `sub_type` + `self`）。
 */

/** 公共字段 */
function base(self, type, detailType, subType = '') {
    return {
        id: newId(),
        time: nowSeconds(),
        type,
        detail_type: detailType,
        sub_type: subType,
        self: { platform: self.platform, user_id: String(self.user_id) },
    };
}

/**
 * 消息事件
 * @param {{ platform: string, user_id: string }} self
 * @param {{
 *   detail_type: 'private'|'group'|'channel',
 *   message_id: string, message: any[], user_id: string,
 *   group_id?: string, guild_id?: string, channel_id?: string,
 *   message_type?: string, sender?: any,
 * }} input
 */
export function buildMessageEvent(self, input) {
    const event = base(self, 'message', input.detail_type, input.sub_type ?? '');
    event.message_id = input.message_id;
    event.message = input.message;
    event.alt_message = toAltMessage(input.message);
    event.user_id = String(input.user_id);

    if (input.detail_type === 'group') event.group_id = String(input.group_id);
    if (input.detail_type === 'channel') {
        event.guild_id = String(input.guild_id);
        event.channel_id = String(input.channel_id);
    }
    if (input.sender?.nickname) event['mock.nickname'] = input.sender.nickname;
    // 群角色：与 onebot11 同一位置（qq.role）。插件按它判管理员/群主，
    // 缺了会让所有消息都退化成普通成员，权限相关用例就测不出东西
    if (input.sender?.role) event['mock.role'] = input.sender.role;
    return event;
}

/** 好友增加 */
export function buildFriendIncrease(self, userId) {
    const event = base(self, 'notice', 'friend_increase');
    event.user_id = String(userId);
    return event;
}

/** 好友减少 */
export function buildFriendDecrease(self, userId) {
    const event = base(self, 'notice', 'friend_decrease');
    event.user_id = String(userId);
    return event;
}

/** 私聊消息撤回 */
export function buildPrivateMessageDelete(self, userId, messageId) {
    const event = base(self, 'notice', 'private_message_delete', 'recall');
    event.user_id = String(userId);
    event.message_id = String(messageId);
    return event;
}

/**
 * 群成员增加
 * @param {'join'|'invite'} subType
 */
export function buildGroupMemberIncrease(self, { groupId, userId, operatorId, subType = 'join' }) {
    const event = base(self, 'notice', 'group_member_increase', subType);
    event.group_id = String(groupId);
    event.user_id = String(userId);
    if (operatorId !== undefined) event.operator_id = String(operatorId);
    return event;
}

/**
 * 群成员减少
 * @param {'leave'|'kick'} subType
 */
export function buildGroupMemberDecrease(self, { groupId, userId, operatorId, subType = 'leave' }) {
    const event = base(self, 'notice', 'group_member_decrease', subType);
    event.group_id = String(groupId);
    event.user_id = String(userId);
    if (operatorId !== undefined) event.operator_id = String(operatorId);
    return event;
}

/** 群消息撤回 */
export function buildGroupMessageDelete(self, { groupId, messageId, userId, operatorId, subType = 'recall' }) {
    const event = base(self, 'notice', 'group_message_delete', subType);
    event.group_id = String(groupId);
    event.message_id = String(messageId);
    event.user_id = String(userId);
    if (operatorId !== undefined) event.operator_id = String(operatorId);
    return event;
}

/** 加好友请求 */
export function buildFriendRequest(self, { userId, comment = '', flag }) {
    const event = base(self, 'request', 'friend');
    event.user_id = String(userId);
    event.comment = String(comment);
    event.flag = String(flag);
    return event;
}

/** 加群请求 */
export function buildGroupRequest(self, { groupId, userId, comment = '', flag, subType = 'add' }) {
    const event = base(self, 'request', 'group', subType);
    event.group_id = String(groupId);
    event.user_id = String(userId);
    event.comment = String(comment);
    event.flag = String(flag);
    return event;
}

/** 心跳：元事件不需要 self */
export function buildHeartbeat(interval) {
    return {
        id: newId(),
        time: nowSeconds(),
        type: 'meta',
        detail_type: 'heartbeat',
        sub_type: '',
        interval: Number(interval) || 0,
    };
}

/** 连接事件：元事件不需要 self */
export function buildConnect(version = '12') {
    return {
        id: newId(),
        time: nowSeconds(),
        type: 'meta',
        detail_type: 'connect',
        sub_type: '',
        version: { impl: 'mock', onebot_version: version },
    };
}
