/**
 * OneBot v12 → v11：出站翻译
 *
 * 消息段、动作与响应三个方向，全部为纯函数。
 * 参见 docs/design/05-adapter-mapping.md 的映射表。
 */
import { ActionError } from '../../../shared/errors.js';
import { RetCode } from '../../../shared/retcode.js';
import { normalizeMessage } from '../../../shared/message/message.js';
import { escapeCq, toId } from './common.js';

// ── 消息段：v12 → v11 ───────────────────────────────────────

/**
 * @param {Array<{ type: string, data: Record<string, any> }>} message
 * @returns {Array<{ type: string, data: Record<string, any> }>}
 */
export function messageToV11(message) {
    // v12 允许动作参数里的 message 是字符串 / 单段 / 数组，统一归一化后再映射
    return normalizeMessage(message).map((segment) => segmentToV11(segment));
}

function segmentToV11(segment) {
    const data = segment?.data ?? {};
    switch (segment?.type) {
        case 'text':
            return { type: 'text', data: { text: String(data.text ?? '') } };

        case 'mention':
            return { type: 'at', data: { qq: toId(data.user_id) } };

        case 'mention_all':
            return { type: 'at', data: { qq: 'all' } };

        case 'image':
            return { type: 'image', data: { file: String(data.file_id ?? '') } };

        case 'voice':
            return { type: 'record', data: { file: String(data.file_id ?? '') } };

        case 'video':
            return { type: 'video', data: { file: String(data.file_id ?? '') } };

        case 'file':
            return { type: 'file', data: { file: String(data.file_id ?? '') } };

        case 'reply':
            return { type: 'reply', data: { id: toId(data.message_id) } };

        case 'location':
            return {
                type: 'location',
                data: {
                    lat: Number(data.latitude ?? 0),
                    lon: Number(data.longitude ?? 0),
                    title: String(data.title ?? ''),
                    content: String(data.content ?? ''),
                },
            };

        default: {
            const type = String(segment?.type ?? '');
            if (type.startsWith('qq.')) {
                const origin = type.slice(3);
                const payload = { ...data };
                delete payload['qq.url'];
                delete payload['qq.summary'];
                delete payload['qq.mface'];
                return { type: origin, data: payload };
            }
            throw new ActionError(`无法映射到 OneBot v11 的消息段: ${type}`, RetCode.UNSUPPORTED_SEGMENT);
        }
    }
}

/**
 * 生成 CQ 码字符串
 *
 * 仅用于「只接受字符串消息」的实现端。标准 onebot11 动作走
 * `messageToV11()` 的段数组形式，本函数不参与主链路。
 */
export function toCqString(message) {
    return messageToV11(message)
        .map((segment) => {
            const data = segment.data ?? {};
            const params = Object.entries(data)
                .filter(([, value]) => value !== undefined && value !== null && value !== '')
                .map(([key, value]) => `${key}=${escapeCq(String(value))}`)
                .join(',');
            if (segment.type === 'text') return escapeCq(String(data.text ?? ''));
            return params ? `[CQ:${segment.type},${params}]` : `[CQ:${segment.type}]`;
        })
        .join('');
}

// ── 动作：v12 → v11 ───────────────────────────────────────

/**
 * @param {string} action
 * @param {Record<string, any>} params
 * @returns {{ action: string, params: Record<string, any> }}
 */
export function toV11Action(action, params = {}) {
    switch (action) {
        case 'send_message': {
            const { detail_type: detailType, message, user_id, group_id, guild_id, channel_id } = params;
            const v11Message = messageToV11(message);

            if (detailType === 'private') {
                return { action: 'send_private_msg', params: { user_id: toId(user_id), message: v11Message } };
            }
            if (detailType === 'group') {
                return { action: 'send_group_msg', params: { group_id: toId(group_id), message: v11Message } };
            }
            if (detailType === 'channel') {
                return {
                    action: 'send_guild_channel_msg',
                    params: { guild_id: toId(guild_id), channel_id: toId(channel_id), message: v11Message },
                };
            }
            return {
                action: 'send_msg',
                params: {
                    message_type: detailType,
                    user_id: toId(user_id),
                    group_id: toId(group_id),
                    message: v11Message,
                },
            };
        }

        case 'delete_message':
            return { action: 'delete_msg', params: { message_id: params.message_id } };

        case 'get_self_info':
            return { action: 'get_login_info', params: {} };

        case 'get_user_info':
            return { action: 'get_stranger_info', params: { user_id: toId(params.user_id) } };

        case 'get_friend_list':
            return { action: 'get_friend_list', params: {} };

        case 'get_group_info':
            return { action: 'get_group_info', params: { group_id: toId(params.group_id) } };

        case 'get_group_list':
            return { action: 'get_group_list', params: {} };

        case 'get_group_member_info':
            return {
                action: 'get_group_member_info',
                params: { group_id: toId(params.group_id), user_id: toId(params.user_id) },
            };

        case 'get_group_member_list':
            return { action: 'get_group_member_list', params: { group_id: toId(params.group_id) } };

        case 'set_group_name':
            return {
                action: 'set_group_name',
                params: { group_id: toId(params.group_id), group_name: params.group_name },
            };

        case 'leave_group':
            return { action: 'set_group_leave', params: { group_id: toId(params.group_id) } };

        default: {
            if (action.startsWith('qq.')) {
                return { action: action.slice(3), params: { ...params } };
            }
            throw new ActionError(`OneBot v11 不支持动作 ${action}`, RetCode.UNSUPPORTED_ACTION);
        }
    }
}

// ── 响应：v11 → v12 ───────────────────────────────────────

const V11_RETCODE_MAP = new Map([
    [100, RetCode.BAD_PARAM],
    [102, RetCode.UNSUPPORTED_ACTION],
    [103, RetCode.UNSUPPORTED_PARAM],
    [104, RetCode.UNSUPPORTED_SEGMENT],
]);

/**
 * 映射返回码
 *
 * v11 的返回码语义由实现自行定义，这里采用 go-cqhttp 的约定，
 * 无法识别的一律归为平台错误（34xxx），避免误判为请求错误。
 * @param {number} retcode
 */
export function mapRetcode(retcode) {
    if (!Number.isInteger(retcode)) return RetCode.PLATFORM_ERROR;
    if (retcode === 0) return RetCode.OK;
    if (V11_RETCODE_MAP.has(retcode)) return V11_RETCODE_MAP.get(retcode);
    if (retcode >= 200 && retcode < 500) return RetCode.PLATFORM_ERROR;
    return RetCode.PLATFORM_ERROR;
}

/**
 * @param {any} raw v11 动作响应
 * @param {string} [echo]
 */
export function toV12Response(raw, echo) {
    if (!raw || typeof raw !== 'object') {
        return { status: 'failed', retcode: RetCode.BAD_HANDLER, data: null, message: '实现端返回了非法响应' };
    }

    // v11 的 async 表示“已提交、稍后完成”，对调用方等价于成功
    const okLike = raw.status === 'ok' || raw.status === 'async';
    const retcode = okLike ? RetCode.OK : mapRetcode(raw.retcode);

    const response = {
        status: okLike && retcode === RetCode.OK ? 'ok' : 'failed',
        retcode,
        data: raw.data ?? null,
        message: okLike ? '' : String(raw.wording ?? raw.message ?? ''),
    };
    if (raw.status === 'async') response['qq.async'] = true;
    if (echo !== undefined && echo !== '') response.echo = echo;
    return response;
}

/** 需要映射的 v11 用户/群字段（响应形状差异） */
export function adaptResponseData(action, data) {
    if (!data || typeof data !== 'object') return data;

    if (action === 'get_self_info' && data.user_id !== undefined) {
        return { user_id: toId(data.user_id), name: String(data.nickname ?? '') };
    }
    if (action === 'get_user_info' && data.user_id !== undefined) {
        return { user_id: toId(data.user_id), name: String(data.nickname ?? '') };
    }
    if (Array.isArray(data)) {
        return data.map((item) => ({
            ...item,
            ...(item?.user_id !== undefined ? { user_id: toId(item.user_id) } : {}),
            ...(item?.group_id !== undefined ? { group_id: toId(item.group_id) } : {}),
        }));
    }
    const result = { ...data };
    if (result.user_id !== undefined) result.user_id = toId(result.user_id);
    if (result.group_id !== undefined) result.group_id = toId(result.group_id);
    if (result.message_id !== undefined) result.message_id = toId(result.message_id);
    return result;
}
