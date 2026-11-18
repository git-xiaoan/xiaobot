import { normalizeMessage, toAltMessage } from '../../shared/message/message.js';
import { RetCode } from '../../shared/retcode.js';
import { ActionError } from '../../shared/errors.js';
import { newId, nowSeconds } from '../../shared/util.js';

/**
 * QQ 频道（QQ 开放平台机器人）↔ OneBot v12 映射
 *
 * 全部为纯函数，便于单测与文档对照。
 * QQ 频道的内容是文本加 `<@!id>` / `<#id>` 标记，没有通用消息段数组，
 * 因此入站需要把标记解析为 v12 消息段，出站再拼回文本。
 */

/** HTML 实体反转义（QQ 会对文本做转义） */
const ENTITIES = [
    ['&amp;', '&'],
    ['&lt;', '<'],
    ['&gt;', '>'],
    ['&quot;', '"'],
    ['&#39;', "'"],
];

function unescapeText(text) {
    let result = text;
    for (const [from, to] of ENTITIES) {
        result = result.split(from).join(to);
    }
    return result;
}

/** 出站媒体段只接受可直接访问的 URL（QQ 频道不做文件上传） */
const URL_PATTERN = /^https?:\/\//i;

/**
 * 解析 QQ 频道文本内容
 *
 * 支持的标记：
 * - `<@!123>` / `<@123>` → mention
 * - `<@everyone>` / `<@all>` → mention_all
 * - `<#123>` → 扩展段 `qqguild.channel_mention`
 *
 * 无法通用识别的表情标记（如 `<emoji:123>`、`<faceType=1,faceId=2>`）
 * 不匹配上述模式，会原样保留为文本，避免误判。
 *
 * @param {string} content
 * @returns {Array<{ type: string, data: Record<string, any> }>}
 */
export function parseContent(content) {
    const text = typeof content === 'string' ? content : '';
    const segments = [];
    const pattern = /<@!?([^>]*)>|<#([^>]*)>/g;
    let lastIndex = 0;
    let match = pattern.exec(text);

    while (match !== null) {
        if (match.index > lastIndex) {
            segments.push({ type: 'text', data: { text: unescapeText(text.slice(lastIndex, match.index)) } });
        }

        if (match[1] !== undefined) {
            const target = match[1].trim();
            if (target === 'everyone' || target === 'all') {
                segments.push({ type: 'mention_all', data: {} });
            } else if (target) {
                segments.push({ type: 'mention', data: { user_id: target } });
            } else {
                segments.push({ type: 'text', data: { text: match[0] } });
            }
        } else if (match[2] !== undefined) {
            const channelId = match[2].trim();
            if (channelId) {
                segments.push({ type: 'qqguild.channel_mention', data: { channel_id: channelId } });
            } else {
                segments.push({ type: 'text', data: { text: match[0] } });
            }
        }

        lastIndex = match.index + match[0].length;
        match = pattern.exec(text);
    }

    if (lastIndex < text.length) {
        segments.push({ type: 'text', data: { text: unescapeText(text.slice(lastIndex)) } });
    }
    return segments;
}

/**
 * 附件转消息段
 *
 * `content_type` 以 `image/` 开头视为图片，其余统一视为文件；
 * 两者都用附件的 `url` 作为 `file_id`。
 *
 * @param {any[]} attachments
 * @returns {Array<{ type: string, data: Record<string, any> }>}
 */
function parseAttachments(attachments) {
    const segments = [];
    if (!Array.isArray(attachments)) return segments;

    for (const attachment of attachments) {
        if (!attachment || typeof attachment !== 'object') continue;
        const url = String(attachment.url ?? '');
        if (!url) continue;

        const contentType = String(attachment.content_type ?? '');
        if (contentType.startsWith('image/')) {
            segments.push({ type: 'image', data: { file_id: url, 'qqguild.content_type': contentType } });
        } else {
            const data = { file_id: url, 'qqguild.content_type': contentType };
            if (attachment.filename) data.name = String(attachment.filename);
            segments.push({ type: 'file', data });
        }
    }
    return segments;
}

/** 事件时间：优先使用 QQ 的 ISO 时间戳，缺省回落到当前时间 */
function eventTime(d) {
    const raw = d?.timestamp;
    if (typeof raw === 'string' && raw) {
        const ms = Date.parse(raw);
        if (Number.isFinite(ms)) return ms / 1000;
    }
    if (typeof raw === 'number' && Number.isFinite(raw)) {
        return raw > 1e12 ? raw / 1000 : raw;
    }
    return nowSeconds();
}

/** 消息正文（reply 段前置，随后是内容与附件） */
function messageSegments(d) {
    const segments = [];
    const referenceId = d?.message_reference?.message_id;
    if (referenceId !== undefined && referenceId !== null && String(referenceId)) {
        segments.push({ type: 'reply', data: { message_id: String(referenceId) } });
    }
    segments.push(...parseContent(d?.content));
    segments.push(...parseAttachments(d?.attachments));
    return segments;
}

function mapMessage(dispatchType, d, base) {
    // DIRECT_MESSAGE_CREATE 语义上一定是私信；部分实现会带上私信虚拟 guild_id，
    // 因此不能只靠 guild_id 判断。其余事件按有无 guild_id 区分频道/私信。
    const isGuild = dispatchType !== 'DIRECT_MESSAGE_CREATE' && Boolean(d?.guild_id);
    const message = messageSegments(d);
    const event = {
        ...base,
        type: 'message',
        detail_type: isGuild ? 'channel' : 'private',
        // 私信用扩展子类型区分，避免与其它平台的 private 混淆
        sub_type: isGuild ? '' : 'qqguild.dm',
        message_id: String(d?.id ?? ''),
        message,
        alt_message: toAltMessage(message),
        user_id: String(d?.author?.id ?? ''),
    };

    if (isGuild) {
        event.guild_id = String(d.guild_id);
        event.channel_id = String(d.channel_id ?? '');
    } else if (d?.channel_id) {
        event['qqguild.channel_id'] = String(d.channel_id);
    }
    if (d?.author?.username) event['qqguild.username'] = String(d.author.username);
    event['qqguild.dispatch_type'] = dispatchType;
    return event;
}

function mapMember(d, base, detailType, subType) {
    if (!d?.guild_id) return null;
    return {
        ...base,
        type: 'notice',
        detail_type: detailType,
        sub_type: subType,
        group_id: String(d.guild_id),
        user_id: String(d.user?.id ?? ''),
    };
}

function mapDelete(d, base) {
    if (!d?.channel_id && !d?.message_id) return null;
    const event = {
        ...base,
        type: 'notice',
        detail_type: 'qqguild.message_delete',
        sub_type: '',
        message_id: String(d.message_id ?? ''),
        channel_id: String(d.channel_id ?? ''),
    };
    if (d.guild_id) event.guild_id = String(d.guild_id);
    if (d.op_user_id) event.user_id = String(d.op_user_id);
    return event;
}

/**
 * 网关 dispatch → v12 事件
 *
 * `READY` 由传输层处理（用于发现账号），这里返回 null。
 * 未识别的事件同样返回 null，由调用方忽略。
 *
 * @param {{ t?: string, d?: any, s?: number }} dispatch
 * @param {{ self?: { platform: string, user_id: string } }} options
 * @returns {any | null}
 */
export function mapDispatch(dispatch, options = {}) {
    const t = dispatch?.t;
    const d = dispatch?.d ?? {};
    const self = options.self;
    if (!t || !self?.platform || !self?.user_id) return null;

    const base = { id: newId(), time: eventTime(d), self: { platform: self.platform, user_id: self.user_id } };

    switch (t) {
        case 'AT_MESSAGE_CREATE':
        case 'MESSAGE_CREATE':
        case 'DIRECT_MESSAGE_CREATE':
            return mapMessage(t, d, base);

        case 'GUILD_MEMBER_ADD':
            return mapMember(d, base, 'group_member_increase', 'join');

        case 'GUILD_MEMBER_REMOVE':
            return mapMember(d, base, 'group_member_decrease', 'leave');

        case 'MESSAGE_DELETE':
            return mapDelete(d, base);

        default:
            return null;
    }
}

/**
 * v12 消息段 → QQ 频道文本内容
 *
 * 文本直接拼接；mention 还原为 `<@!id>`；mention_all 还原为 `<@everyone>`；
 * reply 单独返回，供调用方填入 `msg_id` / `msg_seq`；
 * 媒体段要求 `file_id` 是可访问 URL，否则报 10005。
 *
 * @param {unknown} message
 * @returns {{ content: string, replyId: string }}
 */
export function buildContent(message) {
    const segments = normalizeMessage(message);
    let content = '';
    let replyId = '';

    for (const segment of segments) {
        const data = segment.data ?? {};
        switch (segment.type) {
            case 'text':
                content += String(data.text ?? '');
                break;

            case 'mention':
                content += `<@!${data.user_id}>`;
                break;

            case 'mention_all':
                content += '<@everyone>';
                break;

            case 'reply':
                replyId = String(data.message_id ?? '');
                break;

            case 'image':
            case 'file':
            case 'video':
            case 'voice':
            case 'audio': {
                const fileId = String(data.file_id ?? '');
                if (!URL_PATTERN.test(fileId)) {
                    throw new ActionError(
                        `QQ 频道发送 ${segment.type} 需要公网 URL 作为 file_id，当前值不可用`,
                        RetCode.UNSUPPORTED_SEGMENT
                    );
                }
                content += fileId;
                break;
            }

            default:
                throw new ActionError(`QQ 频道不支持发送消息段 ${segment.type}`, RetCode.UNSUPPORTED_SEGMENT);
        }
    }

    return { content, replyId };
}
