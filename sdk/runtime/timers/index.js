/**
 * 定时器（SDK 侧）
 *
 * 在插件自己的线程里创建，回调也在本线程执行，`this` 绑定到插件入口类。
 * 任务定义落盘，暂停、停用与进程重启后都能还原。
 *
 * 每个任务由插件自己给 `key`：同一个 key 再次登记就是更新，不会重复创建，
 * 因此 `onStart` 里声明式创建天然幂等。
 *
 * 回调用**方法名**：函数无法序列化，传函数只活在内存里（重启后丢失）并会告警。
 * 业务数据用 `data` 传，随任务落盘，触发时作为第一个参数交给回调。
 *
 * 四个登记方法都是 `(key, 规则, handler?, options?)`：
 * - `handler` 可传方法名、函数，或直接给 `options`（此时回调用 `key` 作方法名）
 * - `options` 是 `TaskOptions`（`{ label?, data? }`）
 *
 * 「什么时候触发」在 `handles.js`，「怎么存」在 `store.js`，本文件只编排。
 *
 * @module runtime/timers
 */

import { logger } from '../../../src/shared/logger/logger.js';
import { createHandle } from './handles.js';
import { TimerStore } from './store.js';
import { assertCron, assertKey, assertPositive, describe, toTimestamp } from './validate.js';

export class Timers {
    /** @type {Map<string, { def: any, handler: Function | null }>} 定义；handler 为 null 表示实现缺失（保留在磁盘） */
    #tasks = new Map();
    /** @type {Map<string, { cancel: () => void, next?: () => number | null }>} */
    #handles = new Map();
    /** @type {((error: unknown, label: string) => void) | null} */
    #onError;
    /** @type {() => boolean} */
    #shouldRun;
    /** @type {((name: string) => Function | null) | null} 按方法名找实现 */
    #resolve;
    /** @type {TimerStore} */
    #store;
    /** 暂停中：定义保留、句柄暂停创建 */
    #paused = false;

    /**
     * @param {{
     *   onError?: (error: unknown, label: string) => void,
     *   shouldRun?: () => boolean,
     *   resolve?: (name: string) => Function | null,
     *   file?: string | null,
     * }} [options]
     */
    constructor({ onError, shouldRun, resolve, file } = {}) {
        this.#onError = onError ?? null;
        this.#shouldRun = shouldRun ?? (() => true);
        this.#resolve = resolve ?? null;
        this.#store = new TimerStore(file);
    }

    /** 活跃任务数（暂停中为 0） */
    get size() {
        return this.#handles.size;
    }

    /** 已登记的任务定义数（含暂停中与实现缺失的） */
    get defined() {
        return this.#tasks.size;
    }

    /**
     * 运行期补齐持久化位置与实现查找（`setup` 阶段调用一次）
     * @param {{ file?: string | null, resolve?: (name: string) => Function | null }} [options]
     */
    configure({ file, resolve } = {}) {
        if (file !== undefined) this.#store.configure(file);
        if (resolve !== undefined) this.#resolve = resolve;
        return this;
    }

    // ── 登记 ────────────────────────────────────────────────

    /** 固定间隔；同一 `key` 再次登记即更新 */
    interval(key, ms, handler, options) {
        assertPositive(ms, 'interval');
        return this.#add({ kind: 'interval', ms }, key, handler, options);
    }

    /** 一次性延时；落盘存**绝对触发时刻**，重启后按剩余时间重建 */
    timeout(key, ms, handler, options) {
        assertPositive(ms, 'timeout');
        return this.#add({ kind: 'timeout', at: Date.now() + ms }, key, handler, options);
    }

    /** 指定时刻（一次性），`when` 为 `Date` 或时间戳 */
    at(key, when, handler, options) {
        const at = toTimestamp(when);
        return this.#add({ kind: 'at', at }, key, handler, options);
    }

    /** cron 表达式：六段（含秒）或五段 */
    cron(key, expression, handler, options) {
        if (typeof expression !== 'string' || !expression.trim()) {
            throw new TypeError('cron 表达式必须是非空字符串');
        }
        // 先校验表达式，避免先登记后报错留下脏定义
        assertCron(expression);
        return this.#add({ kind: 'cron', expression }, key, handler, options);
    }

    /**
     * 取一条任务概要
     * @param {string} key
     * @param {boolean} [includeData] 带业务数据（调用方自己写的，默认不返回）
     */
    get(key, includeData = false) {
        const task = this.#tasks.get(key);
        if (!task) return null;
        const info = {
            key,
            ...describe(task.def),
            // 实现缺失：记录还在磁盘上，但永远不会触发
            orphan: !task.handler,
            nextRun: this.#nextRunOf(key),
        };
        if (includeData) info.data = task.def.data;
        return info;
    }

    /**
     * 列出全部任务概要
     * @param {boolean} [includeData] 带业务数据
     */
    list(includeData = false) {
        return [...this.#tasks.keys()].map((key) => this.get(key, includeData));
    }

    /** 是否已登记该 key */
    has(key) {
        return this.#tasks.has(key);
    }

    /** 取消一条任务 */
    cancel(key) {
        if (!this.#tasks.delete(key)) return false;
        this.#cancelHandle(key);
        this.#write();
        return true;
    }

    // ── 持久化与生命周期 ────────────────────────────────────

    /**
     * 从磁盘读回任务定义
     *
     * 只恢复定义，不建句柄 —— 实现要靠 `resolve` 按名字找，
     * 因此必须在插件 attach 之后调用。
     */
    load() {
        let orphan = 0;

        for (const def of this.#store.read()) {
            if (!def || typeof def.key !== 'string' || !def.key) continue;
            const handler = this.#resolve?.(def.handler);
            if (typeof handler !== 'function') {
                // 实现缺失时保留定义，避免下一次写入把记录洗掉
                this.#tasks.set(def.key, { def, handler: null });
                orphan += 1;
                continue;
            }
            this.#tasks.set(def.key, { def, handler });
        }

        if (orphan) {
            logger.warn(
                `${orphan} 个定时任务在插件入口类上找不到对应方法（已改名或删除），记录已保留；` +
                    '多类插件需要在入口类上包一层转发方法'
            );
        }
        return this;
    }

    /** 暂停：取消全部句柄，任务定义保留 */
    pause() {
        this.#paused = true;
        this.#cancelAll();
        return this;
    }

    /** 恢复：按定义重建句柄，过期的一次性任务丢弃 */
    resume() {
        this.#paused = false;
        const dropped = [];
        for (const key of [...this.#tasks.keys()]) {
            const task = this.#tasks.get(key);
            if (!this.#spawn(key) && task) dropped.push(task.def.label || key);
        }
        if (dropped.length) {
            logger.info(`定时任务已过期，丢弃 ${dropped.length} 个：${dropped.join(', ')}`);
            this.#write();
        }
        return this;
    }

    /** 取消全部任务并清空定义（插件停用时由框架调用） */
    dispose() {
        this.#cancelAll();
        this.#tasks.clear();
        return this;
    }

    /**
     * 按磁盘重建任务表（备份导入后用）
     *
     * 与 `clear()` 的区别：只丢内存句柄与定义，**不删记录文件**——
     * 导入刚写进去的记录要能原样读回来。顺序不能颠倒：先撤句柄
     * （否则旧定时器仍会到点），再清表，最后按磁盘重建。
     *
     * 暂停中只重建定义、不打开暂停状态；实现缺失的记录不计入 `restored`。
     * 注意暂停中不会剔除过期任务，此时 `restored` 是「读回且实现完整」的数量，不等于可触发数。
     * @returns {{ restored: number, dropped: number }} 读回且实现完整的任务数、因过期或表达式失效丢弃的任务数
     */
    reload() {
        const paused = this.#paused;
        this.#cancelAll();
        this.#tasks.clear();
        this.load();
        const before = this.#tasks.size;
        if (!paused) this.resume();
        const restored = [...this.#tasks.values()].filter((task) => task.handler).length;
        return { restored, dropped: before - this.#tasks.size };
    }

    /** 清空全部任务并删除记录文件（整体重置用） */
    clear() {
        this.#cancelAll();
        this.#tasks.clear();
        this.#store.clear();
        return this;
    }

    // ── 内部 ────────────────────────────────────────────────

    /**
     * 登记任务：同一 key 再次登记即更新（先撤旧句柄再建新的）
     * @param {{ kind: string, ms?: number, at?: number, expression?: string }} spec
     * @param {string} key
     * @param {string | Function | TaskOptions | undefined} handler
     * @param {TaskOptions} [options]
     */
    #add(spec, key, handler, options) {
        const name = assertKey(key);
        // 第三参给对象时视为 options，回调用 key 作方法名
        const inline = handler && typeof handler === 'object' && typeof handler !== 'function';
        const opts = (inline ? handler : options) ?? {};
        const ref = inline || handler === undefined ? name : handler;

        const named = typeof ref === 'string';
        if (!named && typeof ref !== 'function') {
            throw new TypeError('定时任务必须传方法名或函数');
        }
        if (!named) {
            logger.warn(`定时任务「${opts.label || name}」传了函数，无法持久化：进程重启后不会恢复`);
        }

        const handlerName = named ? ref : null;
        const def = {
            key: name,
            handler: handlerName,
            label: typeof opts.label === 'string' ? opts.label : '',
            kind: spec.kind,
            ms: spec.ms,
            at: spec.at,
            expression: spec.expression,
            data: opts.data,
            persist: named,
        };

        // 覆盖同名任务：先撤旧句柄，避免两份同时跑
        this.#cancelHandle(name);

        this.#tasks.set(name, { def, handler: named ? this.#lookup(name, handlerName) : ref });
        // 先建句柄再落盘：写文件是同步 IO，排在短延时任务前面会把它拖成「已过期」
        const created = this.#paused || this.#spawn(name);
        if (!created) logger.warn(`定时任务「${def.label || name}」的时刻已过，未创建`);
        if (named) this.#write();

        return { key: name, cancel: () => this.cancel(name) };
    }

    /** 按方法名找实现；找不到时返回 null，定义保留在磁盘（与重启读回一致） */
    #lookup(key, handlerName) {
        const fn = this.#resolve?.(handlerName);
        if (typeof fn === 'function') return fn;
        logger.warn(`定时任务「${key}」在插件入口类上找不到方法 ${handlerName}，该任务将不执行`);
        return null;
    }

    /**
     * 为一个已登记的任务建立句柄
     * @returns {boolean} false 表示无法建立（已过期的时刻，或 cron 表达式已失效），定义已被丢弃
     */
    #spawn(key) {
        const task = this.#tasks.get(key);
        if (!task || this.#handles.has(key)) return true;
        // 实现缺失：定义留在表里（磁盘上也要保留），但不建句柄
        if (!task.handler) return true;

        const { def, handler } = task;
        const handle = createHandle(def, () => this.#fire(key, handler));
        if (!handle) {
            this.#tasks.delete(key);
            return false;
        }
        this.#handles.set(key, handle);
        return true;
    }

    /**
     * 到点执行
     *
     * 闸门关着（停用中）就不碰任务：一次性任务保留在表里，下次启动再判定过期，
     * 不能在这里删掉它。
     */
    #fire(key, handler) {
        if (!this.#shouldRun()) return;
        const task = this.#tasks.get(key);
        if (!task) return;

        // 一次性任务先出表再执行：回调里再 cancel 已无意义，磁盘也不会留过时记录
        if (task.def.kind !== 'interval' && task.def.kind !== 'cron') {
            this.#retire(key);
        }
        this.#run(handler, task.def.label || key, task.def.data);
    }

    /** 一次性任务出表并同步磁盘 */
    #retire(key) {
        this.#handles.delete(key);
        if (!this.#tasks.delete(key)) return;
        this.#write();
    }

    /** 取任务的下次触发时刻（interval 无固定锚点，返回 null） */
    #nextRunOf(key) {
        const task = this.#tasks.get(key);
        if (!task) return null;
        const { def } = task;
        if (def.kind === 'timeout' || def.kind === 'at') return def.at ?? null;
        if (def.kind === 'cron') return this.#handles.get(key)?.next?.() ?? null;
        return null;
    }

    #cancelHandle(key) {
        const handle = this.#handles.get(key);
        if (!handle) return;
        try {
            handle.cancel();
        } catch {
            // 单个取消失败不影响其它
        }
        this.#handles.delete(key);
    }

    #cancelAll() {
        for (const key of [...this.#handles.keys()]) {
            this.#cancelHandle(key);
        }
    }

    /** 落盘：只写可持久化的定义（含实现缺失的记录，避免误删） */
    #write() {
        const tasks = [...this.#tasks.values()].map(({ def }) => def).filter((def) => def.persist);
        this.#store.write(tasks);
    }

    /**
     * 执行回调：同步抛错与 Promise 拒绝都走同一出口
     * @param {Function} handler
     * @param {string} label
     * @param {unknown} data
     */
    #run(handler, label, data) {
        void Promise.resolve()
            .then(() => handler(data))
            .catch((error) => this.#onError?.(error, label));
    }
}

/**
 * @typedef {Object} TaskOptions
 * @property {string} [label] 日志与列表展示用的人类可读名，默认空
 * @property {unknown} [data] 回调入参，随任务落盘，触发时作为第一个参数交给回调
 */
