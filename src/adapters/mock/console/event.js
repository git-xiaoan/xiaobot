import {
    buildConnect,
    buildFriendDecrease,
    buildFriendIncrease,
    buildFriendRequest,
    buildGroupMemberDecrease,
    buildGroupMemberIncrease,
    buildGroupMessageDelete,
    buildGroupRequest,
    buildHeartbeat,
    buildPrivateMessageDelete,
} from '../events.js';
import { bodyOf } from './parse.js';
import { say } from './message.js';

/**
 * 事件相关指令：`:ev notice|request|meta ...`
 *
 * 这些指令既上抛事件，也同步更新模拟世界。
 */

/** `:ev` 分发 */
export function emitEvent(host, args, text) {
    const [kind, ...rest] = args;

    if (kind === 'notice') return emitNotice(host, rest);
    if (kind === 'request') return emitRequest(host, rest, text);
    if (kind === 'meta') return emitMeta(host, rest);
    if (kind === 'message') return say(host, text);
    return '用法：:ev notice|request|meta ...（输入 :help 查看）';
}

/** `:ev notice <type> ...` */
function emitNotice(host, args) {
    const [noticeType, ...rest] = args;
    const context = host.getContext();

    switch (noticeType) {
        case 'friend_add': {
            const userId = rest[0];
            if (!userId) return '用法：:ev notice friend_add <user_id>';
            host.world.addFriend(userId);
            host.emit(buildFriendIncrease(host.self, userId));
            return `已上抛 friend_increase（${userId}）`;
        }

        case 'friend_decrease': {
            const userId = rest[0];
            if (!userId) return '用法：:ev notice friend_decrease <user_id>';
            host.world.removeFriend(userId);
            host.emit(buildFriendDecrease(host.self, userId));
            return `已上抛 friend_decrease（${userId}）`;
        }

        case 'friend_recall': {
            const messageId = rest[0];
            if (!messageId) return '用法：:ev notice friend_recall <message_id>';
            const found = host.world.getMessage(messageId);
            const userId = found?.user_id ?? context.userId;
            host.world.deleteMessage(messageId);
            host.emit(buildPrivateMessageDelete(host.self, userId, messageId));
            return `已上抛 private_message_delete（${messageId}）`;
        }

        case 'group_increase': {
            const userId = rest[0];
            const operatorId = rest[1];
            if (!userId) return '用法：:ev notice group_increase <user_id> [operator_id]';
            if (!context.groupId) return '请先 :cd group <group_id>';

            host.world.addMember(context.groupId, userId);
            host.emit(
                buildGroupMemberIncrease(host.self, {
                    groupId: context.groupId,
                    userId,
                    operatorId,
                    subType: operatorId ? 'invite' : 'join',
                })
            );
            return `已上抛 group_member_increase（群 ${context.groupId} / 成员 ${userId}）`;
        }

        case 'group_decrease': {
            const userId = rest[0];
            const operatorId = rest[1];
            if (!userId) return '用法：:ev notice group_decrease <user_id> [operator_id]';
            if (!context.groupId) return '请先 :cd group <group_id>';

            host.world.removeMember(context.groupId, userId);
            host.emit(
                buildGroupMemberDecrease(host.self, {
                    groupId: context.groupId,
                    userId,
                    operatorId,
                    subType: operatorId ? 'kick' : 'leave',
                })
            );
            return `已上抛 group_member_decrease（群 ${context.groupId} / 成员 ${userId}）`;
        }

        case 'group_recall': {
            const messageId = rest[0];
            if (!messageId) return '用法：:ev notice group_recall <message_id>';
            if (!context.groupId) return '请先 :cd group <group_id>';

            const found = host.world.getMessage(messageId);
            const userId = found?.user_id ?? host.getSender();
            host.world.deleteMessage(messageId);
            host.emit(
                buildGroupMessageDelete(host.self, {
                    groupId: context.groupId,
                    messageId,
                    userId,
                    operatorId: userId,
                })
            );
            return `已上抛 group_message_delete（${messageId}）`;
        }

        default:
            return (
                `未知通知类型: ${noticeType ?? '(空)'}` +
                '（friend_add / friend_decrease / friend_recall / group_increase / group_decrease / group_recall）'
            );
    }
}

/** `:ev request friend|group <user_id> [备注]` */
function emitRequest(host, args, text) {
    const [requestType, userId] = args;
    // text 形如 `friend 20101 备注`，切掉前两个 token 得到备注
    const comment = bodyOf(text, 2);

    if (requestType === 'friend') {
        if (!userId) return '用法：:ev request friend <user_id> [备注]';
        const flag = host.world.addRequest({ type: 'friend', user_id: String(userId) });
        host.emit(buildFriendRequest(host.self, { userId, comment: comment || '请求加好友', flag }));
        return `已上抛好友请求（${userId}，flag=${flag}）`;
    }

    if (requestType === 'group') {
        const context = host.getContext();
        if (!context.groupId) return '请先 :cd group <group_id>';
        if (!userId) return '用法：:ev request group <user_id> [备注]';

        const flag = host.world.addRequest({
            type: 'group',
            user_id: String(userId),
            group_id: context.groupId,
        });
        host.emit(
            buildGroupRequest(host.self, {
                groupId: context.groupId,
                userId,
                comment: comment || '请求加群',
                flag,
            })
        );
        return `已上抛加群请求（群 ${context.groupId} / 用户 ${userId}，flag=${flag}）`;
    }

    return '用法：:ev request friend <user_id> | :ev request group <user_id>';
}

/** `:ev meta heartbeat|connect` */
function emitMeta(host, args) {
    const [metaType, value] = args;

    if (metaType === 'heartbeat') {
        const interval = Number(value ?? 30_000);
        host.emit(buildHeartbeat(interval));
        return `已上抛 heartbeat（interval=${interval}ms）`;
    }
    if (metaType === 'connect') {
        host.emit(buildConnect());
        return '已上抛 meta.connect';
    }
    return '用法：:ev meta heartbeat [interval_ms] | :ev meta connect';
}
