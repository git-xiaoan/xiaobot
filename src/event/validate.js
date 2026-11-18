import { isValidPlatform } from '../shared/validate.js';
import { validateSegment } from '../shared/message/segment.js';

/** OneBot v12 事件的基本类型，不可扩展 */
export const EVENT_TYPES = Object.freeze(['meta', 'message', 'notice', 'request']);

const TYPE_SET = new Set(EVENT_TYPES);

/**
 * 校验事件结构
 *
 * 只做结构校验，业务字段由各 detail_type 自行约束。
 *
 * @param {any} event
 * @returns {{ ok: true } | { ok: false, errors: string[] }}
 */
export function validateEvent(event) {
    /** @type {string[]} */
    const errors = [];

    if (event === null || typeof event !== 'object' || Array.isArray(event)) {
        return { ok: false, errors: ['事件必须是对象'] };
    }

    if (typeof event.id !== 'string' || !event.id) errors.push('id 必须是非空字符串');
    if (typeof event.time !== 'number' || !Number.isFinite(event.time)) errors.push('time 必须是数字');
    if (typeof event.type !== 'string' || !TYPE_SET.has(event.type)) {
        errors.push(`type 必须是 ${EVENT_TYPES.join(' / ')} 之一`);
    }
    if (typeof event.detail_type !== 'string' || !event.detail_type) {
        errors.push('detail_type 必须是非空字符串');
    }
    if (event.sub_type !== undefined && typeof event.sub_type !== 'string') errors.push('sub_type 必须是字符串');

    if (event.type !== 'meta') {
        if (event.self === null || typeof event.self !== 'object' || Array.isArray(event.self)) {
            errors.push('非元事件必须包含 self');
        } else {
            if (!isValidPlatform(event.self.platform)) {
                errors.push(`self.platform 格式不合法: ${String(event.self.platform)}`);
            }
            if (typeof event.self.user_id !== 'string' || !event.self.user_id) {
                errors.push('self.user_id 必须是非空字符串');
            }
        }
    }

    // OneBot v12 要求事件里的 message 必须是消息段数组（动作参数才允许字符串）
    if (event.type === 'message') {
        if (!Array.isArray(event.message)) {
            errors.push('message 事件必须包含 message 数组');
        } else {
            // 与动作参数走同一套段校验：结构、必填字段、data 不得含 type
            for (const [index, segment] of event.message.entries()) {
                const checked = validateSegment(segment);
                if (!checked.ok) errors.push(`message[${index}] ${checked.message}`);
            }
        }
    }

    return errors.length ? { ok: false, errors } : { ok: true };
}
