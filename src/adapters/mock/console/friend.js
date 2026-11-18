import { buildFriendDecrease, buildFriendIncrease } from '../events.js';

/**
 * 好友相关指令：`:friend list|add|del`
 *
 * 这些指令既改状态又上抛通知，因为「加好友」在现实中必然伴随 friend_increase 事件。
 */
export function friendCommand(host, args) {
    const [sub, userId, nickname] = args;

    if (sub === 'list') {
        const friends = host.world.listFriends();
        if (!friends.length) return '好友列表为空';
        return ['好友列表：', ...friends.map((f) => `  ${f.user_id}  ${f.nickname}`)].join('\n');
    }

    if (sub === 'add') {
        if (!userId) return '用法：:friend add <user_id> [昵称]';
        if (!host.world.addFriend(userId, nickname)) return `${userId} 已是好友`;
        host.emit(buildFriendIncrease(host.self, userId));
        return `已添加好友 ${userId}，并上抛 friend_increase`;
    }

    if (sub === 'del') {
        if (!userId) return '用法：:friend del <user_id>';
        if (!host.world.removeFriend(userId)) return `${userId} 不是好友`;
        host.emit(buildFriendDecrease(host.self, userId));
        return `已删除好友 ${userId}，并上抛 friend_decrease`;
    }

    return '用法：:friend list | :friend add <user_id> [昵称] | :friend del <user_id>';
}
