import { ActionError } from '../../shared/errors.js';
import { RetCode } from '../../shared/retcode.js';

/** 默认的凭证接口 */
export const DEFAULT_TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
/** 默认的正式环境 API 根地址 */
export const DEFAULT_API_BASE = 'https://api.sgroup.qq.com';
/** 沙箱环境 API 根地址 */
export const SANDBOX_API_BASE = 'https://sandbox.api.sgroup.qq.com';

/** HTTP 状态码 → 框架返回码 */
function retcodeForStatus(status) {
    if (status === 401 || status === 403) return RetCode.PLATFORM_ERROR;
    if (status === 404) return RetCode.LOGIC_ERROR;
    if (status === 429) return RetCode.NETWORK_ERROR;
    if (status >= 500) return RetCode.NETWORK_ERROR;
    return RetCode.PLATFORM_ERROR;
}

/** 从错误体里提取人类可读信息 */
function errorMessageOf(data) {
    if (!data) return '';
    if (typeof data === 'string') return data.slice(0, 200);
    const message = data.message ?? data.msg ?? data.error ?? data.err_msg;
    return message === undefined ? '' : String(message).slice(0, 200);
}

function toSeconds(timestamp) {
    if (typeof timestamp === 'string' && timestamp) {
        const ms = Date.parse(timestamp);
        if (Number.isFinite(ms)) return ms / 1000;
    }
    if (typeof timestamp === 'number' && Number.isFinite(timestamp)) {
        return timestamp > 1e12 ? timestamp / 1000 : timestamp;
    }
    return undefined;
}

/** 把 QQ 的时间戳统一为秒（内部使用） */
export function secondsOf(timestamp) {
    return toSeconds(timestamp) ?? Date.now() / 1000;
}

/**
 * QQ 开放平台 REST 客户端
 *
 * 负责 access_token 的获取与缓存，以及统一的鉴权头、超时和错误码映射。
 * 注意：日志与错误信息中绝不允许出现 secret 与 access_token。
 */
export class QqGuildRest {
    #token = '';
    #expiresAt = 0;
    /** @type {Promise<string> | null} */
    #pending = null;

    /**
     * @param {{ appId: string, secret: string, tokenUrl?: string, apiBase?: string,
     *   timeout?: number }} options
     */
    constructor(options) {
        this.appId = String(options.appId ?? '');
        this.secret = String(options.secret ?? '');
        this.tokenUrl = options.tokenUrl ?? DEFAULT_TOKEN_URL;
        this.apiBase = String(options.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, '');
        this.timeout = Number(options.timeout ?? 30_000);
    }

    /** 当前缓存的 access_token（仅内部与传输层使用，不要打印） */
    get token() {
        return this.#token;
    }

    /** 抹掉可能出现的敏感信息 */
    #redact(text) {
        let result = String(text ?? '');
        if (this.#token) result = result.split(this.#token).join('***');
        if (this.secret) result = result.split(this.secret).join('***');
        return result;
    }

    /**
     * 取得可用的 access_token
     *
     * 提前 60 秒刷新；并发调用复用同一个进行中的请求。
     * @returns {Promise<string>}
     */
    async ensureToken() {
        if (this.#token && Date.now() < this.#expiresAt) return this.#token;
        if (this.#pending) return this.#pending;

        this.#pending = this.#fetchToken().finally(() => {
            this.#pending = null;
        });
        return this.#pending;
    }

    async #fetchToken() {
        let response;
        try {
            response = await fetch(this.tokenUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ appId: this.appId, clientSecret: this.secret }),
                signal: AbortSignal.timeout(this.timeout),
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new ActionError(
                `获取 QQ 开放平台 access_token 失败: ${this.#redact(message)}`,
                RetCode.NETWORK_ERROR
            );
        }

        const text = await response.text();
        let data = null;
        try {
            data = text ? JSON.parse(text) : null;
        } catch {
            data = text;
        }

        if (!response.ok) {
            const detail = errorMessageOf(data);
            throw new ActionError(
                `获取 QQ 开放平台 access_token 失败（HTTP ${response.status}）${detail ? `: ${this.#redact(detail)}` : ''}`,
                retcodeForStatus(response.status)
            );
        }

        const token = data && typeof data === 'object' ? data.access_token : '';
        if (!token) {
            throw new ActionError('QQ 开放平台未返回 access_token', RetCode.PLATFORM_ERROR);
        }

        const expiresIn = Number(data.expires_in);
        const ttl = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 7200;
        // 提前 60 秒刷新；有效期不足 60 秒时不把缓存期拉长到 60 秒（那会让过期 token 被当有效）
        this.#token = String(token);
        this.#expiresAt = Date.now() + Math.max(0, ttl - 60) * 1000;
        return this.#token;
    }

    /**
     * 调用开放平台接口
     * @param {string} method
     * @param {string} path 以 / 开头的路径，可带查询串
     * @param {Record<string, any>} [body]
     * @returns {Promise<any>} 解析后的响应体，204 返回 null
     */
    async request(method, path, body) {
        const token = await this.ensureToken();
        const headers = {
            Authorization: `Bot ${this.appId}.${token}`,
            'X-Union-Appid': this.appId,
        };
        if (body !== undefined) headers['Content-Type'] = 'application/json';

        let response;
        try {
            response = await fetch(`${this.apiBase}${path}`, {
                method,
                headers,
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: AbortSignal.timeout(this.timeout),
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new ActionError(`QQ 开放平台请求失败: ${this.#redact(message)}`, RetCode.NETWORK_ERROR);
        }

        if (response.status === 204) return null;

        const text = await response.text();
        let data = null;
        try {
            data = text ? JSON.parse(text) : null;
        } catch {
            data = text;
        }

        if (!response.ok) {
            const detail = errorMessageOf(data);
            throw new ActionError(
                `QQ 开放平台请求失败（HTTP ${response.status}）${detail ? `: ${this.#redact(detail)}` : ''}`,
                retcodeForStatus(response.status)
            );
        }
        return data;
    }

    /**
     * 获取网关地址
     * @returns {Promise<{ url: string, shards?: number, session_start_limit?: any }>}
     */
    async getGateway() {
        const data = await this.request('GET', '/gateway');
        const url = data && typeof data === 'object' ? String(data.url ?? '') : '';
        if (!url) throw new ActionError('QQ 开放平台未返回网关地址', RetCode.PLATFORM_ERROR);
        return { ...data, url };
    }
}
