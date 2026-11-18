import { fail, ok } from '../../action/response.js';
import { RetCode } from '../../shared/retcode.js';
import { buildContent } from './mapping.js';
import { secondsOf } from './rest.js';
import { MESSAGE_CHANNEL_KEY } from './constants.js';

/**
 * QQ 频道出站动作
 *
 * 全部为纯函数：只依赖传入的 `ctx`，便于单测。
 * `ctx` 由适配器提供 `{ rest, storage }`。
 *
 * 注意：`QqGuildRest.request` 在失败时**抛异常**（与 Discord 的返回式不同），
 * 因此这里不做 `response.ok` 判断，由适配器的 callAction 统一 catch。
 *
 * @typedef {{ rest: any, storage: any }} ActionContext
 */

/** 动作名 → 实现，适配器的 callAction 直接查表 */
export const ACTION_HANDLERS = Object.freeze({
    send_message: sendMessage,
    delete_message: deleteMessage,
    get_self_info: getSelfInfo,
    get_group_info: getGroupInfo,
    get_group_list: getGroupList,
    get_group_member_info: getGroupMemberInfo,
    get_group_member_list: getGroupMemberList,
});

/** 记录 message_id → channel_id，供撤回回查 */
export function rememberChannel(ctx, messageId, channelId) {
    if (!messageId || !channelId) return;
    ctx.storage?.set(MESSAGE_CHANNEL_KEY(messageId), String(channelId));
}

/** 取字符串参数，缺省返回空串 */
function str(value) {
    return value === undefined || value === null ? '' : String(value);
}

/**
 * 发送消息
 *
 * QQ 频道无「群聊」概念，`detail_type=group` 明确拒绝；
 * 缺省时按参数推断（有 channel_id 走频道，有 user_id 走私信）。
 */
export async function sendMessage(ctx, params) {
    const detailType = typeof params.detail_type === 'string' ? params.detail_type : '';
    if (detailType === 'group') {
        return fail(RetCode.UNSUPPORTED_PARAM, 'QQ 频道适配器不支持群聊消息（group）');
    }

    const inferred = params.channel_id ? 'channel' : params.user_id ? 'private' : '';
    const target = detailType || inferred;
    if (target !== 'channel' && target !== 'private') {
        return fail(RetCode.UNSUPPORTED_PARAM, `QQ 频道适配器不支持 detail_type=${detailType || '(空)'}`);
    }

    const { content, replyId } = buildContent(params.message);
    if (!content) return fail(RetCode.BAD_PARAM, '消息内容为空');

    const extra = {};
    if (replyId) {
        extra.msg_id = replyId;
        // 被动回复需要 msg_seq，固定使用 1
        extra.msg_seq = 1;
    }

    if (target === 'channel') {
        const channelId = str(params.channel_id);
        if (!channelId) return fail(RetCode.BAD_PARAM, 'send_message(channel) 需要 channel_id');

        const data = await ctx.rest.request('POST', `/channels/${encodeURIComponent(channelId)}/messages`, {
            content,
            ...extra,
        });
        const messageId = str(data?.id);
        rememberChannel(ctx, messageId, channelId);
        return ok({ message_id: messageId, time: secondsOf(data?.timestamp) });
    }

    const userId = str(params.user_id);
    if (!userId) return fail(RetCode.BAD_PARAM, 'send_message(private) 需要 user_id');

    const data = await ctx.rest.request('POST', `/v2/users/${encodeURIComponent(userId)}/messages`, {
        content,
        msg_type: 0,
        ...extra,
    });
    return ok({ message_id: str(data?.id), time: secondsOf(data?.timestamp) });
}

/** 撤回消息（频道消息隐藏） */
export async function deleteMessage(ctx, params) {
    const messageId = str(params.message_id);
    if (!messageId) return fail(RetCode.BAD_PARAM, 'delete_message 需要 message_id');

    let channelId = str(params.channel_id);
    if (!channelId) channelId = str(ctx.storage?.get(MESSAGE_CHANNEL_KEY(messageId)));
    if (!channelId) {
        return fail(RetCode.BAD_PARAM, 'delete_message 缺少 channel_id，且缓存中没有该消息的频道信息');
    }

    await ctx.rest.request(
        'DELETE',
        `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`
    );
    return ok(null);
}

/** 机器人自身信息 */
export async function getSelfInfo(ctx) {
    const data = await ctx.rest.request('GET', '/users/@me');
    return ok({ user_id: str(data?.id), name: str(data?.username ?? data?.nickname) });
}

/** 频道（guild）信息 */
export async function getGroupInfo(ctx, params) {
    const groupId = str(params.group_id);
    if (!groupId) return fail(RetCode.BAD_PARAM, 'get_group_info 需要 group_id');

    const data = await ctx.rest.request('GET', `/guilds/${encodeURIComponent(groupId)}`);
    return ok({ group_id: str(data?.id ?? groupId), group_name: str(data?.name) });
}

/** 频道（guild）列表 */
export async function getGroupList(ctx) {
    const data = await ctx.rest.request('GET', '/users/@me/guilds');
    const list = Array.isArray(data) ? data : [];
    return ok(list.map((guild) => ({ group_id: str(guild?.id), group_name: str(guild?.name) })));
}

/** 频道成员信息 */
export async function getGroupMemberInfo(ctx, params) {
    const groupId = str(params.group_id);
    const userId = str(params.user_id);
    if (!groupId || !userId) return fail(RetCode.BAD_PARAM, 'get_group_member_info 需要 group_id 与 user_id');

    const data = await ctx.rest.request(
        'GET',
        `/guilds/${encodeURIComponent(groupId)}/members/${encodeURIComponent(userId)}`
    );
    return ok({
        group_id: groupId,
        user_id: str(data?.user?.id ?? userId),
        nickname: str(data?.nick ?? data?.user?.username),
    });
}

/** 频道成员列表（单页上限 1000） */
export async function getGroupMemberList(ctx, params) {
    const groupId = str(params.group_id);
    if (!groupId) return fail(RetCode.BAD_PARAM, 'get_group_member_list 需要 group_id');

    const data = await ctx.rest.request('GET', `/guilds/${encodeURIComponent(groupId)}/members?limit=1000`);
    const list = Array.isArray(data) ? data : Array.isArray(data?.members) ? data.members : [];
    return ok(
        list.map((member) => ({
            group_id: groupId,
            user_id: str(member?.user?.id ?? member?.user_id),
            nickname: str(member?.nick ?? member?.user?.username),
        }))
    );
}
