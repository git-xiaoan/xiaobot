import { authHeaders } from './auth.js';
import { messageOf } from '../../shared/util.js';
import { ActionError } from '../../shared/errors.js';
import { RetCode } from '../../shared/retcode.js';
import { logger } from '../../shared/logger/logger.js';

/**
 * HTTP 传输（实现端提供 HTTP 服务，我们作为客户端）
 *
 * 动作：POST 到 url，响应体即动作响应。
 * 事件：开启 `event_enabled` 后轮询 `get_latest_events`。
 */
export class HttpTransport {
    #timer = null;
    #stopped = false;
    #onEvent = null;

    constructor(options) {
        this.url = options.url;
        this.accessToken = options.accessToken ?? '';
        this.timeoutMs = options.timeout ?? 30_000;
        this.eventEnabled = options.event_enabled ?? false;
        this.eventInterval = options.event_interval ?? 1000;
        this.eventBufferSize = options.event_buffer_size ?? 100;
        this.onebotVersion = options.onebotVersion ?? '12';
        this.impl = options.impl ?? '';
    }

    /** 无长连接，恒为 true */
    get connected() {
        return true;
    }

    /**
     * 启动
     * @param {{ onEvent: (event: any) => void }} handlers
     */
    async start(handlers) {
        this.#onEvent = handlers.onEvent;
        this.#stopped = false;
        if (this.eventEnabled) this.#poll();
        return this;
    }

    #poll() {
        if (this.#stopped) return;
        const tick = async () => {
            if (this.#stopped) return;
            try {
                const response = await this.send({
                    action: 'get_latest_events',
                    params: { limit: this.eventBufferSize, timeout: 1 },
                    timeoutMs: (this.eventInterval + 1000) * 2,
                });
                if (response?.status === 'ok' && Array.isArray(response.data)) {
                    for (const event of response.data) {
                        this.#onEvent?.(event);
                    }
                }
            } catch (error) {
                logger.warn(`事件轮询失败: ${messageOf(error)}`);
            } finally {
                if (!this.#stopped) {
                    this.#timer = setTimeout(tick, this.eventInterval);
                    this.#timer.unref?.();
                }
            }
        };
        this.#timer = setTimeout(tick, 0);
        this.#timer.unref?.();
    }

    /**
     * 发送动作
     * @param {{ action: string, params?: Record<string, any>, self?: any, timeoutMs?: number }} request
     */
    async send(request) {
        if (!this.url) throw new ActionError('http 传输缺少 url 配置', RetCode.BAD_PARAM);

        const payload = { action: request.action, params: request.params ?? {} };
        if (request.self) payload.self = request.self;

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), request.timeoutMs ?? this.timeoutMs);
        timer.unref?.();

        try {
            const response = await fetch(this.url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...authHeaders(this.accessToken, this.onebotVersion, this.impl),
                },
                body: JSON.stringify(payload),
                signal: controller.signal,
            });

            if (!response.ok) {
                throw new ActionError(`HTTP ${response.status}`, RetCode.NETWORK_ERROR);
            }
            const text = await response.text();
            if (!text.trim()) return { status: 'ok', retcode: 0, data: null, message: '' };
            return JSON.parse(text);
        } catch (error) {
            if (error instanceof ActionError) throw error;
            if (error?.name === 'AbortError') {
                throw new ActionError(`HTTP 请求超时: ${this.url}`, RetCode.NETWORK_ERROR);
            }
            throw new ActionError(`HTTP 请求失败: ${messageOf(error)}`, RetCode.NETWORK_ERROR);
        } finally {
            clearTimeout(timer);
        }
    }

    async stop() {
        this.#stopped = true;
        if (this.#timer) {
            clearTimeout(this.#timer);
            this.#timer = null;
        }
    }
}
