import { RetCode } from '../../shared/retcode.js';
import { logger } from '../../shared/logger/logger.js';

/** Discord 默认 API 根地址 */
export const DEFAULT_API_BASE = 'https://discord.com/api/v10';

/**
 * Discord REST 客户端
 *
 * 只做最小封装：JSON 收发、超时、错误码归一化。
 * 所有失败都以 `{ ok: false, retcode, message }` 返回，不抛异常，
 * 便于适配器直接转成 OneBot v12 动作响应。
 *
 * 注意：日志中绝不输出 token。
 */
export class DiscordRest {
    #apiBase;
    #token;
    #timeout;

    /**
     * @param {{ apiBase?: string, token?: string, timeout?: number }} [options]
     */
    constructor(options = {}) {
        this.#apiBase = String(options.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, '');
        this.#token = options.token ?? '';
        this.#timeout = options.timeout ?? 30_000;
    }

    /** API 根地址（不含结尾斜杠） */
    get apiBase() {
        return this.#apiBase;
    }

    /**
     * 发起一次 REST 请求
     * @param {string} method
     * @param {string} path 以 `/` 开头，可含查询串
     * @param {{ body?: any, query?: Record<string, any> }} [options]
     * @returns {Promise<{ ok: true, data: any } | { ok: false, retcode: number, message: string }>}
     */
    async request(method, path, options = {}) {
        const url = new URL(`${this.#apiBase}${path}`);
        if (options.query) {
            for (const [key, value] of Object.entries(options.query)) {
                if (value === undefined || value === null) continue;
                url.searchParams.set(key, String(value));
            }
        }

        /** @type {Record<string, string>} */
        const headers = {
            Authorization: `Bot ${this.#token}`,
            Accept: 'application/json',
        };
        let body;
        if (options.body !== undefined) {
            headers['Content-Type'] = 'application/json';
            body = JSON.stringify(options.body);
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.#timeout);
        timer.unref?.();

        try {
            const response = await fetch(url, { method, headers, body, signal: controller.signal });
            const text = await response.text();
            let payload = null;
            if (text.trim()) {
                try {
                    payload = JSON.parse(text);
                } catch {
                    payload = null;
                }
            }

            if (!response.ok) return this.#failure(response.status, payload);
            return { ok: true, data: payload };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            logger.warn(`Discord REST 请求失败（${method} ${path}）: ${message}`);
            return { ok: false, retcode: RetCode.NETWORK_ERROR, message: `Discord API 请求失败: ${message}` };
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * 非 2xx 响应归一化
     *
     * - 401 / 403 → 平台错误（token 无效或权限不足）
     * - 404 → 逻辑错误（资源不存在）
     * - 429 → 网络错误（限流），同时记录 retry_after
     * - 400 / 422 → 参数错误
     * - 其它 → 平台错误
     * @param {number} status
     * @param {any} payload
     */
    #failure(status, payload) {
        const code = payload?.code;
        const detail = typeof payload?.message === 'string' && payload.message ? payload.message : `HTTP ${status}`;
        const message = code === undefined ? detail : `${detail}（code=${code}）`;

        if (status === 429) {
            const retryAfter = payload?.retry_after;
            logger.warn(`Discord 触发限流: retry_after=${retryAfter ?? 'unknown'}s，${message}`);
            return {
                ok: false,
                retcode: RetCode.NETWORK_ERROR,
                message: `Discord 限流（retry_after=${retryAfter ?? 'unknown'}s）: ${detail}`,
            };
        }
        if (status === 401 || status === 403) {
            return { ok: false, retcode: RetCode.PLATFORM_ERROR, message: `Discord 拒绝访问: ${message}` };
        }
        if (status === 404) {
            return { ok: false, retcode: RetCode.LOGIC_ERROR, message: `Discord 资源不存在: ${message}` };
        }
        if (status === 400 || status === 422) {
            return { ok: false, retcode: RetCode.BAD_PARAM, message: `Discord 参数不合法: ${message}` };
        }
        return { ok: false, retcode: RetCode.PLATFORM_ERROR, message: `Discord API 调用失败: ${message}` };
    }
}
