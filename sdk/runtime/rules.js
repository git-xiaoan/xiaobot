import { createMatcher } from '../../src/event/filter.js';
import { PluginError } from '../../src/shared/errors.js';

/**
 * 规则表
 *
 * 一个插件无论声明多少条规则，只向事件总线订阅一次。
 * 规则按 `priority` 升序（数值越小越先执行），同一优先级按声明顺序。
 *
 * ```js
 * { reg: /^#帮助$/, fnc: 'help' }
 * ```
 *
 * 处理器返回 `true` 表示「已处理」，后续规则不再执行。
 */
export class RuleTable {
    /** @type {Array<{ regex: RegExp, handler: Function, filter: Function, priority: number, seq: number }>} */
    #entries = [];
    #seq = 0;

    /**
     * 添加一条规则
     * @param {{
     *   reg: string | RegExp,
     *   handler: Function,
     *   event?: string | null,
     *   priority?: number,
     * }} options
     * @returns {() => void} 注销函数
     */
    add({ reg, handler, event = null, priority = 5000 }) {
        if (typeof handler !== 'function') {
            throw new PluginError('规则的处理函数必须是函数');
        }
        const entry = {
            regex: toRegExp(reg),
            handler,
            filter: createMatcher(event),
            priority: Number.isFinite(Number(priority)) ? Number(priority) : 5000,
            seq: (this.#seq += 1),
        };

        this.#entries.push(entry);
        this.#entries.sort((a, b) => a.priority - b.priority || a.seq - b.seq);

        return () => {
            const index = this.#entries.indexOf(entry);
            if (index >= 0) this.#entries.splice(index, 1);
        };
    }

    /**
     * 按优先级依次执行命中的规则
     *
     * 处理器返回 `true` 表示已处理，后续规则不再执行。
     *
     * @param {{ event: any, meta?: any, text: string }} session
     * @param {(entry: any, match: RegExpExecArray) => any} exec
     * @returns {Promise<boolean>} 是否有规则返回了 true
     */
    async run(session, exec) {
        const text = session.text ?? '';
        for (const entry of this.#entries) {
            if (!entry.filter(session.raw, session.meta)) continue;
            const match = entry.regex.exec(text);
            if (!match) continue;

            // 命中信息挂到会话上，处理器里可以直接用 e.match / e.args
            session.match = match;
            session.args = match.groups ?? {};
            session.matched = match[0];

            const result = await exec(entry, match);
            if (result === true) return true;
        }
        return false;
    }

    /** 供调试输出 */
    clear() {
        this.#entries = [];
    }
}

/**
 * 归一化为不带 `g` 标志的正则
 * （带 `g` 的 `exec` 会记忆 `lastIndex`，同一条消息重复匹配会漏）
 * @param {string | RegExp} reg
 */ function toRegExp(reg) {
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
