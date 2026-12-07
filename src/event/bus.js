import { withTimeout, describeScope } from '../shared/util.js';
import { Semaphore } from '../shared/semaphore.js';
import { RetCode } from '../shared/retcode.js';
import { toLogText } from '../shared/message/message.js';
import { validateEvent } from './validate.js';
import { logger } from '../shared/logger/logger.js';

/**
 * 事件总线
 *
 * 职责只有三件：结构校验 → 去重 → 交给分发者。
 * 分发者只有一个（`PluginManager` 的全局触发表），匹配与仲裁都在那边做，
 * 总线本身不区分谁处理、也不排队：一条消息再慢也不影响后面的消息。
 */
export class EventBus {
    /** @type {((event: any, meta: any) => unknown) | null} */
    #dispatch = null;
    #dispatchTimeoutMs;
    /** @type {Map<string, number>} */
    #dedupe = new Map();
    #dedupeTtl;
    #dedupeMax;
    #limiter;

    /**
     * @param {{ dedupe?: { ttl?: number, max?: number }, handlerTimeout?: number,
     *   concurrency?: number }} [options]
     */
    constructor(options = {}) {
        this.#dedupeTtl = (options.dedupe?.ttl ?? 300) * 1000;
        this.#dedupeMax = options.dedupe?.max ?? 10_000;
        this.#dispatchTimeoutMs = options.handlerTimeout ?? 120_000;
        this.#limiter = new Semaphore(options.concurrency ?? 0);
    }

    /**
     * 设定分发者
     *
     * 只能有一个：所有插件规则与内核指令都登记在触发表里，由它统一匹配、
     * 仲裁、下发。重复调用会替换掉旧的。
     *
     * @param {(event: any, meta: any) => unknown} handler
     * @param {{ timeoutMs?: number }} [options] 缺省用构造时的 `handlerTimeout`
     */
    setDispatcher(handler, options = {}) {
        if (typeof handler !== 'function') throw new TypeError('分发者必须是函数');
        this.#dispatch = handler;
        if (Number.isFinite(options.timeoutMs)) this.#dispatchTimeoutMs = Number(options.timeoutMs);
        return this;
    }

    /**
     * 发布事件
     *
     * `ok` 表示事件被**接受**（结构合法、未被去重丢弃），不代表有人处理；
     * `passed` 是分发者的结论（`true` = 没人阻止传递）。
     *
     * @param {any} event OneBot v12 事件
     * @param {{ adapterId?: string, connectionId?: string }} [meta]
     * @returns {Promise<{ ok: boolean, passed?: boolean, skipped?: string, errors?: string[] }>}
     */
    async publish(event, meta = {}) {
        const checked = validateEvent(event);
        if (!checked.ok) {
            logger.warn(`丢弃非法事件: ${checked.errors.join('; ')}`);
            return { ok: false, errors: checked.errors };
        }

        // 采用最多处理一次语义：先记录 ID，再执行；失败不会自动重试。
        if (this.#isDuplicate(event.id)) return { ok: true, skipped: 'duplicate' };

        this.#log(event);
        if (!this.#dispatch) return { ok: true, passed: false };

        // 不同消息互相不阻塞：只受全局并发上限约束。
        // 超时只表示「不再等结果」，名额立即归还；未被取消的处理会继续跑到底，
        // 极端情况下实际在跑的处理数可短暂超过 concurrency。
        const passed = await this.#limiter.run(() => this.#run(event, meta));
        return { ok: true, passed };
    }

    async #run(event, meta) {
        try {
            return (
                (await withTimeout(
                    Promise.resolve(this.#dispatch(event, meta)),
                    this.#dispatchTimeoutMs,
                    '事件处理超时',
                    RetCode.INTERNAL_HANDLER_ERROR
                )) === true
            );
        } catch (error) {
            logger.error(`处理事件 ${event.id} 失败: ${errorMessage(error)}`);
            return false;
        }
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
        const text = toLogText(event.message);
        logger.info(`${sender} -> ${self} (${scope}): ${text}`);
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

    /** 清空分发者与去重状态 */
    dispose() {
        this.#dispatch = null;
        this.#dedupe.clear();
    }
}

function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
