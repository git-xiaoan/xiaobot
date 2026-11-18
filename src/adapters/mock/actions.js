import { ok, fail } from '../../action/response.js';
import { RetCode } from '../../shared/retcode.js';
import { normalizeMessage, toAltMessage } from '../../shared/message/message.js';
import { nowSeconds } from '../../shared/util.js';

/**
 * Mock 出站动作
 *
 * - **读**：从 `MockWorld` 取数据
 * - **写**：只返回成功，不改变状态；需要改状态时用控制台指令
 *
 * 两处例外：
 * - `send_message` 记入消息表，供 `qq.get_msg` 与 `:recall` 引用
 * - 群公告的增删真实写入
 *
 * 全部为纯函数，只依赖 `ctx = { world, self, output }`。
 *
 * @typedef {{
 *   world: import('./state.js').MockWorld,
 *   self: { platform: string, user_id: string },
 *   output: (line: string) => void,
 * }} ActionContext
 */

/** 取字符串参数 */
function str(value) {
    return value === undefined || value === null ? '' : String(value);
}

/**
 * 写入类动作：校验参数 + 回显文案，执行后统一返回 `ok(null)`。
 *
 * 参数错误仍返回 10003 —— mock 可以「不做操作」，但不能假装接受非法参数。
 */
const WRITERS = {
    delete_message: {
        validate: (params) => (params.message_id ? null : '需要 message_id'),
        describe: (params) => `撤回消息 ${params.message_id}`,
    },
    set_group_name: {
        validate: (params) => (params.group_id && params.group_name ? null : '需要 group_id 与 group_name'),
        describe: (params) => `群 ${params.group_id} 改名「${params.group_name}」`,
    },
    leave_group: {
        validate: (params) => (params.group_id ? null : '需要 group_id'),
        describe: (params) => `退出群 ${params.group_id}`,
    },
    'qq.set_group_card': {
        validate: (params) => (params.group_id && params.user_id ? null : '需要 group_id 与 user_id'),
        describe: (params) => `群 ${params.group_id} 成员 ${params.user_id} 名片设为「${params.card ?? ''}」`,
    },
    'qq.set_group_admin': {
        validate: (params) => (params.group_id && params.user_id ? null : '需要 group_id 与 user_id'),
        describe: (params) =>
            `群 ${params.group_id} ${params.enable === false ? '取消' : '设置'}管理员 ${params.user_id}`,
    },
    'qq.set_group_ban': {
        validate: (params) => (params.group_id && params.user_id ? null : '需要 group_id 与 user_id'),
        describe: (params) => {
            const seconds = Number(params.duration ?? 0);
            return seconds > 0 ? `禁言 ${params.user_id} ${seconds} 秒` : `解除 ${params.user_id} 的禁言`;
        },
    },
    'qq.set_group_whole_ban': {
        validate: (params) => (params.group_id ? null : '需要 group_id'),
        describe: (params) => `群 ${params.group_id} ${params.enable === false ? '关闭' : '开启'}全员禁言`,
    },
    'qq.set_group_kick': {
        validate: (params) => (params.group_id && params.user_id ? null : '需要 group_id 与 user_id'),
        describe: (params) => `将 ${params.user_id} 移出群 ${params.group_id}`,
    },
    'qq.set_friend_add_request': {
        validate: (params) => (params.flag ? null : '需要 flag'),
        describe: (params) => `${params.approve === false ? '拒绝' : '同意'}好友请求 ${params.flag}`,
    },
    'qq.set_group_add_request': {
        validate: (params) => (params.flag ? null : '需要 flag'),
        describe: (params) => `${params.approve === false ? '拒绝' : '同意'}加群请求 ${params.flag}`,
    },
    'qq.send_like': {
        validate: (params) => (params.user_id ? null : '需要 user_id'),
        describe: (params) => `给 ${params.user_id} 点赞 ${params.times ?? 1} 次`,
    },
    'qq.send_group_notice': {
        validate: (params) => (params.group_id && params.content ? null : '需要 group_id 与 content'),
        describe: (params, ctx) => {
            const notice = ctx.world.addNotice(params.group_id, {
                content: params.content,
                senderId: ctx.self.user_id,
                image: params.image ?? '',
            });
            return `发布群 ${params.group_id} 公告 ${notice.notice_id}`;
        },
    },
    'qq.delete_group_notice': {
        validate: (params) => (params.group_id && params.notice_id ? null : '需要 group_id 与 notice_id'),
        describe: (params, ctx) => {
            const removed = ctx.world.removeNotice(params.group_id, params.notice_id);
            return removed ? `删除群 ${params.group_id} 公告 ${params.notice_id}` : `公告不存在 ${params.notice_id}`;
        },
    },
};

/** 读取类动作 */
const READERS = {
    get_self_info: getSelfInfo,
    get_user_info: getUserInfo,
    get_friend_list: getFriendList,
    get_group_info: getGroupInfo,
    get_group_list: getGroupList,
    get_group_member_info: getGroupMemberInfo,
    get_group_member_list: getGroupMemberList,
    'qq.get_msg': getMsg,
    'qq.get_group_notice': getGroupNotice,
};

/**
 * 统一入口
 * @param {ActionContext} ctx
 * @param {string} action
 * @param {Record<string, any>} params
 */
export async function dispatch(ctx, action, params = {}) {
    if (action === 'send_message') return sendMessage(ctx, params);

    const reader = READERS[action];
    if (reader) return reader(ctx, params);

    const writer = WRITERS[action];
    if (writer) {
        const invalid = writer.validate(params);
        if (invalid) return fail(RetCode.BAD_PARAM, `${action} ${invalid}`);

        const description = writer.describe(params, ctx);
        ctx.output(`${description} -> ok（仅返回成功，不改变状态）`);
        return ok(null);
    }

    return fail(RetCode.UNSUPPORTED_ACTION, `mock 未实现动作 ${action}`);
}

// ── 发送消息 ──────────────────────────────────────────────

/**
 * 发送消息
 *
 * 记入消息表（供 `qq.get_msg` 与撤回引用）。
 * 不在这里打印内容：出站日志统一由 `ActionDispatcher` 记录
 * （`10000 -> 私聊 20001: 你好`），适配器再打一遍只会让同一条消息出现两次。
 */
export async function sendMessage(ctx, params) {
    const detailType = params.detail_type;
    if (!['private', 'group', 'channel'].includes(detailType)) {
        return fail(RetCode.UNSUPPORTED_PARAM, `mock 不支持 detail_type=${detailType ?? '(空)'}`);
    }

    const message = normalizeMessage(params.message);
    const messageId = ctx.world.recordMessage({
        detail_type: detailType,
        group_id: params.group_id,
        user_id: ctx.self.user_id,
        sender: { user_id: ctx.self.user_id, nickname: 'Bot' },
        message,
    });

    return ok({ message_id: messageId, time: nowSeconds() });
}

// ── 读取类 ────────────────────────────────────────────────

/** 机器人自身信息 */
export async function getSelfInfo(ctx) {
    return ok({ user_id: str(ctx.self.user_id), name: `Mock-${ctx.self.user_id}` });
}

/** 用户信息（不存在时也给占位名，方便查陌生人） */
export async function getUserInfo(ctx, params) {
    const userId = str(params.user_id);
    if (!userId) return fail(RetCode.BAD_PARAM, 'get_user_info 需要 user_id');

    const friend = ctx.world.getFriend(userId);
    return ok({ user_id: userId, name: friend.remark || friend.nickname || `用户${userId}` });
}

/** 好友列表 */
export async function getFriendList(ctx) {
    return ok(ctx.world.listFriends().map((friend) => ({ user_id: friend.user_id, nickname: friend.nickname })));
}

/** 群信息 */
export async function getGroupInfo(ctx, params) {
    const groupId = str(params.group_id);
    if (!groupId) return fail(RetCode.BAD_PARAM, 'get_group_info 需要 group_id');

    const group = ctx.world.getGroup(groupId);
    if (!group) return fail(RetCode.LOGIC_ERROR, `未知群: ${groupId}`);

    return ok({
        group_id: group.group_id,
        group_name: group.group_name,
        'mock.member_count': group.members.size,
    });
}

/** 群列表 */
export async function getGroupList(ctx) {
    return ok(ctx.world.listGroups().map((group) => ({ group_id: group.group_id, group_name: group.group_name })));
}

/** 群成员信息 */
export async function getGroupMemberInfo(ctx, params) {
    const groupId = str(params.group_id);
    const userId = str(params.user_id);
    if (!groupId || !userId) return fail(RetCode.BAD_PARAM, 'get_group_member_info 需要 group_id 与 user_id');
    if (!ctx.world.getGroup(groupId)) return fail(RetCode.LOGIC_ERROR, `未知群: ${groupId}`);

    const member = ctx.world.getMember(groupId, userId);
    if (!member) return fail(RetCode.LOGIC_ERROR, `群 ${groupId} 中不存在成员 ${userId}`);

    return ok({
        group_id: groupId,
        user_id: member.user_id,
        nickname: member.card || member.nickname,
        'mock.role': member.role,
        'mock.ban_remain': ctx.world.banRemain(groupId, userId),
    });
}

/** 群成员列表 */
export async function getGroupMemberList(ctx, params) {
    const groupId = str(params.group_id);
    if (!groupId) return fail(RetCode.BAD_PARAM, 'get_group_member_list 需要 group_id');
    if (!ctx.world.getGroup(groupId)) return fail(RetCode.LOGIC_ERROR, `未知群: ${groupId}`);

    return ok(
        ctx.world.listMembers(groupId).map((member) => ({
            group_id: groupId,
            user_id: member.user_id,
            nickname: member.card || member.nickname,
            'mock.role': member.role,
            'mock.ban_remain': ctx.world.banRemain(groupId, member.user_id),
        }))
    );
}

/** 获取消息 */
async function getMsg(ctx, params) {
    const messageId = str(params.message_id);
    if (!messageId) return fail(RetCode.BAD_PARAM, 'qq.get_msg 需要 message_id');

    const found = ctx.world.getMessage(messageId);
    if (!found) return fail(RetCode.LOGIC_ERROR, `未知消息: ${messageId}`);

    return ok({
        message_id: found.message_id,
        message: found.message,
        raw_message: toAltMessage(found.message),
        time: found.time,
        sender: found.sender ?? { user_id: found.user_id },
        ...(found.group_id ? { group_id: found.group_id } : { user_id: found.user_id }),
    });
}

/** 群公告列表 */
async function getGroupNotice(ctx, params) {
    const groupId = str(params.group_id);
    if (!groupId) return fail(RetCode.BAD_PARAM, 'qq.get_group_notice 需要 group_id');
    if (!ctx.world.getGroup(groupId)) return fail(RetCode.LOGIC_ERROR, `未知群: ${groupId}`);

    const notices = ctx.world.listNotices(groupId).map((notice) => ({
        notice_id: notice.notice_id,
        sender_id: notice.sender_id,
        time: notice.time,
        message: { text: notice.content, image: notice.image || undefined },
    }));
    return ok({ group_id: groupId, notices });
}
