/**
 * OneBot v11 → v12：入站翻译
 *
 * 消息段与事件两个方向，全部为纯函数，便于单测与文档对照。
 * 参见 docs/design/05-adapter-mapping.md 的映射表。
 */
import { toAltMessage } from '../../../shared/message/message.js';
import { newId } from '../../../shared/util.js';
import { toId, parseCqString, toSeconds } from './common.js';

// ── 消息段：v11 → v12 ───────────────────────────────────────

/**
 * @param {any} message v11 的 message 字段（数组或 CQ 字符串）
 * @returns {Array<{ type: string, data: Record<string, any> }>}
 */
export function segmentsFromV11(message) {
    if (message === undefined || message === null) return [];
    // CQ 码字符串同样需要走一遍类型映射，否则会漏掉 at → mention 等转换
    if (typeof message === 'string') return parseCqString(message).map(segmentFromV11).filter(Boolean);
    if (!Array.isArray(message)) return [];

    return message.map((segment) => segmentFromV11(segment)).filter(Boolean);
}

function segmentFromV11(segment) {
    if (!segment || typeof segment !== 'object') return null;
    const type = String(segment.type ?? '');
    const data = segment.data ?? {};

    switch (type) {
        case 'text':
            return { type: 'text', data: { text: String(data.text ?? '') } };

        case 'at':
            if (String(data.qq) === 'all') return { type: 'mention_all', data: {} };
            return { type: 'mention', data: { user_id: toId(data.qq) } };

        case 'image':
        case 'mface': {
            const mapped = { type: 'image', data: { file_id: String(data.file ?? data.url ?? '') } };
            if (data.url) mapped.data['qq.url'] = data.url;
            if (data.summary) mapped.data['qq.summary'] = data.summary;
            if (type === 'mface') mapped.data['qq.mface'] = true;
            return mapped;
        }

        case 'record':
            return { type: 'voice', data: { file_id: String(data.file ?? data.url ?? '') } };

        case 'video':
            return { type: 'video', data: { file_id: String(data.file ?? data.url ?? '') } };

        case 'file': {
            // NapCat 会把文件信息拆成 file_id / file_name / file_size 等多个字段
            const fileId = String(data.file_id ?? data.id ?? data.file ?? data.url ?? '');
            const mapped = { type: 'file', data: { file_id: fileId } };
            const name = String(data.file_name ?? data.name ?? '').trim();
            if (name) mapped.data.name = name;
            if (data.file_size != null) mapped.data['qq.file_size'] = String(data.file_size);
            if (data.busid != null) mapped.data.busid = String(data.busid);
            if (data.url) mapped.data['qq.url'] = data.url;
            return mapped;
        }

        case 'reply':
            return { type: 'reply', data: { message_id: toId(data.id) } };

        case 'location':
            return {
                type: 'location',
                data: {
                    latitude: Number(data.lat ?? 0),
                    longitude: Number(data.lon ?? 0),
                    title: String(data.title ?? ''),
                    content: String(data.content ?? ''),
                },
            };

        default:
            // 其余按扩展段透传，保留 qq 前缀
            return { type: `qq.${type}`, data: { ...data } };
    }
}

// ── 事件：v11 → v12 ────────────────────────────────────────

/**
 * @param {any} raw v11 事件
 * @param {{ platform?: string }} [options]
 * @returns {any | null} null 表示该事件无需上抛
 */
export function toV12Event(raw, options = {}) {
    const platform = options.platform ?? 'qq';
    const self = { platform, user_id: toId(raw?.self_id) };

    switch (raw?.post_type) {
        case 'message':
            return mapMessageEvent(raw, self);
        // 本账号发出消息的回执，不是入站消息（user_id 是自己，接收方在 target_id）
        case 'message_sent':
            return null;
        case 'notice':
            return mapNoticeEvent(raw, self);
        case 'request':
            return mapRequestEvent(raw, self);
        case 'meta_event':
            return mapMetaEvent(raw, self);
        default:
            return null;
    }
}

function baseEvent(raw, self, type, detailType, subType = '') {
    return {
        id: newId(),
        time: toSeconds(raw.time),
        type,
        detail_type: detailType,
        sub_type: subType,
        self,
    };
}

function mapMessageEvent(raw, self) {
    const messageType = raw.message_type;
    const detailType = messageType === 'group' ? 'group' : messageType === 'guild' ? 'channel' : 'private';

    const message = segmentsFromV11(raw.message);
    const event = baseEvent(raw, self, 'message', detailType, raw.sub_type ?? '');

    event.message_id = toId(raw.message_id);
    event.message = message;
    event.alt_message = typeof raw.raw_message === 'string' ? raw.raw_message : toAltMessage(message);
    event.user_id = toId(raw.user_id ?? raw.sender?.user_id);

    if (detailType === 'group') {
        event.group_id = toId(raw.group_id);
    } else if (detailType === 'channel') {
        event.guild_id = toId(raw.guild_id);
        event.channel_id = toId(raw.channel_id);
    }

    if (raw.sender?.nickname) event['qq.nickname'] = raw.sender.nickname;
    if (raw.sender?.card) event['qq.card'] = raw.sender.card;
    if (raw.sender?.role) event['qq.role'] = raw.sender.role;
    if (raw.anonymous) event['qq.anonymous'] = raw.anonymous;
    event['qq.message_type'] = messageType;
    return event;
}

function mapNoticeEvent(raw, self) {
    const noticeType = raw.notice_type;

    switch (noticeType) {
        case 'friend_add': {
            const event = baseEvent(raw, self, 'notice', 'friend_increase');
            event.user_id = toId(raw.user_id);
            return event;
        }
        case 'friend_recall': {
            const event = baseEvent(raw, self, 'notice', 'private_message_delete');
            event.message_id = toId(raw.message_id);
            event.user_id = toId(raw.user_id);
            return event;
        }
        case 'group_increase': {
            const subType = raw.sub_type === 'invite' ? 'invite' : 'join';
            const event = baseEvent(raw, self, 'notice', 'group_member_increase', subType);
            event.group_id = toId(raw.group_id);
            event.user_id = toId(raw.user_id);
            event.operator_id = toId(raw.operator_id);
            return event;
        }
        case 'group_decrease': {
            const subType = raw.sub_type === 'kick' || raw.sub_type === 'kick_me' ? 'kick' : 'leave';
            const event = baseEvent(raw, self, 'notice', 'group_member_decrease', subType);
            event.group_id = toId(raw.group_id);
            event.user_id = toId(raw.user_id);
            event.operator_id = toId(raw.operator_id);
            return event;
        }
        case 'group_recall': {
            const event = baseEvent(raw, self, 'notice', 'group_message_delete', 'recall');
            event.group_id = toId(raw.group_id);
            event.message_id = toId(raw.message_id);
            event.user_id = toId(raw.user_id);
            event.operator_id = toId(raw.operator_id);
            return event;
        }
        default: {
            // 其余通知按扩展事件上抛，保留 qq 前缀
            const event = baseEvent(raw, self, 'notice', `qq.${noticeType}`, raw.sub_type ?? '');
            if (raw.group_id !== undefined) event.group_id = toId(raw.group_id);
            if (raw.user_id !== undefined) event.user_id = toId(raw.user_id);
            if (raw.operator_id !== undefined) event.operator_id = toId(raw.operator_id);
            if (raw.target_id !== undefined) event.target_id = toId(raw.target_id);
            if (raw.duration !== undefined) event['qq.duration'] = raw.duration;
            if (raw.file) event['qq.file'] = raw.file;
            return event;
        }
    }
}

function mapRequestEvent(raw, self) {
    const requestType = raw.request_type === 'group' ? 'group' : 'friend';
    const event = baseEvent(raw, self, 'request', requestType, raw.sub_type ?? '');
    event.user_id = toId(raw.user_id);
    if (requestType === 'group') event.group_id = toId(raw.group_id);
    event.comment = String(raw.comment ?? '');
    event.flag = String(raw.flag ?? '');
    return event;
}

function mapMetaEvent(raw, self) {
    const metaType = raw.meta_event_type;

    if (metaType === 'heartbeat') {
        const event = baseEvent(raw, self, 'meta', 'heartbeat');
        event.interval = Number(raw.interval ?? 0);
        return event;
    }
    if (metaType === 'lifecycle') {
        if (raw.sub_type === 'disable') return null;
        const event = baseEvent(raw, self, 'meta', 'connect');
        // meta.connect 描述实现端自身，不挂账号身份
        delete event.self;
        event.version = { impl: 'onebot11', onebot_version: '11' };
        return event;
    }
    return null;
}
