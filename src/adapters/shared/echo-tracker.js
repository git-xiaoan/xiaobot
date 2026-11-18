import { ActionError } from '../../shared/errors.js';
import { RetCode } from '../../shared/retcode.js';

/**
 * echo 关联表
 *
 * OneBot Connect 的动作请求与响应通过 echo 关联。同一连接上可并发多个动作，
 * 挂起项按超时清理。
 */
export class EchoTracker {
    /** @type {Map<string, { resolve: Function, reject: Function, timer: any }>} */
    #pending = new Map();
    #seq = 0;
    #prefix;

    /** @param {string} [prefix] 便于在日志中区分来源 */
    constructor(prefix = '') {
        this.#prefix = prefix;
    }

    /** 当前挂起数量 */
    get size() {
        return this.#pending.size;
    }

    /**
     * 生成一个 echo 并返回等待中的 Promise
     * @param {number} timeoutMs 0 表示不超时
     */
    create(timeoutMs = 30_000) {
        const echo = `${this.#prefix}${++this.#seq}`;
        const promise = new Promise((resolve, reject) => {
            const timer =
                timeoutMs > 0
                    ? setTimeout(() => {
                          this.#pending.delete(echo);
                          reject(new ActionError(`动作超时（echo=${echo}）`, RetCode.NETWORK_ERROR));
                      }, timeoutMs)
                    : null;
            this.#pending.set(echo, { resolve, reject, timer });
        });
        return { echo, promise };
    }

    /**
     * 收到响应时结算
     * @param {string} echo
     * @param {any} response
     * @returns {boolean} 是否命中
     */
    settle(echo, response) {
        const entry = this.#pending.get(echo);
        if (!entry) return false;
        this.#pending.delete(echo);
        if (entry.timer) clearTimeout(entry.timer);
        entry.resolve(response);
        return true;
    }

    /** 拒绝全部挂起请求（连接断开时调用） */
    failAll(message = '连接已断开') {
        const entries = [...this.#pending.entries()];
        this.#pending.clear();
        for (const [, entry] of entries) {
            if (entry.timer) clearTimeout(entry.timer);
            entry.reject(new ActionError(message, RetCode.NETWORK_ERROR));
        }
        return entries.length;
    }
}
