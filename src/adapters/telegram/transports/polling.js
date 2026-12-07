/**
 * Telegram 长轮询传输
 *
 * 反复调用 `getUpdates`：
 * - 用 `offset` 确认已消费的 update，避免重复
 * - `timeout` 为服务端长轮询秒数，配合 `interval` 作为失败退避
 * - `stop()` 通过 AbortController 立即打断在途请求，保证测试与优雅退出都不卡住
 */
import { logger } from '../../../shared/logger/logger.js';
import { messageOf } from '../../../shared/util.js';

export class PollingTransport {
    #rest;
    #timeout;
    #limit;
    #interval;
    #loop = null;
    #controller = null;
    #stopped = false;
    #offset = 0;
    /** 连续失败次数：连上即清零 */
    #attempt = 0;
    /** 当前是否已连通：首次成功也要报一次，断开后重新计次 */
    #online = false;
    /** 退避等待的取消函数：stop() 时立即唤醒，不等 interval 走完 */
    #wake = null;

    /**
     * @param {{ rest: any, name?: string, timeout?: number, limit?: number, interval?: number }} options
     */
    constructor(options) {
        this.#rest = options.rest;
        /** 日志里的名字（适配器实例名） */
        this.name = options.name ?? 'telegram';
        this.#timeout = options.timeout ?? 30;
        this.#limit = options.limit ?? 100;
        this.#interval = options.interval ?? 300;
    }

    /** 无长连接 */
    get connected() {
        return !this.#stopped;
    }

    /** 已确认的最大 update_id */
    get offset() {
        return this.#offset;
    }

    /**
     * 启动轮询
     * @param {{ onUpdate: (update: any) => void, onReady?: () => void }} handlers
     */
    async start(handlers) {
        this.#stopped = false;
        this.#attempt = 0;
        this.#online = false;
        this.#loop = this.#run(handlers.onUpdate);
        handlers.onReady?.();
        return this;
    }

    async #run(onUpdate) {
        while (!this.#stopped) {
            this.#controller = new AbortController();
            const result = await this.#rest.call(
                'getUpdates',
                {
                    offset: this.#offset || undefined,
                    timeout: this.#timeout,
                    limit: this.#limit,
                    allowed_updates: ['message', 'edited_message', 'channel_post', 'callback_query'],
                },
                { signal: this.#controller.signal, timeout: (this.#timeout + 10) * 1000 }
            );
            this.#controller = null;

            if (this.#stopped) return;

            if (!result.ok) {
                this.#online = false;
                this.#attempt += 1;
                logger.warn(
                    `适配器 ${this.name} 连接失败，正在重连（第 ${this.#attempt} 次），${this.#interval}ms 后重试：${result.message}`
                );
                await this.#sleep(this.#interval);
                continue;
            }

            if (!this.#online) {
                this.#online = true;
                this.#attempt = 0;
                logger.info(`适配器 ${this.name} 连接成功`);
            }

            const updates = Array.isArray(result.data) ? result.data : [];
            for (const update of updates) {
                if (typeof update?.update_id === 'number') {
                    this.#offset = Math.max(this.#offset, update.update_id + 1);
                }
                try {
                    onUpdate(update);
                } catch (error) {
                    logger.error(`处理 update 失败：${messageOf(error)}`);
                }
            }

            // 长轮询返回空数组时稍作停顿，避免极端情况下空转
            if (!updates.length) await this.#sleep(this.#interval);
        }
    }

    /**
     * 退避等待；`stop()` 会提前唤醒，避免优雅退出被 interval 拖住
     * @param {number} ms
     */
    #sleep(ms) {
        if (ms <= 0) return Promise.resolve();
        return new Promise((resolve) => {
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                if (timer) clearTimeout(timer);
                // 只清自己那一份，避免误清后一次退避登记的唤醒函数
                if (this.#wake === finish) this.#wake = null;
                resolve();
            };
            const timer = setTimeout(finish, ms);
            timer.unref?.();
            this.#wake = finish;
        });
    }

    async stop() {
        this.#stopped = true;
        this.#controller?.abort();
        this.#controller = null;
        // 打断退避等待：否则 interval 配得大时 stop 要等它走完
        this.#wake?.();

        const loop = this.#loop;
        this.#loop = null;
        if (loop) await loop.catch(() => {});
    }
}
