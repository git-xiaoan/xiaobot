import { seg } from '../../../shared/message/segment.js';
import { buildGroupMessageDelete, buildMessageEvent, buildPrivateMessageDelete } from '../events.js';
import { bodyOf } from './parse.js';
import { parseBody } from './media.js';

/**
 * 消息相关指令：直接输入文本、`:say`、`:at`、`:reply`、`:recall`
 *
 * 正文里的 `[路径]` 会被解析成媒体段（见 `media.js`），
 * 因而不必为每种媒体单独提供指令。
 */

/** 发送正文：文本与 `[路径]` 标记可混排 */
export async function say(host, text) {
    const segments = await parseBody(text);
    if (!segments.length) return '用法：<任意文本>，可用 [路径] 插入图片 / 音频 / 视频';
    return emitSegments(host, segments);
}

/**
 * 发送 @ 消息
 *
 * `:at 20001 你好` → `[mention(20001), text(' 你好')]`
 * `:at all 你好`    → `[mention_all, text(' 你好')]`
 */
export async function sayWithMention(host, args, text) {
    const target = args[0];
    if (!target) return '用法：:at <user_id|all> <文本>';

    const body = await parseBody(bodyOf(text, 1));
    const segments = [target === 'all' ? seg.mentionAll() : seg.mention(target)];
    // 正文开头的文本段与分隔空格合并，段数与「@某 文本」的直觉一致
    if (body.length && body[0].type === 'text') {
        segments.push(seg.text(` ${body[0].data.text}`), ...body.slice(1));
    } else if (body.length) {
        segments.push(seg.text(' '), ...body);
    }

    return emitSegments(host, segments);
}

/** 发送引用回复 */
export async function sayWithReply(host, args, text) {
    const messageId = args[0];
    if (!messageId) return '用法：:reply <message_id> <文本>';

    const segments = [seg.reply(messageId), ...(await parseBody(bodyOf(text, 1)))];
    return emitSegments(host, segments);
}

/**
 * 上抛一条消息事件
 *
 * 不返回回显：入站日志由 `EventBus` 统一记录（`20001 -> 10000 (私聊): 内容`），
 * 控制台再打一遍会让同一条消息出现两次。
 * @param {any} host
 * @param {any[]} segments 消息段数组
 */
export function emitSegments(host, segments) {
    const context = host.getContext();
    const senderId = host.getSender();
    const sender = { user_id: senderId, nickname: nicknameOf(host, context, senderId) };
    // 群里的角色一并带上：插件靠它判管理员/群主（私聊没有角色概念）
    if (context.groupId) {
        const member = host.world.getMember(context.groupId, senderId);
        if (member?.role) sender.role = member.role;
    }

    const messageId = host.world.recordMessage({
        detail_type: context.detailType,
        group_id: context.groupId,
        user_id: senderId,
        sender,
        message: segments,
    });

    host.emit(
        buildMessageEvent(host.self, {
            detail_type: context.detailType,
            message_id: messageId,
            message: segments,
            user_id: senderId,
            group_id: context.groupId,
            guild_id: context.guildId,
            channel_id: context.channelId,
            sender,
        })
    );

    return '';
}

/** 取显示名：群里优先群名片，否则好友昵称 */
function nicknameOf(host, context, userId) {
    if (context.groupId) {
        const member = host.world.getMember(context.groupId, userId);
        if (member) return member.card || member.nickname;
    }
    return host.world.getFriend(userId).nickname;
}

/**
 * 撤回消息
 *
 * 不带参数时撤回「上一条」—— 用户刚发的或机器人刚回的。
 */
export function recall(host, args) {
    const messageId = args[0] ?? host.lastMessageId?.();
    if (!messageId) return '没有可撤回的消息';

    const found = host.world.getMessage(messageId);
    if (!found) return `未知消息 ${messageId}`;

    host.world.deleteMessage(messageId);

    if (found.group_id) {
        host.emit(
            buildGroupMessageDelete(host.self, {
                groupId: found.group_id,
                messageId,
                userId: found.user_id,
                operatorId: found.user_id,
            })
        );
        return `已撤回群 ${found.group_id} 的消息 ${messageId}`;
    }

    host.emit(buildPrivateMessageDelete(host.self, found.user_id, messageId));
    return `已撤回与 ${found.user_id} 的私聊消息 ${messageId}`;
}
