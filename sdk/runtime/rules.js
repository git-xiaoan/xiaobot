import { PluginError } from '../../src/shared/errors.js';

/**
 * 规则表
 *
 * 规则只在装配期登记一次：本表保存实现，`describe()` 把触发条件报给宿主，
 * 宿主命中的条目带着 `index` 回来，由 `byIndex()` 找回实现执行。
 *
 * ```js
 * { reg: /^#帮助$/, fnc: 'help' }
 * ```
 */
export class RuleTable {
    /** @type {Array<{ index: number, regex: RegExp, handler: Function, event: any, priority: number }>} */
    #entries = [];
    #seq = 0;

    /**
     * 添加一条规则
     * @param {{
     *   reg: string | RegExp,
     *   handler: Function,
     *   event?: unknown,
     *   priority?: number,
     * }} options
     * @returns {() => void} 注销函数
     */
    add({ reg, handler, event = null, priority = 5000 }) {
        if (typeof handler !== 'function') {
            throw new PluginError('规则的处理函数必须是函数');
        }
        const index = (this.#seq += 1);
        const entry = {
            index,
            regex: toRegExp(reg),
            handler,
            event,
            // 只认数字：`Number(null)` 是 0，会把 null 排到所有默认值之前
            priority: typeof priority === 'number' && Number.isFinite(priority) ? priority : 5000,
        };

        this.#entries.push(entry);

        return () => {
            const at = this.#entries.indexOf(entry);
            if (at >= 0) this.#entries.splice(at, 1);
        };
    }

    /**
     * 按 `index` 取一条规则
     * @param {number} index
     */
    byIndex(index) {
        return this.#entries.find((entry) => entry.index === index) ?? null;
    }

    /**
     * 跨线程可传输的触发描述
     *
     * 规则只在装配期注册，`event` 来自声明的 `event` 字段，
     * 只能是字符串、字符串数组或空。非法写法直接报错，不静默丢弃。
     * @returns {Array<{ index: number, source: string, flags: string, event: any,
     *   priority: number }>}
     */
    describe() {
        return this.#entries.map((entry) => ({
            index: entry.index,
            source: entry.regex.source,
            flags: entry.regex.flags,
            event: normalizeFilter(entry.event),
            priority: entry.priority,
        }));
    }

    /** 供调试输出 */
    clear() {
        this.#entries = [];
    }
}

/**
 * 把事件过滤器化简为可跨线程传递的形式
 *
 * 只接受 null / 字符串 / 字符串数组；其余写法在装载期报错。
 * @param {unknown} filter
 */
function normalizeFilter(filter) {
    if (filter === null || filter === undefined) return null;
    if (typeof filter === 'string') return filter;
    if (Array.isArray(filter) && filter.every((item) => typeof item === 'string')) {
        return [...filter];
    }
    throw new PluginError(
        `规则的 event 只能是字符串或字符串数组（当前为 ${Array.isArray(filter) ? '数组含非字符串' : typeof filter}）`
    );
}

/**
 * 归一化为不带 `g` 标志的正则
 * （带 `g` 的 `exec` 会记忆 `lastIndex`，同一条消息重复匹配会漏）
 * @param {string | RegExp} reg
 */
function toRegExp(reg) {
    if (reg instanceof RegExp) {
        return new RegExp(reg.source, reg.flags.replace('g', ''));
    }
    const text = String(reg ?? '');
    if (!text) throw new PluginError('规则的 reg 不能为空');
    try {
        return new RegExp(text);
    } catch (error) {
        throw new PluginError(`无效的正则表达式: ${text}`, { cause: error });
    }
}
