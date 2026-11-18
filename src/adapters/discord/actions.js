import { fail, ok } from '../../action/response.js';
import { RetCode } from '../../shared/retcode.js';
import { nowSeconds } from '../../shared/util.js';
import { buildOutboundContent, timestampToSeconds } from './mapping.js';
import { CONTENT_LIMIT, DM_CHANNEL_KEY, MESSAGE_CHANNEL_KEY } from './constants.js';

/**
 * Discord 出站动作
 *
 * 全部为纯函数：只依赖传入的 `ctx`，不持有状态，便于单测。
 * `ctx` 由适配器在调用时提供 `{ rest, storage }`。
 *
 * @typedef {{ rest: any, storage: any }} ActionContext
 */

/** 动作名 → 实现，适配器的 callAction 直接查表 */
export const ACTION_HANDLERS = Object.freeze({
    send_message: sendMessage,
    delete_message: deleteMessage,
    get_self_info: getSelfInfo,
    get_user_info: getUserInfo,
    get_group_info: getGroupInfo,
    get_group_list: getGroupList,
    get_group_member_info: getGroupMemberInfo,
    get_group_member_list: getGroupMemberList,
    set_group_name: setGroupName,
    leave_group: leaveGroup,
});

/**
 * 记录 message_id → channel_id
 *
 * 撤回接口需要 channel_id，而 v12 的 delete_message 只给 message_id，
 * 因此收发消息时都要写入缓存。
 */
export function rememberMessage(ctx, messageId, channelId) {
    if (!messageId || !channelId) return;
    ctx.storage?.set(MESSAGE_CHANNEL_KEY(messageId), String(channelId));
}

/** 取字符串参数，缺省返回空串 */
function str(value) {
    return value === undefined || value === null ? '' : String(value);
}

/**
 * 发送消息
 * @param {ActionContext} ctx
 * @param {Record<string, any>} params
 */
export async function sendMessage(ctx, params) {
    const detailType = params.detail_type;

    if (detailType === 'group') {
        return fail(RetCode.UNSUPPORTED_PARAM, 'Discord 不支持 group，请使用 channel');
    }
    if (detailType !== 'channel' && detailType !== 'private') {
        return fail(RetCode.UNSUPPORTED_PARAM, `Discord 不支持 detail_type=${detailType ?? '(未提供)'}`);
    }

    const built = buildOutboundContent(params.message, { maxLength: CONTENT_LIMIT });
    if (!built.ok) return fail(built.retcode, built.message);
    if (!built.content) return fail(RetCode.BAD_PARAM, '消息内容为空');

    let channelId;
    if (detailType === 'channel') {
        channelId = str(params.channel_id);
        if (!channelId) return fail(RetCode.BAD_PARAM, 'send_message(detail_type=channel) 需要 channel_id');
    } else {
        const userId = str(params.user_id);
        if (!userId) return fail(RetCode.BAD_PARAM, 'send_message(detail_type=private) 需要 user_id');

        const dm = await resolveDmChannel(ctx, userId);
        if (!dm.ok) return fail(dm.retcode, dm.message);
        channelId = dm.channelId;
    }

    const response = await ctx.rest.request('POST', `/channels/${channelId}/messages`, {
        body: { content: built.content },
    });
    if (!response.ok) return fail(response.retcode, response.message);

    const messageId = str(response.data?.id);
    rememberMessage(ctx, messageId, channelId);

    const time = response.data?.timestamp ? timestampToSeconds(response.data.timestamp) : nowSeconds();
    return ok({ message_id: messageId, time });
}

/**
 * 获取或创建 DM 频道（结果缓存，避免每次发私信都建一次）
 * @param {ActionContext} ctx
 * @param {string} userId
 */
async function resolveDmChannel(ctx, userId) {
    const cached = ctx.storage?.get(DM_CHANNEL_KEY(userId));
    if (typeof cached === 'string' && cached) return { ok: true, channelId: cached };

    const response = await ctx.rest.request('POST', '/users/@me/channels', {
        body: { recipient_id: userId },
    });
    if (!response.ok) return response;

    const channelId = str(response.data?.id);
    if (!channelId) {
        return { ok: false, retcode: RetCode.PLATFORM_ERROR, message: 'Discord 未返回 DM channel id' };
    }
    ctx.storage?.set(DM_CHANNEL_KEY(userId), channelId);
    return { ok: true, channelId };
}

/**
 * 撤回消息
 * @param {ActionContext} ctx
 * @param {Record<string, any>} params
 */
export async function deleteMessage(ctx, params) {
    const messageId = str(params.message_id);
    if (!messageId) return fail(RetCode.BAD_PARAM, 'delete_message 需要 message_id');

    const explicit = str(params.channel_id);
    const cached = ctx.storage?.get(MESSAGE_CHANNEL_KEY(messageId));
    const channelId = explicit || (typeof cached === 'string' ? cached : '');
    if (!channelId) {
        return fail(RetCode.BAD_PARAM, `缺少 message_id=${messageId} 对应的 channel_id`);
    }

    const response = await ctx.rest.request('DELETE', `/channels/${channelId}/messages/${messageId}`);
    if (!response.ok) return fail(response.retcode, response.message);
    return ok(null);
}

/** 机器人自身信息 */
export async function getSelfInfo(ctx) {
    const response = await ctx.rest.request('GET', '/users/@me');
    if (!response.ok) return fail(response.retcode, response.message);
    return ok({ user_id: str(response.data?.id), name: userName(response.data) });
}

/** 用户信息 */
export async function getUserInfo(ctx, params) {
    const userId = str(params.user_id);
    if (!userId) return fail(RetCode.BAD_PARAM, 'get_user_info 需要 user_id');

    const response = await ctx.rest.request('GET', `/users/${userId}`);
    if (!response.ok) return fail(response.retcode, response.message);
    return ok({ user_id: str(response.data?.id ?? userId), name: userName(response.data) });
}

/** 公会（群）信息 */
export async function getGroupInfo(ctx, params) {
    const groupId = str(params.group_id);
    if (!groupId) return fail(RetCode.BAD_PARAM, 'get_group_info 需要 group_id');

    const response = await ctx.rest.request('GET', `/guilds/${groupId}`);
    if (!response.ok) return fail(response.retcode, response.message);
    return ok({ group_id: str(response.data?.id ?? groupId), group_name: str(response.data?.name) });
}

/** 公会（群）列表 */
export async function getGroupList(ctx) {
    const response = await ctx.rest.request('GET', '/users/@me/guilds');
    if (!response.ok) return fail(response.retcode, response.message);

    const guilds = Array.isArray(response.data) ? response.data : [];
    return ok(
        guilds
            .filter((guild) => guild && guild.id !== undefined)
            .map((guild) => ({ group_id: str(guild.id), group_name: str(guild.name) }))
    );
}

/** 公会成员信息 */
export async function getGroupMemberInfo(ctx, params) {
    const groupId = str(params.group_id);
    const userId = str(params.user_id);
    if (!groupId || !userId) return fail(RetCode.BAD_PARAM, 'get_group_member_info 需要 group_id 与 user_id');

    const response = await ctx.rest.request('GET', `/guilds/${groupId}/members/${userId}`);
    if (!response.ok) return fail(response.retcode, response.message);

    const member = response.data ?? {};
    return ok({
        group_id: groupId,
        user_id: str(member.user?.id ?? userId),
        nickname: str(member.nick ?? member.user?.username),
    });
}

/** 公会成员列表（单页最多 1000） */
export async function getGroupMemberList(ctx, params) {
    const groupId = str(params.group_id);
    if (!groupId) return fail(RetCode.BAD_PARAM, 'get_group_member_list 需要 group_id');

    const response = await ctx.rest.request('GET', `/guilds/${groupId}/members`, { query: { limit: 1000 } });
    if (!response.ok) return fail(response.retcode, response.message);

    const members = Array.isArray(response.data) ? response.data : [];
    return ok(
        members
            .filter((member) => member && member.user?.id !== undefined)
            .map((member) => ({
                group_id: groupId,
                user_id: str(member.user.id),
                nickname: str(member.nick ?? member.user.username),
            }))
    );
}

/** 修改公会名称 */
export async function setGroupName(ctx, params) {
    const groupId = str(params.group_id);
    const groupName = str(params.group_name);
    if (!groupId || !groupName) return fail(RetCode.BAD_PARAM, 'set_group_name 需要 group_id 与 group_name');

    const response = await ctx.rest.request('PATCH', `/guilds/${groupId}`, { body: { name: groupName } });
    if (!response.ok) return fail(response.retcode, response.message);
    return ok(null);
}

/** 退出公会 */
export async function leaveGroup(ctx, params) {
    const groupId = str(params.group_id);
    if (!groupId) return fail(RetCode.BAD_PARAM, 'leave_group 需要 group_id');

    const response = await ctx.rest.request('DELETE', `/users/@me/guilds/${groupId}`);
    if (!response.ok) return fail(response.retcode, response.message);
    return ok(null);
}

/** Discord 用户显示名：优先全局昵称，其次用户名 */
function userName(user) {
    if (typeof user?.global_name === 'string' && user.global_name) return user.global_name;
    if (typeof user?.username === 'string' && user.username) return user.username;
    return '';
}
