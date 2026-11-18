import { ActionError } from '../shared/errors.js';
import { RetCode } from '../shared/retcode.js';

/**
 * 构造成功响应
 * @param {any} [data]
 * @param {string} [echo]
 */
export function ok(data = null, echo) {
    const res = { status: 'ok', retcode: RetCode.OK, data, message: '' };
    if (echo !== undefined && echo !== '') res.echo = echo;
    return res;
}

/**
 * 构造失败响应
 * @param {number} retcode
 * @param {string} [message]
 * @param {string} [echo]
 * @param {any} [data]
 */
export function fail(retcode, message = '', echo, data = null) {
    const res = { status: 'failed', retcode, data, message };
    if (echo !== undefined && echo !== '') res.echo = echo;
    return res;
}

/**
 * 把任意异常规范化为动作响应
 * @param {unknown} error
 * @param {string} [echo]
 */
export function fromError(error, echo) {
    if (error instanceof ActionError && Number.isInteger(error.retcode)) {
        return fail(error.retcode, error.message, echo);
    }
    const message = error instanceof Error ? error.message : String(error);
    return fail(RetCode.INTERNAL_HANDLER_ERROR, message, echo);
}
