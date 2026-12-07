/**
 * 账号级限流
 *
 * 两个维度：
 *
 * - **令牌桶**（`qps`）：账号整体动作速率，允许小幅突发
 * - **单目标间隔**（`min_interval`）：同一个目标两次动作之间的最小间隔
 *
 * 两者都为 0 时 `acquire()` 直接返回。排队粒度是目标，不是账号；
 * 同一目标上的所有动作（发送、撤回、查询…）共用一条队列与同一个间隔。
 */
export class RateLimiter {
    #qps;
    #minInterval;
    /** 令牌桶容量与当前令牌数 */
    #capacity;
    #tokens;
    /** 每毫秒补充的令牌数 */
    #refillRate;
    #lastRefill;
    /** @type {Map<string, number>} 目标 → 上次放行时间 */
    #lastSent = new Map();
    /** @type {Map<string, Promise<void>>} 目标 → 该目标的串行队列尾 */
    #chains = new Map();

    /**
     * @param {{ qps?: number, min_interval?: number, minInterval?: number }} [limits] 间隔单位为毫秒
     */
    constructor(limits = {}) {
        this.#qps = Number(limits.qps) > 0 ? Number(limits.qps) : 0;
        // 配置里写的是下划线（与 YAML 一致），JS 侧读驼峰；两者都认
        const interval = Number(limits.min_interval ?? limits.minInterval);
        this.#minInterval = interval > 0 ? interval : 0;
        // 容量取 qps（允许 1 秒的突发），至少 1
        this.#capacity = Math.max(1, this.#qps);
        this.#tokens = this.#capacity;
        this.#refillRate = this.#qps > 0 ? this.#qps / 1000 : 0;
        this.#lastRefill = Date.now();
    }

    /** 是否生效 */
    get enabled() {
        return this.#qps > 0 || this.#minInterval > 0;
    }

    /**
     * 申请一次放行
     *
     * 同一目标按调用顺序串行，不同目标并发。
     * @param {string} [target] 目标标识（如 `group:10001`），用于单目标间隔
     */
    acquire(target = '') {
        if (!this.enabled) return Promise.resolve();

        const previous = this.#chains.get(target) ?? Promise.resolve();
        const task = previous.then(() => this.#wait(target));
        const tail = task.catch(() => {});
        this.#chains.set(target, tail);
        void tail.then(() => {
            if (this.#chains.get(target) === tail) this.#chains.delete(target);
        });
        return task;
    }

    async #wait(target) {
        if (this.#minInterval > 0) {
            const last = this.#lastSent.get(target) ?? 0;
            const wait = last + this.#minInterval - Date.now();
            if (wait > 0) await sleep(wait);
        }
        if (this.#qps > 0) await this.#takeToken();
        if (this.#minInterval > 0) this.#lastSent.set(target, Date.now());
    }

    async #takeToken() {
        for (;;) {
            const now = Date.now();
            this.#tokens = Math.min(this.#capacity, this.#tokens + (now - this.#lastRefill) * this.#refillRate);
            this.#lastRefill = now;
            if (this.#tokens >= 1) {
                this.#tokens -= 1;
                return;
            }
            await sleep((1 - this.#tokens) / this.#refillRate);
        }
    }

    /**
     * 清理久未使用的目标记录，避免长期运行时 Map 无限增长
     *
     * 只清 `#lastSent`（限流键 → 上次放行时间）；仍在排队的 `#chains` 由任务自己回收。
     * 窗口不小于 `min_interval`，否则记录会先被删掉、间隔还没走完就放行。
     * @param {number} [olderThanMs] 保留窗口，默认取 10 分钟与 min_interval 的较大者
     */
    prune(olderThanMs = Math.max(10 * 60_000, this.#minInterval)) {
        const deadline = Date.now() - olderThanMs;
        for (const [target, at] of this.#lastSent) {
            if (at < deadline) this.#lastSent.delete(target);
        }
    }
}

function sleep(ms) {
    // 不能 unref：等待中的 Promise 靠这个定时器才能 resolve
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 从动作请求里推导限流目标
 *
 * 发送类按会话取键；其它动作只要带会话 ID 也归到同一键，因此会和发送共享间隔。
 * @param {string} action
 * @param {Record<string, any>} params
 */
export function targetOf(action, params = {}) {
    if (action === 'send_message') {
        const detailType = params.detail_type ?? 'unknown';
        const id = params.group_id ?? params.channel_id ?? params.user_id ?? params.guild_id ?? '';
        return `${detailType}:${id}`;
    }
    if (params.group_id) return `group:${params.group_id}`;
    if (params.user_id) return `user:${params.user_id}`;
    return action;
}
