/**
 * 并发闸门
 *
 * 限制「同时进行」的任务数，超出的排队等待。
 * 与 `RateLimiter` 的区别：那个限速率，这个限并发数。
 */
export class Semaphore {
    #limit;
    #active = 0;
    /** @type {Array<() => void>} */
    #waiters = [];

    /** @param {number} limit 小于 1 或非数字时不限制 */
    constructor(limit) {
        const value = Number(limit);
        this.#limit = Number.isFinite(value) && value >= 1 ? Math.floor(value) : 0;
    }

    /** 是否启用限制 */
    get enabled() {
        return this.#limit > 0;
    }

    /** 当前在跑的任务数 */
    get active() {
        return this.#active;
    }

    /** 取一个名额，没有空位就排队 */
    acquire() {
        if (!this.#limit) return Promise.resolve();
        if (this.#active < this.#limit) {
            this.#active += 1;
            return Promise.resolve();
        }
        // 被 release() 唤醒时名额已直接转交，这里不再自增
        return new Promise((resolve) => this.#waiters.push(resolve));
    }

    /** 归还名额，或直接转交给队首 */
    release() {
        if (!this.#limit) return;
        const next = this.#waiters.shift();
        if (next) {
            next(); // 名额转交，active 保持不变
            return;
        }
        // 防御：多释放时不让计数变负
        if (this.#active > 0) this.#active -= 1;
    }

    /** 包一层：入闸 → 执行 → 出闸（异常也出闸） */
    async run(task) {
        await this.acquire();
        try {
            return await task();
        } finally {
            this.release();
        }
    }
}
