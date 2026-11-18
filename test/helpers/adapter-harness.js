import { Storage } from '../../src/shared/storage/index.js';

/**
 * 适配器测试脚手架
 *
 * 提供假的 AdapterContext，让适配器可以脱离内核单独测试。
 */

/**
 * 构造假上下文
 * @param {{ adapterId?: string, config?: Record<string, any> }} [options]
 */
export function makeFakeContext(options = {}) {
    const events = [];
    const discovered = [];
    const statuses = [];

    const context = {
        config: options.config ?? {},
        storage: new Storage(new Map(), `adapter:${options.adapterId ?? 'test'}`),
        accounts: () => [],
        emit: (event, meta) => {
            events.push({ event, meta });
            return { ok: true };
        },
        reportStatus: (self, status, reason = '') => {
            statuses.push({ self, status, reason });
            return null;
        },
        discoverAccount: (self) => {
            discovered.push(self);
            return null;
        },
    };

    return { context, events, discovered, statuses };
}

/**
 * 等待条件成立
 *
 * `predicate` 可以是同步函数或返回 Promise 的函数：
 * async 函数直接进 `if (value)` 恒为真，那会让等待形同虚设。
 *
 * @param {() => any | Promise<any>} predicate
 * @param {{ timeout?: number, interval?: number, message?: string }} [options]
 */
export async function waitFor(predicate, options = {}) {
    const timeout = options.timeout ?? 2000;
    const interval = options.interval ?? 10;
    const deadline = Date.now() + timeout;

    while (Date.now() < deadline) {
        const value = await predicate();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, interval));
    }
    throw new Error(options.message ?? `等待条件超时（${timeout}ms）`);
}

/** 等待一段时间 */
export function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 提取响应的 retcode（兼容「返回失败响应」与「抛 AdapterError」两种风格）
 * @param {() => Promise<any>} fn
 */
export async function captureResponse(fn) {
    try {
        return await fn();
    } catch (error) {
        if (Number.isInteger(error?.retcode)) {
            return { status: 'failed', retcode: error.retcode, data: null, message: error.message };
        }
        throw error;
    }
}
