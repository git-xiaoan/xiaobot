import { createMatcher } from './filter.js';
import { messageOf } from '../shared/util.js';
import { logger } from '../shared/logger/logger.js';

/** 触发器优先级：数值越小越先问 */
export const TriggerPriority = Object.freeze({
    /** 内核指令（`/plugin` 这类）：最先，命中即止 */
    KERNEL: -1000,
    /** 插件规则的默认值 */
    DEFAULT: 5000,
});

/**
 * 全局触发表
 *
 * 插件规则与内核指令都登记在这里，事件只有一条分发路径：
 * 按 (priority, owner, seq) 升序匹配，命中后交给 handler 执行。
 * handler 的返回值决定要不要继续：
 *   `true`  = 允许继续交给下一条
 *   `false` = 到此为止，后面的收不到
 *   其余（undefined / 抛错 / 超时）一律按停止处理
 */
export class TriggerTable {
    /** @type {Array<{ seq: number, owner: string, label: string, priority: number,
     *   matcher: (e: any, m?: any) => boolean, test: Function | null, handler: Function }>} */
    #entries = [];
    #seq = 0;

    /**
     * 登记一条触发器
     *
     * `filter` 是事件过滤器（字符串/字符串数组/空），`test` 是额外匹配条件，
     * 返回真值即命中，该值会作为 `detail` 交给 handler。
     *
     * @param {{ owner: string, label?: string, priority?: number,
     *   filter?: unknown, test?: (event: any, meta?: any) => any,
     *   handler: (event: any, meta: any, detail: any) => unknown | Promise<unknown> }} options
     * @returns {() => void} 注销
     */
    add({ owner, label, priority = TriggerPriority.DEFAULT, filter = null, test = null, handler }) {
        if (typeof handler !== 'function') throw new TypeError(`触发器 ${owner} 的 handler 必须是函数`);
        const entry = {
            seq: (this.#seq += 1),
            owner,
            label: label ?? owner,
            // 只认数字：`null` 会被 Number() 变成 0，排到所有默认值之前
            priority: typeof priority === 'number' && Number.isFinite(priority) ? priority : TriggerPriority.DEFAULT,
            matcher: createMatcher(filter),
            test: typeof test === 'function' ? test : null,
            handler,
        };

        this.#entries.push(entry);
        this.#entries.sort(compareEntries);

        return () => {
            const at = this.#entries.indexOf(entry);
            if (at >= 0) this.#entries.splice(at, 1);
        };
    }

    /** 当前触发器数量 */
    get size() {
        return this.#entries.length;
    }

    /**
     * 按顺序匹配并下发
     *
     * handler 显式返回 `true` 才继续问下一条；`false` 或其它任何值（含超时、
     * 抛错）都停止。
     * 遍历快照：handler 期间插件被停用注销条目，不会让本次分发漏掉或错位。
     * @param {any} event
     * @param {any} meta
     * @returns {Promise<boolean>} 是否继续到了结尾（没人阻止传递）
     */
    async dispatch(event, meta) {
        for (const entry of [...this.#entries]) {
            if (!entry.matcher(event, meta)) continue;

            let detail;
            try {
                detail = entry.test ? entry.test(event, meta) : true;
            } catch (error) {
                logger.error(`[${entry.label}] 匹配事件 ${event?.id} 失败: ${messageOf(error)}`);
                continue;
            }
            if (!detail) continue;

            let pass = false;
            try {
                pass = (await entry.handler(event, meta, detail)) === true;
            } catch (error) {
                logger.error(`[${entry.label}] 处理事件 ${event?.id} 失败: ${messageOf(error)}`);
            }
            if (!pass) return false;
        }
        return true;
    }

    /** 清空（停用框架时调用） */
    clear() {
        this.#entries = [];
    }
}

/** priority → 归属 → 登记顺序，保证顺序可复现 */
function compareEntries(a, b) {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.owner !== b.owner) return a.owner < b.owner ? -1 : 1;
    return a.seq - b.seq;
}
