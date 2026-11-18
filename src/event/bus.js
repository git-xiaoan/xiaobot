import { withTimeout, truncate, describeScope } from '../shared/util.js';
import { createMatcher } from './filter.js';
import { Semaphore } from '../shared/semaphore.js';
import { RetCode } from '../shared/retcode.js';
import { toLogText } from '../shared/message/message.js';
import { validateEvent } from './validate.js';
import { logger } from '../shared/logger/logger.js';

/**
 * 订阅者优先级
 *
 * 同一优先级内并行，跨优先级串行。内核指令用最高优先级，
 * 命中后 `ctx.stop()` 拦住后续组。
 */
export const EventPriority = Object.freeze({
    /** 内核指令：最先执行，命中即拦下 */
    KERNEL: -1000,
    /** 插件与其它内部模块：彼此并行 */
    DEFAULT: 0,
});

/**
 * 事件总线
 *
 * 职责：结构校验 → 去重 → 按会话串行分发订阅者。
 * 订阅者以 `owner` 标记归属；分发粒度为优先级组：组间串行、组内并行。
 */
export class EventBus {
    /** @type {Array<{ id: number, owner: string | null, priority: number, matcher: (e: any, m?: any) => boolean, handler: Function }>} */
    #subscribers = [];
    #seq = 0;
    /** @type {Map<string, number>} */
    #dedupe = new Map();
    /** @type {Map<string, Promise<void>>} */
    #chains = new Map();
    #dedupeTtl;
    #dedupeMax;
    #handlerTimeout;
    #limiter;

    /**
     * @param {{ dedupe?: { ttl?: number, max?: number }, handlerTimeout?: number,
     *   concurrency?: number }} [options]
     */
    constructor(options = {}) {
        this.#dedupeTtl = (options.dedupe?.ttl ?? 300) * 1000;
        this.#dedupeMax = options.dedupe?.max ?? 10_000;
        this.#handlerTimeout = options.handlerTimeout ?? 10_000;
        this.#limiter = new Semaphore(options.concurrency ?? 0);
    }

    /**
     * 订阅事件
     *
     * 返回取消函数；`owner` 只用于错误日志归属。
     *
     * @param {{ owner?: string | null, priority?: number, matcher?: unknown, handler: Function }} options
     *   `priority` 越小越先执行（见 `EventPriority`）；同优先级并行
     */
    subscribe(options) {
        const { owner = null, priority = EventPriority.DEFAULT, matcher = null, handler } = options;
        if (typeof handler !== 'function') throw new TypeError('订阅者 handler 必须是函数');
        if (!Number.isFinite(priority)) throw new TypeError(`订阅者 ${owner ?? 'internal'} 的 priority 必须是数字`);
        const id = (this.#seq += 1);
        this.#subscribers.push({ id, owner, priority, matcher: createMatcher(matcher), handler });
        return () => this.#unsubscribe(id);
    }

    #unsubscribe(id) {
        const index = this.#subscribers.findIndex((item) => item.id === id);
        if (index >= 0) this.#subscribers.splice(index, 1);
    }

    /** 当前订阅者数量 */
    get size() {
        return this.#subscribers.length;
    }

    /**
     * 发布事件
     *
     * `ok` 表示事件被**接受**（结构合法、未被去重丢弃），不代表处理成功；
     * 单个 handler 的成败看 `failed`。
     *
     * @param {any} event OneBot v12 事件
     * @param {{ adapterId?: string, connectionId?: string }} [meta]
     * @returns {Promise<{ ok: boolean, total?: number, failed?: number, stopped?: boolean,
     *   skipped?: string, errors?: string[] }>}
     */
    async publish(event, meta = {}) {
        const checked = validateEvent(event);
        if (!checked.ok) {
            logger.warn(`丢弃非法事件: ${checked.errors.join('; ')}`);
            return { ok: false, errors: checked.errors };
        }

        // 采用最多处理一次语义：先记录 ID，再执行 handler；失败不会自动重试。
        if (this.#isDuplicate(event.id)) return { ok: true, skipped: 'duplicate' };

        this.#log(event);

        const ctx = {
            event,
            meta,
            stopped: false,
            stop() {
                this.stopped = true;
            },
        };
        /** @type {{ total: number, failed: number }} */
        const stats = { total: 0, failed: 0 };

        try {
            await this.#dispatch(ctx, stats);
        } catch (error) {
            logger.error(`事件处理失败 ${event.id}: ${errorMessage(error)}`);
        }
        return { ok: true, total: stats.total, failed: stats.failed, stopped: ctx.stopped };
    }

    /**
     * 入站日志
     *
     * 消息用 info，其它类型降为 debug。内容取 `alt_message`。
     * @param {any} event
     */
    #log(event) {
        if (event.type !== 'message') {
            logger.debug(`${event.type}.${event.detail_type}${event.sub_type ? `.${event.sub_type}` : ''}`);
            return;
        }

        const self = event.self?.user_id ?? '?';
        const sender = event.user_id ?? '?';
        // 对方已作为发送者出现在行首，私聊不再重复一遍 id
        const scope = describeScope(event, { includeUser: false });
        // 媒体一律给出可点开的来源（相对路径 / URL），不只写 [图片]
        const text = truncate(toLogText(event.message));
        logger.info(`${sender} -> ${self} (${scope}): ${text}`);
    }

    async #dispatch(ctx, stats) {
        const matched = this.#subscribers.filter((item) => item.matcher(ctx.event, ctx.meta));
        if (!matched.length) return;

        const key = conversationKey(ctx.event);
        await this.#enqueue(key, () => this.#limiter.run(() => this.#runMatched(matched, ctx, stats)));
    }

    /**
     * 按优先级分组执行
     *
     * 组间串行（`ctx.stop()` 只拦后续组），组内并行。
     * @param {Array<any>} matched
     * @param {any} ctx
     * @param {{ total: number, failed: number }} stats
     */
    async #runMatched(matched, ctx, stats) {
        if (matched.length === 1) {
            await this.#runHandler(matched[0], ctx, stats);
            return;
        }

        for (const group of groupByPriority(matched)) {
            if (ctx.stopped) break;
            // 单元素组直接跑，省一层 Promise
            if (group.length === 1) await this.#runHandler(group[0], ctx, stats);
            else await Promise.all(group.map((item) => this.#runHandler(item, ctx, stats)));
        }
    }

    async #runHandler(item, ctx, stats) {
        stats.total += 1;
        try {
            await withTimeout(
                Promise.resolve(item.handler(ctx.event, ctx.meta, ctx)),
                this.#handlerTimeout,
                '事件处理超时',
                RetCode.INTERNAL_HANDLER_ERROR
            );
        } catch (error) {
            stats.failed += 1;
            const owner = item.owner ?? 'internal';
            logger.error(`[${owner}] 处理事件 ${ctx.event.id} 失败: ${errorMessage(error)}`);
        }
    }

    /** 同一会话串行，跨会话并行 */
    #enqueue(key, task) {
        const previous = this.#chains.get(key) ?? Promise.resolve();
        const run = previous.then(task, task);
        const tail = run.catch(() => {});
        this.#chains.set(key, tail);
        tail.then(() => {
            if (this.#chains.get(key) === tail) this.#chains.delete(key);
        });
        return run;
    }

    /**
     * 事件 id 是否已处理过
     *
     * 重复的 id 直接返回 true，不刷新时间戳，因此 Map 的插入顺序就是时间顺序。
     * 溢出时先按 TTL 清理，仍超限才牺牲最老的记录。
     */
    #isDuplicate(id) {
        if (!id) return false;
        const now = Date.now();
        const seen = this.#dedupe.get(id);
        if (seen !== undefined && now - seen < this.#dedupeTtl) return true;

        // 过期的旧记录先删再插，Map 里不堆积失效条目
        if (seen !== undefined) this.#dedupe.delete(id);
        this.#dedupe.set(id, now);

        if (this.#dedupe.size > this.#dedupeMax) this.#evict(now);
        return false;
    }

    /**
     * 溢出清理：先删过期条目，仍超限才牺牲最老的
     *
     * 清理后仍超限说明 TTL 窗口内事件数已大于容量，此时告警。
     * @param {number} now
     */
    #evict(now) {
        for (const [key, at] of this.#dedupe) {
            if (now - at < this.#dedupeTtl) break;
            this.#dedupe.delete(key);
        }
        if (this.#dedupe.size <= this.#dedupeMax) return;

        logger.warn(
            `去重容量不足（max=${this.#dedupeMax}）：${this.#dedupeTtl / 1000}s 窗口内的事件数已超出，` +
                '部分重复事件可能被重复处理；请调大 kernel.dedupe.max'
        );
        for (const key of this.#dedupe.keys()) {
            if (this.#dedupe.size <= this.#dedupeMax) break;
            this.#dedupe.delete(key);
        }
    }

    /** 清空订阅与状态 */
    dispose() {
        this.#subscribers = [];
        this.#dedupe.clear();
        this.#chains.clear();
    }
}

/** 会话键：同一账号 + 同一会话串行 */
export function conversationKey(event) {
    const platform = event?.self?.platform ?? '';
    const selfId = event?.self?.user_id ?? '';
    const target = event?.group_id ?? event?.channel_id ?? event?.user_id ?? event?.guild_id ?? '';
    return `${platform}:${selfId}|${event?.detail_type ?? ''}|${target}`;
}

/**
 * 按优先级分组，保持注册顺序
 * @param {Array<{ priority: number }>} items
 * @returns {Array<Array<any>>}
 */
function groupByPriority(items) {
    const sorted = [...items].sort((a, b) => a.priority - b.priority);
    const groups = [];
    let current = null;
    for (const item of sorted) {
        if (!current || current.priority !== item.priority) {
            current = { priority: item.priority, items: [] };
            groups.push(current);
        }
        current.items.push(item);
    }
    return groups.map((group) => group.items);
}

function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
