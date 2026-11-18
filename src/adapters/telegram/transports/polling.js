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

    /**
     * @param {{ rest: any, timeout?: number, limit?: number, interval?: number }} options
     */
    constructor(options) {
        this.#rest = options.rest;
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
                logger.warn(`getUpdates 失败：${result.message}`);
                await this.#sleep(this.#interval);
                continue;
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

    #sleep(ms) {
        if (ms <= 0) return Promise.resolve();
        return new Promise((resolve) => {
            const timer = setTimeout(resolve, ms);
            timer.unref?.();
        });
    }

    async stop() {
        this.#stopped = true;
        this.#controller?.abort();
        this.#controller = null;

        const loop = this.#loop;
        this.#loop = null;
        if (loop) await loop.catch(() => {});
    }
}
