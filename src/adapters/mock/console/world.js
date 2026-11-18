/**
 * 模拟世界摘要：`:mock`
 */
export function describeWorld(host) {
    const friends = host.world.listFriends();
    const groups = host.world.listGroups();
    const requests = host.world.listRequests();
    const noticeCount = groups.reduce((sum, group) => sum + host.world.listNotices(group.group_id).length, 0);

    return [
        '模拟世界：',
        `  好友 ${friends.length}：${friends.map((f) => f.user_id).join(', ') || '无'}`,
        `  群 ${groups.length}：${groups.map((g) => `${g.group_id}(${g.member_count})`).join(', ') || '无'}`,
        `  群公告 ${noticeCount} 条`,
        `  待处理请求 ${requests.length}`,
        `  消息 ${host.world.messageCount} 条`,
    ].join('\n');
}
