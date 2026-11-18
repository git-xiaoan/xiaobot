import { RetCode } from '../../shared/retcode.js';

/** Telegram Bot API 默认根地址 */
export const DEFAULT_API_BASE = 'https://api.telegram.org';

/**
 * Telegram Bot API 客户端
 *
 * Telegram 不使用 Bearer token，token 直接嵌在路径里：
 *   POST {api_base}/bot{token}/{method}
 *
 * 统一失败形态为 `{ ok: false, retcode, message }`，便于适配器直接转成 v12 动作响应。
 * 所有可能进入日志或响应的字符串都经过 `redact`，确保 token 不泄漏。
 */
export class TelegramRest {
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

    /** API 根地址 */
    get apiBase() {
        return this.#apiBase;
    }

    /** 是否已配置 token（媒体下载需要它） */
    get hasToken() {
        return Boolean(this.#token);
    }

    /**
     * 文件下载地址
     *
     * `getFile` 返回的 `file_path` 拼上 token 才是真实下载地址。
     * @param {string} filePath
     */
    fileUrl(filePath) {
        const normalized = String(filePath ?? '').replace(/^\/+/, '');
        return `${this.#apiBase}/file/bot${this.#token}/${normalized}`;
    }

    /** 把 token 替换为 ***，用于日志与错误信息 */
    redact(text) {
        const value = String(text ?? '');
        return this.#token ? value.split(this.#token).join('***') : value;
    }

    /**
     * 调用一个 Bot API 方法
     * @param {string} method 如 getMe、sendMessage
     * @param {Record<string, any>} [params]
     * @param {{ signal?: AbortSignal, timeout?: number }} [options]
     * @returns {Promise<{ ok: true, data: any } | { ok: false, retcode: number, message: string }>}
     */
    async call(method, params = {}, options = {}) {
        if (!this.#token) {
            return { ok: false, retcode: RetCode.BAD_PARAM, message: '未配置 Telegram token' };
        }

        const url = `${this.#apiBase}/bot${this.#token}/${method}`;
        const timeoutMs = options.timeout ?? this.#timeout;

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        timer.unref?.();

        // 外部取消（如 stop 停轮询）与内部超时共用一个 signal
        const onAbort = () => controller.abort();
        options.signal?.addEventListener('abort', onAbort, { once: true });

        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(params),
                signal: controller.signal,
            });

            const text = await response.text();
            let payload = null;
            if (text.trim()) {
                try {
                    payload = JSON.parse(text);
                } catch {
                    return {
                        ok: false,
                        retcode: RetCode.PLATFORM_ERROR,
                        message: this.redact(`Telegram 返回了非 JSON 响应（HTTP ${response.status}）`),
                    };
                }
            }

            if (response.ok && payload?.ok) return { ok: true, data: payload.result };

            const description = payload?.description ?? `HTTP ${response.status}`;
            return {
                ok: false,
                retcode: retcodeFor(payload?.error_code ?? response.status),
                message: this.redact(formatMessage(description, payload)),
            };
        } catch (error) {
            if (error?.name === 'AbortError') {
                // 区分「调用方主动取消」与「超时」：主动取消不该当成错误日志刷屏
                if (options.signal?.aborted) {
                    return { ok: false, retcode: RetCode.NETWORK_ERROR, message: '请求已取消' };
                }
                return { ok: false, retcode: RetCode.NETWORK_ERROR, message: `Telegram 请求超时（${method}）` };
            }
            return {
                ok: false,
                retcode: RetCode.NETWORK_ERROR,
                message: this.redact(`Telegram 请求失败：${error instanceof Error ? error.message : error}`),
            };
        } finally {
            clearTimeout(timer);
            options.signal?.removeEventListener('abort', onAbort);
        }
    }
}

/** Telegram error_code → OneBot 返回码 */
function retcodeFor(code) {
    if (code === 429) return RetCode.NETWORK_ERROR;
    if (code === 400 || code === 403) return RetCode.PLATFORM_ERROR;
    if (code === 404) return RetCode.PLATFORM_ERROR;
    if (code >= 500) return RetCode.NETWORK_ERROR;
    return RetCode.PLATFORM_ERROR;
}

function formatMessage(description, payload) {
    const parts = [String(description ?? 'Telegram 调用失败')];
    if (payload?.parameters?.retry_after !== undefined) {
        parts.push(`retry_after=${payload.parameters.retry_after}s`);
    }
    if (payload?.parameters?.migrate_to_chat_id !== undefined) {
        parts.push(`migrate_to_chat_id=${payload.parameters.migrate_to_chat_id}`);
    }
    return parts.join(' ');
}
