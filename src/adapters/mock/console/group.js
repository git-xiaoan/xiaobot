import { buildGroupMemberDecrease, buildGroupMemberIncrease } from '../events.js';

/**
 * 群相关指令：`:group list|create|members|notice|join|leave|kick`
 */
export function groupCommand(host, args) {
    const [sub, first, second, third] = args;

    if (sub === 'list') {
        const groups = host.world.listGroups();
        if (!groups.length) return '群列表为空';
        return ['群列表：', ...groups.map((g) => `  ${g.group_id}  ${g.group_name}  (${g.member_count} 人)`)].join(
            '\n'
        );
    }

    if (sub === 'create') {
        if (!first) return '用法：:group create <group_id> [名称]';
        if (!host.world.addGroup(first, second)) return `群 ${first} 已存在`;
        host.setContext({ detailType: 'group', groupId: first });
        return `已创建群 ${first}，并切换为当前会话`;
    }

    if (sub === 'members') {
        if (!first) return '用法：:group members <group_id>';
        const members = host.world.listMembers(first);
        if (!members.length) return `群 ${first} 没有成员`;
        return [
            `群 ${first} 成员：`,
            ...members.map((m) => `  ${m.user_id}  ${m.card || m.nickname}  [${m.role}]`),
        ].join('\n');
    }

    if (sub === 'notice') {
        return noticeCommand(host, [first, second, third].filter(Boolean));
    }

    if (sub === 'join') {
        const groupId = first;
        const userId = second;
        if (!groupId || !userId) return '用法：:group join <group_id> <user_id>';
        if (!host.world.addMember(groupId, userId)) return `${userId} 已在群 ${groupId} 中`;
        host.emit(buildGroupMemberIncrease(host.self, { groupId, userId, subType: 'join' }));
        return `${userId} 已加入群 ${groupId}，并上抛 group_member_increase`;
    }

    if (sub === 'leave' || sub === 'kick') {
        const groupId = first;
        const userId = second;
        if (!groupId || !userId) return `用法：:group ${sub} <group_id> <user_id>`;
        if (!host.world.removeMember(groupId, userId)) return `${userId} 不在群 ${groupId} 中`;

        host.emit(
            buildGroupMemberDecrease(host.self, {
                groupId,
                userId,
                subType: sub === 'kick' ? 'kick' : 'leave',
                operatorId: sub === 'kick' ? (third ?? host.self.user_id) : undefined,
            })
        );
        return `${userId} 已${sub === 'kick' ? '被踢出' : '退出'}群 ${groupId}，并上抛 group_member_decrease`;
    }

    return '用法：:group list | create | members | notice | join | leave | kick（输入 :help 查看）';
}

/**
 * 群公告子指令
 *
 * - `:group notice <id>`                 查看
 * - `:group notice add <id> <内容>`      新增
 * - `:group notice del <id> <notice_id>` 删除
 */
function noticeCommand(host, args) {
    const [first, second, ...rest] = args;

    if (first === 'add') {
        const groupId = second;
        const content = rest.join(' ').trim();
        if (!groupId || !content) return '用法：:group notice add <group_id> <内容>';
        if (!host.world.getGroup(groupId)) return `未知群 ${groupId}`;
        const notice = host.world.addNotice(groupId, { content, senderId: host.getSender() });
        return `群 ${groupId} 已新增公告 ${notice.notice_id}`;
    }

    if (first === 'del') {
        const groupId = second;
        const noticeId = rest[0];
        if (!groupId || !noticeId) return '用法：:group notice del <group_id> <notice_id>';
        if (!host.world.removeNotice(groupId, noticeId)) return `公告 ${noticeId} 不存在`;
        return `已删除群 ${groupId} 公告 ${noticeId}`;
    }

    const groupId = first;
    if (!groupId) return '用法：:group notice <group_id> | add <id> <内容> | del <id> <notice_id>';
    if (!host.world.getGroup(groupId)) return `未知群 ${groupId}`;

    const notices = host.world.listNotices(groupId);
    if (!notices.length) return `群 ${groupId} 暂无公告`;
    return [
        `群 ${groupId} 公告：`,
        ...notices.map((n) => `  ${n.notice_id}  ${n.content}${n.sender_id ? `  (by ${n.sender_id})` : ''}`),
    ].join('\n');
}
