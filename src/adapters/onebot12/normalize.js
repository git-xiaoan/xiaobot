import { toAltMessage } from '../../shared/message/message.js';
import { newId, nowSeconds } from '../../shared/util.js';
import { RetCode } from '../../shared/retcode.js';
import { fail, ok } from '../../action/response.js';

/**
 * 本适配器声明支持的动作
 *
 * 不含 `get_status` / `get_version` / `get_supported_actions`：这三个由内核
 * 内置实现接管（见 `action/builtin.js`）。`config.actions` 可追加扩展动作。
 */
export const STANDARD_ACTIONS = [
    'send_message',
    'delete_message',
    'get_self_info',
    'get_user_info',
    'get_friend_list',
    'get_group_info',
    'get_group_list',
    'get_group_member_info',
    'get_group_member_list',
    'set_group_name',
    'leave_group',
];

/**
 * 归一化入站事件
 *
 * 实现端应给出完整字段，但容错处理更利于接入不同实现：
 * 补齐 id / time / sub_type，消息事件补齐 alt_message。
 * @param {any} raw
 */
export function normalizeEvent(raw) {
    const event = { ...raw };

    if (typeof event.id !== 'string' || !event.id) event.id = newId();
    if (typeof event.time !== 'number' || !Number.isFinite(event.time)) event.time = nowSeconds();
    if (typeof event.sub_type !== 'string') event.sub_type = event.sub_type ? String(event.sub_type) : '';

    if (event.type === 'message' && Array.isArray(event.message) && typeof event.alt_message !== 'string') {
        event.alt_message = toAltMessage(event.message);
    }
    return event;
}

/**
 * 归一化动作响应
 *
 * 保证返回结构一定符合 OneBot v12 动作响应格式。
 * @param {any} raw
 * @param {string} [echo]
 */
export function normalizeResponse(raw, echo) {
    if (!raw || typeof raw !== 'object') {
        return fail(RetCode.BAD_HANDLER, '实现端返回了非法响应', echo);
    }
    const status = raw.status === 'ok' ? 'ok' : 'failed';
    const retcode = Number.isInteger(raw.retcode) ? raw.retcode : status === 'ok' ? 0 : RetCode.BAD_HANDLER;
    const response = {
        status,
        retcode,
        data: raw.data ?? null,
        message: typeof raw.message === 'string' ? raw.message : '',
    };
    if (echo !== undefined && echo !== '') response.echo = echo;
    return response;
}

/**
 * 从 meta.status_update 事件里提取账号状态
 * @param {any} event
 * @returns {Array<{ self: { platform: string, user_id: string }, online: boolean }>}
 */
export function parseStatusUpdate(event) {
    const bots = event?.status?.bots;
    if (!Array.isArray(bots)) return [];
    const result = [];
    for (const bot of bots) {
        const self = bot?.self;
        if (!self || typeof self.platform !== 'string' || self.user_id === undefined) continue;
        result.push({
            self: { platform: self.platform, user_id: String(self.user_id) },
            online: bot.online !== false,
        });
    }
    return result;
}

/** 构造成功响应，供测试与网关使用 */
export { ok };
