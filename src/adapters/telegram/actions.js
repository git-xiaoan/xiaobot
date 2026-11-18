import { fail, ok } from '../../action/response.js';
import { RetCode } from '../../shared/retcode.js';
import { nowSeconds, messageOf } from '../../shared/util.js';
import { MEDIA_METHODS, buildOutgoing, toId } from './mapping.js';
import { CHAT_OF_MESSAGE_KEY } from './constants.js';

/**
 * Telegram 出站动作
 *
 * 全部为纯函数：只依赖传入的 `ctx`，便于单测。
 * `ctx` 由适配器提供 `{ rest, storage }`。
 *
 * @typedef {{ rest: any, storage: any }} ActionContext
 */

/** 动作名 → 实现，适配器的 callAction 直接查表 */
export const ACTION_HANDLERS = Object.freeze({
    send_message: sendMessage,
    delete_message: deleteMessage,
    get_self_info: getSelfInfo,
    get_user_info: (ctx, params) => getChat(ctx, params.user_id, 'user_id'),
    get_group_info: (ctx, params) => getChat(ctx, params.group_id, 'group_id'),
    get_group_member_info: getGroupMember,
    set_group_name: setGroupName,
    leave_group: leaveGroup,
});

/** 记录 message_id → chat_id，供撤回使用 */
export function rememberChat(ctx, messageId, chatId) {
    if (!messageId || !chatId) return;
    ctx.storage?.set(CHAT_OF_MESSAGE_KEY(messageId), String(chatId));
}

/** 动作参数 → Telegram chat_id */
function resolveChatId(params) {
    if (params.detail_type === 'group') return toId(params.group_id);
    if (params.detail_type === 'channel') return toId(params.channel_id ?? params.guild_id);
    if (params.detail_type === 'private') return toId(params.user_id);
    // detail_type 缺省时按参数猜测，尽量容错
    return toId(params.user_id || params.group_id || params.channel_id);
}

/**
 * 发送消息
 *
 * 三种情况分别处理，避免「纯媒体也多发一条空文本」：
 * 1. 纯文本 → sendMessage
 * 2. 单段媒体 → 直接调用对应端点
 * 3. 混合 → 先发文本，再逐条发媒体
 */
export async function sendMessage(ctx, params) {
    const chatId = resolveChatId(params);
    if (!chatId) {
        return fail(RetCode.BAD_PARAM, 'send_message 缺少可用的会话 ID（user_id / group_id / channel_id）');
    }

    let outgoing;
    try {
        outgoing = buildOutgoing(params.message);
    } catch (error) {
        if (error instanceof Error && Number.isInteger(error.retcode)) {
            return fail(error.retcode, error.message);
        }
        return fail(RetCode.INTERNAL_HANDLER_ERROR, messageOf(error));
    }

    const { text, media, replyTo } = outgoing;
    if (!text && !media.length) {
        return fail(RetCode.BAD_PARAM, '消息内容为空');
    }

    /** @type {string | null} */
    let firstMessageId = null;
    const record = (result) => {
        const messageId = toId(result?.message_id);
        if (messageId) {
            rememberChat(ctx, messageId, chatId);
            if (!firstMessageId) firstMessageId = messageId;
        }
    };

    // 纯文本
    if (text && !media.length) {
        const body = { chat_id: chatId, text, parse_mode: 'HTML' };
        if (replyTo) body.reply_to_message_id = replyTo;
        const result = await ctx.rest.call('sendMessage', body);
        if (!result.ok) return fail(result.retcode, result.message);
        record(result.data);
        return ok({ message_id: firstMessageId, time: nowSeconds() });
    }

    // 纯媒体且只有一段：直接调用对应端点
    if (!text && media.length === 1) {
        const item = media[0];
        const body = { chat_id: chatId, ...item.data };
        if (replyTo) body.reply_to_message_id = replyTo;
        const result = await ctx.rest.call(MEDIA_METHODS[item.kind], body);
        if (!result.ok) return fail(result.retcode, result.message);
        record(result.data);
        return ok({ message_id: firstMessageId, time: nowSeconds() });
    }

    // 混合内容：先发文本，再逐条发媒体
    if (text) {
        const body = { chat_id: chatId, text, parse_mode: 'HTML' };
        if (replyTo) body.reply_to_message_id = replyTo;
        const result = await ctx.rest.call('sendMessage', body);
        if (!result.ok) return fail(result.retcode, result.message);
        record(result.data);
    }

    for (const item of media) {
        const result = await ctx.rest.call(MEDIA_METHODS[item.kind], { chat_id: chatId, ...item.data });
        if (!result.ok) return fail(result.retcode, result.message);
        record(result.data);
    }

    return ok({ message_id: firstMessageId, time: nowSeconds() });
}

/** 撤回消息 */
export async function deleteMessage(ctx, params) {
    const messageId = toId(params.message_id);
    if (!messageId) return fail(RetCode.BAD_PARAM, 'delete_message 缺少 message_id');

    const chatId = ctx.storage?.get(CHAT_OF_MESSAGE_KEY(messageId)) ?? null;
    if (!chatId) {
        return fail(
            RetCode.BAD_PARAM,
            `Telegram 撤回需要 chat_id，但本地没有 message_id=${messageId} 的缓存（仅能撤回本进程收发过的消息）`
        );
    }

    const result = await ctx.rest.call('deleteMessage', {
        chat_id: chatId,
        message_id: Number(messageId),
    });
    if (!result.ok) return fail(result.retcode, result.message);
    ctx.storage?.delete(CHAT_OF_MESSAGE_KEY(messageId));
    return ok(null);
}

/** 机器人自身信息 */
export async function getSelfInfo(ctx) {
    const result = await ctx.rest.call('getMe', {});
    if (!result.ok) return fail(result.retcode, result.message);
    const data = result.data ?? {};
    return ok({ user_id: toId(data.id), name: String(data.username ?? data.first_name ?? '') });
}

/**
 * 用户与群都用 getChat，只是入参与出参字段不同
 * @param {ActionContext} ctx
 * @param {any} idValue
 * @param {'user_id' | 'group_id'} idKey
 */
export async function getChat(ctx, idValue, idKey) {
    const id = toId(idValue);
    if (!id) return fail(RetCode.BAD_PARAM, `缺少 ${idKey}`);

    const result = await ctx.rest.call('getChat', { chat_id: id });
    if (!result.ok) return fail(result.retcode, result.message);

    const data = result.data ?? {};
    const name = String(data.username ?? data.first_name ?? data.title ?? '');
    return ok(idKey === 'user_id' ? { user_id: id, name } : { group_id: id, group_name: name });
}

/** 群成员信息 */
export async function getGroupMember(ctx, params) {
    const groupId = toId(params.group_id);
    const userId = toId(params.user_id);
    if (!groupId || !userId) return fail(RetCode.BAD_PARAM, '缺少 group_id 或 user_id');

    const result = await ctx.rest.call('getChatMember', { chat_id: groupId, user_id: Number(userId) });
    if (!result.ok) return fail(result.retcode, result.message);

    const user = result.data?.user ?? {};
    return ok({
        group_id: groupId,
        user_id: userId,
        nickname: String(user.first_name ?? user.username ?? ''),
    });
}

/** 修改群名称 */
export async function setGroupName(ctx, params) {
    const groupId = toId(params.group_id);
    if (!groupId) return fail(RetCode.BAD_PARAM, '缺少 group_id');

    const result = await ctx.rest.call('setChatTitle', {
        chat_id: groupId,
        title: String(params.group_name ?? ''),
    });
    if (!result.ok) return fail(result.retcode, result.message);
    return ok(null);
}

/** 退出群 */
export async function leaveGroup(ctx, params) {
    const groupId = toId(params.group_id);
    if (!groupId) return fail(RetCode.BAD_PARAM, '缺少 group_id');

    const result = await ctx.rest.call('leaveChat', { chat_id: groupId });
    if (!result.ok) return fail(result.retcode, result.message);
    return ok(null);
}
