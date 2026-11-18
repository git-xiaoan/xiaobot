import { normalizeMessage, toAltMessage } from '../../shared/message/message.js';
import { RetCode } from '../../shared/retcode.js';
import { newId, nowSeconds } from '../../shared/util.js';
import { logger } from '../../shared/logger/logger.js';

/** Discord 单条消息的 content 上限（字符） */
const DISCORD_CONTENT_LIMIT = 2000;

/**
 * Discord 文本中的特殊标记
 *
 * 依次匹配：用户提及（含 `!` 形式）、角色提及、频道提及、自定义表情（含动画表情）。
 * 命名分组不便在可复用的全局正则中使用，这里用位置分组区分：
 * 1=user_id 2=role_id 3=channel_id 4='a' 或空 5=表情名 6=表情 id
 */
const TOKEN_PATTERN = /<@!?(\d+)>|<@&(\d+)>|<#(\d+)>|<(a?):([A-Za-z0-9_]+):(\d+)>/g;

/**
 * Discord 时间戳 → Unix 秒
 *
 * 兼容 ISO 字符串、秒级整数与毫秒级整数。
 * @param {unknown} value
 */
export function timestampToSeconds(value) {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value > 1e12 ? value / 1000 : value;
    }
    if (typeof value === 'string' && value) {
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed)) return parsed / 1000;
    }
    return nowSeconds();
}

/**
 * 把 Discord 的 content 解析为 OneBot v12 消息段
 *
 * 普通文本合并为 text 段；无法识别的 markdown 原样保留在 text 中。
 * @param {unknown} content
 * @returns {Array<{ type: string, data: Record<string, any> }>}
 */
export function parseContent(content) {
    const text = typeof content === 'string' ? content : '';
    const segments = [];

    TOKEN_PATTERN.lastIndex = 0;
    let lastIndex = 0;
    let match = TOKEN_PATTERN.exec(text);

    while (match !== null) {
        if (match.index > lastIndex) {
            segments.push({ type: 'text', data: { text: text.slice(lastIndex, match.index) } });
        }

        const userId = match[1];
        const roleId = match[2];
        const channelId = match[3];
        const animated = match[4];
        const emojiName = match[5];
        const emojiId = match[6];

        if (userId) {
            segments.push({ type: 'mention', data: { user_id: userId } });
        } else if (roleId) {
            segments.push({ type: 'discord.role_mention', data: { role_id: roleId } });
        } else if (channelId) {
            segments.push({ type: 'discord.channel_mention', data: { channel_id: channelId } });
        } else if (emojiId) {
            segments.push({
                type: 'discord.emoji',
                data: { emoji_id: emojiId, name: emojiName ?? '', animated: animated === 'a' },
            });
        }

        lastIndex = match.index + match[0].length;
        match = TOKEN_PATTERN.exec(text);
    }

    if (lastIndex < text.length) {
        segments.push({ type: 'text', data: { text: text.slice(lastIndex) } });
    }
    return segments;
}

/**
 * 附件 → 消息段
 *
 * `file_id` 选择附件的 CDN URL（而非 attachment.id）：Discord 的 CDN URL 自带签名，
 * 但可以直接回流给 send_message 使用；若没有 URL 才退回 id。
 * 原始 id 保留在扩展字段 `discord.attachment_id` 中便于排查。
 * @param {any[]} attachments
 */
function segmentsFromAttachments(attachments) {
    const segments = [];
    if (!Array.isArray(attachments)) return segments;

    for (const attachment of attachments) {
        if (!attachment || typeof attachment !== 'object') continue;
        const id = attachment.id === undefined ? '' : String(attachment.id);
        const url = typeof attachment.url === 'string' ? attachment.url : '';
        const fileId = url || id;
        if (!fileId) continue;

        const contentType = typeof attachment.content_type === 'string' ? attachment.content_type : '';
        const name = typeof attachment.filename === 'string' ? attachment.filename : '';

        if (contentType.startsWith('image/')) {
            const data = { file_id: fileId };
            if (id) data['discord.attachment_id'] = id;
            if (name) data.name = name;
            segments.push({ type: 'image', data });
        } else {
            const data = { file_id: fileId };
            if (name) data.name = name;
            segments.push({ type: 'file', data });
        }
    }
    return segments;
}

/**
 * 构造事件公共字段
 * @param {any} data
 * @param {{ platform: string, selfId: string }} options
 * @param {'message' | 'notice'} type
 * @param {string} detailType
 * @param {string} [subType]
 */
function baseEvent(data, options, type, detailType, subType = '') {
    return {
        id: newId(),
        time: timestampToSeconds(data?.timestamp),
        type,
        detail_type: detailType,
        sub_type: subType,
        self: { platform: options.platform, user_id: options.selfId },
    };
}

/**
 * MESSAGE_CREATE → message.channel / message.private
 * @param {any} raw
 * @param {{ platform?: string, selfId?: string }} [options]
 */
function messageFromDiscord(raw, options = {}) {
    const platform = options.platform ?? 'discord';
    const selfId = String(options.selfId ?? '');
    const author = raw?.author ?? {};
    const guildId = raw?.guild_id ? String(raw.guild_id) : '';
    const channelId = raw?.channel_id ? String(raw.channel_id) : '';

    /** @type {Array<{ type: string, data: Record<string, any> }>} */
    const message = [];

    // 被回复的消息放在最前面，符合 v12 reply 段的约定
    if (raw?.referenced_message?.id) {
        const reply = { message_id: String(raw.referenced_message.id) };
        if (raw.referenced_message.author?.id !== undefined) {
            reply.user_id = String(raw.referenced_message.author.id);
        }
        message.push({ type: 'reply', data: reply });
    }

    message.push(...parseContent(raw?.content));
    message.push(...segmentsFromAttachments(raw?.attachments));

    const detailType = guildId ? 'channel' : 'private';
    const event = baseEvent(raw, { platform, selfId }, 'message', detailType);

    event.message_id = raw?.id === undefined ? '' : String(raw.id);
    event.message = message;
    event.alt_message = toAltMessage(message);
    event.user_id = author.id === undefined ? '' : String(author.id);

    if (detailType === 'channel') {
        event.guild_id = guildId;
        event.channel_id = channelId;
    } else {
        // 私聊事件在 v12 中按 user_id 路由；DM 的 channel_id 以扩展字段保留，便于回复
        event['discord.channel_id'] = channelId;
    }

    if (typeof author.username === 'string' && author.username) event['discord.username'] = author.username;
    if (raw?.webhook_id) event['discord.webhook_id'] = String(raw.webhook_id);
    return event;
}

/**
 * MESSAGE_DELETE → notice.discord.message_delete（扩展 notice）
 * @param {any} raw
 * @param {{ platform?: string, selfId?: string }} [options]
 */
function deletionNotice(raw, options = {}) {
    const platform = options.platform ?? 'discord';
    const selfId = String(options.selfId ?? '');
    const event = baseEvent(raw, { platform, selfId }, 'notice', 'discord.message_delete');

    event.channel_id = raw?.channel_id === undefined ? '' : String(raw.channel_id);
    event.message_id = raw?.id === undefined ? '' : String(raw.id);
    if (raw?.guild_id) event.guild_id = String(raw.guild_id);
    return event;
}

/**
 * 公会成员变动 → notice.group_member_increase / group_member_decrease
 * @param {any} raw
 * @param {{ platform?: string, selfId?: string }} options
 * @param {string} detailType
 * @param {string} subType
 */
function memberNotice(raw, options, detailType, subType) {
    const platform = options.platform ?? 'discord';
    const selfId = String(options.selfId ?? '');
    const event = baseEvent(raw, { platform, selfId }, 'notice', detailType, subType);

    event.group_id = raw?.guild_id === undefined ? '' : String(raw.guild_id);
    event.user_id = raw?.user?.id === undefined ? '' : String(raw.user.id);
    if (typeof raw?.user?.username === 'string' && raw.user.username) {
        event['discord.username'] = raw.user.username;
    }
    return event;
}

/**
 * Discord Gateway 事件 → OneBot v12 事件
 *
 * 纯函数，返回 null 表示该事件无需上抛。
 * @param {{ t?: string, d?: any }} packet
 * @param {{ platform?: string, selfId?: string }} [options]
 * @returns {any | null}
 */
export function mapDiscordEvent(packet, options = {}) {
    const data = packet?.d;

    switch (packet?.t) {
        case 'MESSAGE_CREATE':
            return messageFromDiscord(data, options);

        case 'MESSAGE_UPDATE':
            // 编辑事件只携带变化字段，无法还原成 v12 的完整 message 事件；
            // v12 也没有 message.update 语义，因此直接忽略。
            return null;

        case 'MESSAGE_DELETE':
            return deletionNotice(data, options);

        case 'GUILD_MEMBER_ADD':
            return memberNotice(data, options, 'group_member_increase', 'join');

        case 'GUILD_MEMBER_REMOVE':
            return memberNotice(data, options, 'group_member_decrease', 'leave');

        default:
            return null;
    }
}

/** 是否是可直接放进 Discord content 的 URL */
function isHttpUrl(value) {
    return typeof value === 'string' && /^https?:\/\//i.test(value);
}

/**
 * OneBot v12 消息段 → Discord content
 *
 * 简化策略：
 * - text / mention / mention_all 直接拼进 content
 * - image / file / video 只支持 URL 形式，附加到 content 末尾（Discord 会自动展开）
 * - 其它段一律返回失败，避免静默丢内容
 * @param {unknown} message
 * @param {{ maxLength?: number }} [options]
 * @returns {{ ok: true, content: string } | { ok: false, retcode: number, message: string }}
 */
export function buildOutboundContent(message, options = {}) {
    const maxLength = options.maxLength ?? DISCORD_CONTENT_LIMIT;
    const segments = normalizeMessage(message);

    let content = '';
    for (const segment of segments) {
        const data = segment.data ?? {};

        switch (segment.type) {
            case 'text':
                content += String(data.text ?? '');
                break;

            case 'mention':
                content += `<@${data.user_id}>`;
                break;

            case 'mention_all':
                content += '@everyone';
                break;

            case 'image':
            case 'file':
            case 'video': {
                const fileId = String(data.file_id ?? '');
                if (!isHttpUrl(fileId)) {
                    return {
                        ok: false,
                        retcode: RetCode.UNSUPPORTED_SEGMENT,
                        message: `Discord 仅支持通过 URL 发送 ${segment.type} 段`,
                    };
                }
                if (content && !content.endsWith(' ')) content += ' ';
                content += fileId;
                break;
            }

            default:
                return {
                    ok: false,
                    retcode: RetCode.UNSUPPORTED_SEGMENT,
                    message: `Discord 不支持出站消息段 ${segment.type}`,
                };
        }
    }

    if (content.length > maxLength) {
        logger.warn(`Discord 消息长度 ${content.length} 超过 ${maxLength}，已截断`);
        content = content.slice(0, maxLength);
    }
    return { ok: true, content };
}
