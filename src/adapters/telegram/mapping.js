import { ActionError } from '../../shared/errors.js';
import { RetCode } from '../../shared/retcode.js';
import { normalizeMessage, toAltMessage } from '../../shared/message/message.js';
import { seg } from '../../shared/message/segment.js';
import { newId, nowSeconds } from '../../shared/util.js';

/**
 * Telegram 与 OneBot v12 的双向映射
 *
 * 全部是纯函数，便于单测，也便于对照文档排查字段问题。
 *
 * 身份映射：
 * - private chat  → message.private（user_id = from.id）
 * - group / supergroup → message.group（group_id = chat.id）
 * - channel_post  → message.channel（约定 guild_id = channel_id = chat.id）
 */

// ── 入站 ────────────────────────────────────────────────────

/**
 * Telegram update → OneBot v12 事件
 * @param {any} update
 * @param {{ platform?: string }} [options]
 * @returns {any | null} null 表示该 update 无需上抛
 */
export function toV12Event(update, options = {}) {
    const platform = options.platform ?? 'telegram';
    if (!update || typeof update !== 'object') return null;

    if (update.callback_query) return mapCallbackQuery(update.callback_query, platform);

    const message = update.message ?? update.edited_message ?? update.channel_post;
    if (!message) return null;

    const isChannelPost = Boolean(update.channel_post);
    const chat = message.chat ?? {};
    const detailType = isChannelPost ? 'channel' : chat.type === 'private' ? 'private' : 'group';

    const event = {
        id: newId(),
        time: toSeconds(message.date),
        type: 'message',
        detail_type: detailType,
        sub_type: '',
        self: null, // 由适配器补齐（需要账号上下文）
        message_id: toId(message.message_id),
        message: segmentsFromMessage(message),
        user_id: toId(senderIdOf(message, chat)),
    };

    if (detailType === 'group') {
        event.group_id = toId(chat.id);
    }
    if (detailType === 'channel') {
        event.guild_id = toId(chat.id);
        event.channel_id = toId(chat.id);
    }

    event.alt_message = toAltMessage(event.message) || String(message.text ?? message.caption ?? '');
    if (update.edited_message) event['telegram.edited'] = true;

    const sender = message.from;
    if (sender?.username) event['telegram.username'] = sender.username;
    if (sender?.first_name) event['telegram.first_name'] = sender.first_name;
    if (chat.title) event['telegram.chat_title'] = chat.title;

    return event;
}

/** callback_query → 扩展通知事件 */
function mapCallbackQuery(query, platform) {
    const event = {
        id: newId(),
        time: nowSeconds(),
        type: 'notice',
        detail_type: 'telegram.callback_query',
        sub_type: '',
        self: null,
        user_id: toId(query.from?.id),
        message_id: toId(query.message?.message_id),
        'telegram.callback_query_id': String(query.id ?? ''),
        'telegram.data': String(query.data ?? ''),
    };
    if (query.message?.chat?.id !== undefined) {
        event['telegram.chat_id'] = toId(query.message.chat.id);
    }
    event['telegram.platform'] = platform;
    return event;
}

/**
 * 提取消息段
 *
 * 顺序：reply（如有）→ 文本与提及 → 媒体/其它附件
 * @param {any} message
 */
export function segmentsFromMessage(message) {
    const segments = [];

    if (message.reply_to_message?.message_id !== undefined) {
        segments.push(seg.reply(toId(message.reply_to_message.message_id)));
    }

    const text = message.text ?? message.caption ?? '';
    const entities = message.entities ?? message.caption_entities ?? [];
    segments.push(...textSegments(String(text), entities));

    for (const segment of attachmentSegments(message)) {
        segments.push(segment);
    }
    return segments;
}

/**
 * 按 entity 偏移切分文本，把 text_mention 转成 mention 段
 *
 * Telegram 的 offset/length 以 UTF-16 码元计，与 JS 字符串下标一致。
 * @param {string} text
 * @param {any[]} entities
 */
function textSegments(text, entities) {
    if (!text) return [];

    const mentions = (Array.isArray(entities) ? entities : [])
        .filter((entity) => entity?.type === 'text_mention' && entity.user?.id !== undefined)
        .sort((a, b) => a.offset - b.offset);

    const segments = [];
    let cursor = 0;
    for (const entity of mentions) {
        const start = Math.max(entity.offset ?? 0, cursor);
        const end = Math.min(start + (entity.length ?? 0), text.length);
        if (start >= end) continue;
        if (start > cursor) segments.push(seg.text(text.slice(cursor, start)));
        segments.push(seg.mention(toId(entity.user.id)));
        cursor = end;
    }
    if (cursor < text.length) segments.push(seg.text(text.slice(cursor)));
    return segments;
}

/** 媒体与其它附件 */
function attachmentSegments(message) {
    const segments = [];

    if (Array.isArray(message.photo) && message.photo.length) {
        // Telegram 会给出多个尺寸，取像素面积最大的一个
        const best = message.photo.reduce((prev, current) => {
            const area = (item) => (item.width ?? 0) * (item.height ?? 0);
            return area(current) > area(prev) ? current : prev;
        });
        segments.push(seg.image(toId(best.file_id)));
    }
    if (message.voice) segments.push(seg.voice(toId(message.voice.file_id)));
    if (message.audio) segments.push(seg.audio(toId(message.audio.file_id)));
    if (message.video) segments.push(seg.video(toId(message.video.file_id)));
    if (message.document) segments.push(seg.file(toId(message.document.file_id)));
    if (message.location) {
        segments.push(
            seg.location({
                latitude: Number(message.location.latitude ?? 0),
                longitude: Number(message.location.longitude ?? 0),
                title: String(message.location.title ?? ''),
                content: String(message.location.address ?? ''),
            })
        );
    }
    if (message.sticker) {
        segments.push({
            type: 'telegram.sticker',
            data: {
                file_id: toId(message.sticker.file_id),
                emoji: String(message.sticker.emoji ?? ''),
            },
        });
    }
    if (message.contact) {
        segments.push({
            type: 'telegram.contact',
            data: {
                user_id: toId(message.contact.user_id),
                phone_number: String(message.contact.phone_number ?? ''),
                first_name: String(message.contact.first_name ?? ''),
            },
        });
    }
    return segments;
}

// ── 出站 ────────────────────────────────────────────────────

/** HTML 特殊字符转义（sendMessage 使用 parse_mode=HTML） */
export function escapeHtml(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

/**
 * v12 消息 → Telegram 发送参数
 *
 * 返回三段信息：
 * - `text`：拼好的 HTML 文本（可能为空）
 * - `media`：需要单独调用的媒体动作，按出现顺序
 * - `replyTo`：reply 段给出的 message_id
 *
 * @param {unknown} message
 * @returns {{ text: string, media: Array<{ kind: string, data: Record<string, any> }>, replyTo: string | null }}
 */
export function buildOutgoing(message) {
    const normalized = normalizeMessage(message);
    let text = '';
    let replyTo = null;
    /** @type {Array<{ kind: string, data: Record<string, any> }>} */
    const media = [];

    for (const segment of normalized) {
        const data = segment.data ?? {};
        switch (segment.type) {
            case 'text':
                text += escapeHtml(data.text ?? '');
                break;

            case 'mention': {
                const userId = toId(data.user_id);
                // Telegram 只允许对数字 user id 建 tg:// 链接
                text += /^\d+$/.test(userId)
                    ? `<a href="tg://user?id=${userId}">@${escapeHtml(userId)}</a>`
                    : `@${escapeHtml(userId)}`;
                break;
            }

            case 'mention_all':
                text += '@all';
                break;

            case 'reply':
                replyTo = toId(data.message_id);
                break;

            case 'image':
                media.push({ kind: 'photo', data: { photo: toId(data.file_id) } });
                break;

            case 'voice':
                media.push({ kind: 'voice', data: { voice: toId(data.file_id) } });
                break;

            case 'audio':
                media.push({ kind: 'audio', data: { audio: toId(data.file_id) } });
                break;

            case 'video':
                media.push({ kind: 'video', data: { video: toId(data.file_id) } });
                break;

            case 'file':
                media.push({ kind: 'document', data: { document: toId(data.file_id) } });
                break;

            case 'location':
                media.push({
                    kind: 'location',
                    data: {
                        latitude: Number(data.latitude ?? 0),
                        longitude: Number(data.longitude ?? 0),
                    },
                });
                break;

            default:
                throw new ActionError(`Telegram 暂不支持消息段 ${segment.type}`, RetCode.UNSUPPORTED_SEGMENT);
        }
    }

    return { text, media, replyTo };
}

/** Telegram 媒体类型 → Bot API 方法名 */
export const MEDIA_METHODS = Object.freeze({
    photo: 'sendPhoto',
    voice: 'sendVoice',
    audio: 'sendAudio',
    video: 'sendVideo',
    document: 'sendDocument',
    location: 'sendLocation',
});

// ── 工具 ────────────────────────────────────────────────────

/** Telegram 时间为整数秒 */
function toSeconds(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : nowSeconds();
}

export function toId(value) {
    if (value === undefined || value === null) return '';
    return String(value);
}

/** 频道帖子的 from 可能缺失，回退到 sender_chat 或 chat 自身 */
function senderIdOf(message, chat) {
    return message.from?.id ?? message.sender_chat?.id ?? chat.id;
}
