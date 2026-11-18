/**
 * 会话相关指令：`:ctx`、`:cd`、`:as`
 */

/** 简短会话描述 */
function describeTarget(context) {
    if (context.detailType === 'group') return `群 ${context.groupId}`;
    if (context.detailType === 'channel') return `频道 ${context.guildId}/${context.channelId}`;
    return `私聊 ${context.userId}`;
}

/** `:ctx` 查看当前会话 */
export function describeContext(host) {
    const context = host.getContext();
    return `当前会话：${context.detailType}（${describeTarget(context)}），发送者 ${host.getSender()}`;
}

/** `:cd private|group|channel ...` 切换会话 */
export function changeContext(host, args) {
    const [kind, first, second] = args;

    if (kind === 'private') {
        const userId = first ?? host.getSender();
        host.setContext({ detailType: 'private', userId });
        return `已切换到私聊 ${userId}`;
    }

    if (kind === 'group') {
        if (!first) return '用法：:cd group <group_id>';
        // 切到不存在的群时自动创建，方便随手试
        if (!host.world.getGroup(first)) host.world.addGroup(first);
        host.setContext({ detailType: 'group', groupId: first });
        return `已切换到群 ${first}`;
    }

    if (kind === 'channel') {
        if (!first || !second) return '用法：:cd channel <guild_id> <channel_id>';
        host.setContext({ detailType: 'channel', guildId: first, channelId: second });
        return `已切换到频道 ${first}/${second}`;
    }

    return '用法：:cd private <user_id> | :cd group <group_id> | :cd channel <guild> <channel>';
}

/** `:as <user_id>` 切换发送者 */
export function changeSender(host, args) {
    const userId = args[0];
    if (!userId) return `当前发送者：${host.getSender()}`;
    host.setSender(userId);
    return `发送者已切换为 ${userId}`;
}
