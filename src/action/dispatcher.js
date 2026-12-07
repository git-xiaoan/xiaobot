import { ActionError, ConfigError } from '../shared/errors.js';
import { assertSupportedSegments, normalizeMessage, toLogText } from '../shared/message/message.js';
import { isRecord } from '../shared/validate.js';
import { targetOf } from '../core/account/rate-limit.js';
import { withTimeout, describeScope } from '../shared/util.js';
import { Semaphore } from '../shared/semaphore.js';
import { REQUIRED_PARAMS, SEND_TARGET_FIELDS, hasValue } from './spec.js';
import { fail, fromError, ok } from './response.js';
import { RetCode } from '../shared/retcode.js';
import { logger } from '../shared/logger/logger.js';
import { MediaCache } from '../shared/media/cache.js';
import { CACHE_DIR } from '../shared/paths.js';

/**
 * 动作分发器
 *
 * 三个来源依次判定：
 * 1. 内核内置动作（元动作），不需要账号
 * 2. 适配器动作，需要账号 + 能力声明
 * 3. 都找不到 → 10002
 */ export class ActionDispatcher {
    /** @type {Map<string, Function>} */
    #handlers = new Map();
    #accounts;
    /** @type {Map<string, any>} */
    #adapters;
    #timeoutMs;
    #limiter;
    /** @type {MediaCache | null} 出站媒体缓存：插件给的路径 / URL / base64 统一落本地 */
    #mediaCache;

    /**
     * @param {{ accounts: any, adapters: Map<string, any>, timeoutMs?: number,
     *   concurrency?: number, cacheConfig?: { enabled?: boolean, maxMb?: number, maxFileMb?: number } }} options
     */
    constructor({ accounts, adapters, timeoutMs = 30_000, concurrency = 0, cacheConfig = null }) {
        this.#accounts = accounts;
        this.#adapters = adapters;
        this.#timeoutMs = timeoutMs;
        this.#limiter = new Semaphore(concurrency);
        this.#mediaCache =
            cacheConfig?.enabled === false
                ? null
                : new MediaCache({
                      dir: CACHE_DIR,
                      maxMb: cacheConfig?.maxMb,
                      maxFileMb: cacheConfig?.maxFileMb,
                  });
    }

    /**
     * 注册内核内置动作
     * @param {string} action
     * @param {(ctx: { accountId?: string, params: Record<string, any> }) => any} handler
     */
    register(action, handler) {
        if (typeof action !== 'string' || !action) throw new TypeError('动作名必须是非空字符串');
        if (typeof handler !== 'function') throw new TypeError(`动作 ${action} 的处理器必须是函数`);
        // 重复注册视为代码写错
        if (this.#handlers.has(action)) throw new ConfigError(`动作重复注册: ${action}`);
        this.#handlers.set(action, handler);
        return this;
    }

    /** 内置动作列表 */
    list() {
        return [...this.#handlers.keys()];
    }

    /**
     * 账号所属适配器的能力声明
     * @param {string} accountId
     */
    capabilitiesOf(accountId) {
        const account = this.#accounts.get(accountId);
        if (!account) return null;
        return this.#adapters.get(account.adapterId)?.capabilities ?? null;
    }

    /**
     * 调用动作
     *
     * `origin` 是日志归属：谁发起了这次调用（`Plugin` / `Command` / `Adapter`）。
     * `silent` 为真时不写出站日志，供 `/log` 这类「输出就是日志」的回复使用。
     *
     * @param {{ accountId?: string, action: string, params?: Record<string, any>, echo?: string,
     *   origin?: string | null, silent?: boolean }} request
     */
    async call(request) {
        const { accountId, action, echo, origin = null, silent = false } = request ?? {};
        // 调用方可能误传 null / 数组：归一成对象，否则下面的字段访问会抛 TypeError（变成 20002）
        const params = isRecord(request?.params) ? request.params : {};

        if (typeof action !== 'string' || !action) {
            return fail(RetCode.BAD_REQUEST, '动作名必须是非空字符串', echo);
        }

        const builtin = this.#handlers.get(action);
        if (builtin) {
            try {
                // 内置动作同样受超时约束
                const result = await withTimeout(
                    builtin({ accountId, params, action }),
                    this.#timeoutMs,
                    `动作 ${action} 超时`,
                    RetCode.INTERNAL_HANDLER_ERROR
                );
                return attachEcho(result ?? ok(), echo);
            } catch (error) {
                return fromError(error, echo);
            }
        }

        if (!accountId) return fail(RetCode.WHO_AM_I, '未指定机器人账号', echo);

        let account;
        try {
            account = this.#accounts.require(accountId);
        } catch (error) {
            return fromError(error, echo);
        }

        if (!account.online) {
            return fail(RetCode.PLATFORM_ERROR, `账号 ${accountId} 当前不可用: ${account.status}`, echo);
        }

        const adapter = this.#adapters.get(account.adapterId);
        if (!adapter) return fail(RetCode.UNKNOWN_SELF, `账号 ${accountId} 绑定的适配器不存在`, echo);

        if (!adapter.capabilities.supportsAction(action)) {
            return fail(RetCode.UNSUPPORTED_ACTION, `适配器 ${adapter.type} 不支持动作 ${action}`, echo);
        }

        // 归一化结果只在本地流转，不改写调用方的对象
        let payload = params;
        try {
            payload = this.#validateParams(action, params);
            if (action === 'send_message') {
                assertSupportedSegments(payload.message, adapter.capabilities.segments);
                // 入站侧有同样校验，出站不能只靠适配器自己报错
                if (!adapter.capabilities.supportsDetailType(payload.detail_type)) {
                    throw new ActionError(
                        `适配器 ${adapter.type} 不支持 detail_type=${payload.detail_type}`,
                        RetCode.UNSUPPORTED_PARAM
                    );
                }
            }
        } catch (error) {
            return fromError(error, echo);
        }

        // 出站媒体先落本地：插件给路径 / URL / base64 都归一成 temp/cache 下的路径，
        // 适配器因此只需处理一种形态（与入站对称）。
        // 缓存在消息段上就地改写，此前的 payload 可能与调用方共享同一批段对象，
        // 这里统一深拷贝一次，保证派发过程不改写调用方的数据。
        if (action === 'send_message' && this.#mediaCache && Array.isArray(payload.message)) {
            payload = { ...payload, message: cloneSegments(payload.message) };
            try {
                await this.#mediaCache.attach({ type: 'message', message: payload.message }, null, {
                    target: 'file_id',
                });
            } catch (error) {
                // 缓存失败不阻断发送：适配器仍能拿到插件原始标识
                logger.warn(`出站媒体缓存失败: ${error instanceof Error ? error.message : error}`);
            }
        }

        // 账号级限流：未配置 limits 时是空操作
        await account.throttle(targetOf(action, payload));

        try {
            const response = await this.#limiter.run(() =>
                withTimeout(
                    adapter.callAction({ action, params: payload, self: account.self, echo, origin }),
                    this.#timeoutMs,
                    // 超时归处理器错误（20002），不是网络错误
                    `动作 ${action} 超时`,
                    RetCode.INTERNAL_HANDLER_ERROR
                )
            );
            const normalized = normalizeResponse(response, echo);
            if (normalized.status === 'ok') this.#log(action, account, payload, silent);
            return normalized;
        } catch (error) {
            logger.error(`动作 ${action} 执行失败: ${error instanceof Error ? error.message : error}`);
            return fromError(error, echo);
        }
    }

    /**
     * 出站日志
     *
     * 只记 `send_message`；失败不在这里记（上面 catch 已有 error 日志）。
     * `silent` 的内容来自日志本身（如 `/log`），只显示不落盘，否则会自我复制。
     *
     * @param {string} action
     * @param {any} account
     * @param {Record<string, any>} params
     * @param {boolean} [silent]
     */
    #log(action, account, params, silent = false) {
        if (action !== 'send_message') return;

        const self = account?.self?.user_id ?? '?';
        // 出站需要写出收件人，所以带 user_id
        const scope = describeScope(params);
        const text = toLogText(params.message);
        if (silent) {
            logger.display(`${self} -> ${scope}: ${text}`);
            return;
        }
        logger.info(`${self} -> ${scope}: ${text}`);
    }

    /**
     * 标准动作的通用参数校验
     *
     * 参数表见 `spec.js`：标准动作按表校验，扩展动作与无参动作直接放行。
     * 返回可直接下发的参数，不修改入参。
     *
     * @param {string} action
     * @param {Record<string, any>} params
     * @returns {Record<string, any>}
     */
    #validateParams(action, params) {
        if (action === 'send_message') return this.#validateSendMessage(params);

        const required = REQUIRED_PARAMS[action];
        if (!required) return params; // 无参动作与扩展动作不校验

        for (const field of required) {
            if (!hasValue(params[field])) {
                throw new ActionError(`${action} 缺少参数 ${field}`, RetCode.BAD_PARAM);
            }
        }
        return params;
    }

    /**
     * `send_message` 的目标字段随 detail_type 变化
     * @param {Record<string, any>} params
     * @returns {Record<string, any>}
     */
    #validateSendMessage(params) {
        const detailType = params.detail_type;
        if (typeof detailType !== 'string' || !detailType) {
            throw new ActionError('send_message 缺少 detail_type', RetCode.BAD_PARAM);
        }

        const fields = SEND_TARGET_FIELDS[detailType];
        if (!fields) {
            throw new ActionError(
                `send_message 不支持 detail_type=${detailType}（应为 ${Object.keys(SEND_TARGET_FIELDS).join(' / ')}）`,
                RetCode.BAD_PARAM
            );
        }

        for (const field of fields) {
            if (!hasValue(params[field])) {
                throw new ActionError(`detail_type=${detailType} 时必须提供 ${field}`, RetCode.BAD_PARAM);
            }
        }

        // undefined / null 都算没提供：否则 null 会被归一成空数组，静默发出空消息
        if (params.message === undefined || params.message === null) {
            throw new ActionError('send_message 缺少 message', RetCode.BAD_PARAM);
        }

        return { ...params, message: normalizeMessage(params.message) };
    }
}

/**
 * 拷贝消息段（段与 `data` 各一层）
 *
 * 媒体缓存会就地改写 `data.file_id` / `file_path` 等字段，
 * 拷贝后改写不会落到调用方持有的段对象上。
 * @param {Array<{ type: string, data: Record<string, any> }>} segments
 */
function cloneSegments(segments) {
    return segments.map((segment) =>
        segment && typeof segment === 'object' ? { ...segment, data: { ...(segment.data ?? {}) } } : segment
    );
}

/** 补全响应字段，保证符合 OneBot v12 动作响应格式 */
export function normalizeResponse(response, echo) {
    if (!response || typeof response !== 'object') {
        return fail(RetCode.BAD_HANDLER, '适配器返回了非法响应', echo);
    }
    const status = response.status === 'ok' ? 'ok' : 'failed';
    // 失败却没给 retcode 时用 20002（处理器错误），而不是 20001（响应非法）
    const fallback = status === 'ok' ? RetCode.OK : RetCode.INTERNAL_HANDLER_ERROR;
    const retcode = Number.isInteger(response.retcode) ? response.retcode : fallback;
    const result = {
        status,
        retcode,
        data: response.data ?? null,
        message: typeof response.message === 'string' ? response.message : '',
    };
    return attachEcho(result, echo);
}

function attachEcho(response, echo) {
    if (echo !== undefined && echo !== '') response.echo = echo;
    return response;
}
