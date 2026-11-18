/**
 * 定时器（SDK 侧）
 *
 * 在插件自己的线程里创建，回调也在本线程执行。任务定义会落盘，
 * 插件暂停、停用乃至进程重启后都能还原。
 *
 * ```js
 * async onStart() {
 *     this.timers.interval(60_000, 'housekeep', '每分钟清理');
 *     this.timers.cron('0 0 8 * * *', 'morning', '早安播报');
 * }
 * ```
 *
 * `handler` 用**方法名**而非闭包：函数无法序列化，重启后只能靠名字找回实现。
 * 传函数仍然可用，但只活在内存里（暂停可恢复，重启后丢失），并会告警。
 *
 * 回调在本线程同步执行，`this` 由框架绑定到插件实例。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import schedule from 'node-schedule';
import { logger } from '../../src/shared/logger/logger.js';

export class Timers {
    /** @type {Map<string, { def: any, handler: Function }>} */
    #tasks = new Map();
    /** @type {Map<string, { cancel: () => void }>} */
    #handles = new Map();
    /** @type {((error: unknown, label: string) => void) | null} */
    #onError;
    /** @type {() => boolean} */
    #shouldRun;
    /** @type {((name: string) => Function | null) | null} 按方法名找实现 */
    #resolve;
    /** 持久化文件；为空则不落盘 */
    #file;
    /** 暂停中：定义保留、句柄暂停创建 */
    #paused = false;
    /** 匿名任务的序号 */
    #seq = 0;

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
        this.#file = file ?? null;
    }

    /** 活跃任务数（暂停中为 0） */
    get size() {
        return this.#handles.size;
    }

    /** 已登记的任务定义数（含暂停中的） */
    get defined() {
        return this.#tasks.size;
    }

    /**
     * 运行期补齐持久化位置与实现查找（`setup` 阶段调用一次）
     * @param {{ file?: string | null, resolve?: (name: string) => Function | null }} [options]
     */
    configure({ file, resolve } = {}) {
        if (file !== undefined) this.#file = file ?? null;
        if (resolve !== undefined) this.#resolve = resolve ?? null;
        return this;
    }

    /**
     * 固定间隔
     * @param {number} ms
     * @param {string | Function} handler 方法名（可持久化）或函数（仅内存）
     * @param {string} [label] - 日志里的人类可读名；传函数时也用作任务键
     * @returns {{ cancel: () => void }}
     */
    interval(ms, handler, label = '') {
        assertPositive(ms, 'interval');
        return this.#add({ kind: 'interval', ms }, handler, label);
    }

    /**
     * 一次性延时
     *
     * 持久化后若进程重启，按整段重新计时（不补跑已过期的部分）。
     * @param {number} ms
     * @param {string | Function} handler
     * @param {string} [label]
     * @returns {{ cancel: () => void }}
     */
    timeout(ms, handler, label = '') {
        assertPositive(ms, 'timeout');
        return this.#add({ kind: 'timeout', ms }, handler, label);
    }

    /**
     * cron 表达式
     * @param {string} expression - 六段（含秒）或五段表达式
     * @param {string | Function} handler
     * @param {string} [label]
     * @returns {{ cancel: () => void }}
     */
    cron(expression, handler, label = '') {
        if (typeof expression !== 'string' || !expression.trim()) {
            throw new TypeError('cron 表达式必须是非空字符串');
        }
        // 先校验表达式，避免先登记后报错留下脏定义
        assertCron(expression);
        return this.#add({ kind: 'cron', expression }, handler, label);
    }

    // ── 持久化与生命周期 ────────────────────────────────────

    /**
     * 从磁盘读回任务定义
     *
     * 只恢复定义，不建句柄 —— 实现要靠 `resolve` 按名字找，
     * 因此必须在插件 attach 之后调用。
     */
    load() {
        if (!this.#file) return this;
        let list;
        try {
            list = JSON.parse(readFileSync(this.#file, 'utf8'));
        } catch {
            // 文件不存在或内容损坏：从空表开始
            return this;
        }
        if (!Array.isArray(list)) return this;

        for (const def of list) {
            if (!def || typeof def.key !== 'string' || !def.key) continue;
            const handler = this.#resolve?.(def.key);
            if (typeof handler !== 'function') {
                logger.warn(`定时任务「${def.label || def.key}」找不到实现 ${def.key}，已跳过`);
                continue;
            }
            this.#tasks.set(def.key, { def, handler });
        }
        return this;
    }

    /** 暂停：取消全部句柄，任务定义保留（含尚未落盘的内存任务） */
    pause() {
        this.#paused = true;
        this.#cancelAll();
        return this;
    }

    /** 恢复：按定义重建句柄 */
    resume() {
        this.#paused = false;
        this.#rebuild();
        return this;
    }

    /** 取消全部任务并清空定义（插件停用时由框架调用） */
    dispose() {
        this.#cancelAll();
        this.#tasks.clear();
        return this;
    }

    // ── 内部 ────────────────────────────────────────────────

    /**
     * 登记任务
     *
     * 同名任务直接覆盖：插件在 `onStart` 里重新声明即可刷新，
     * 未声明的则从持久化定义还原。
     *
     * @param {{ kind: string, ms?: number, expression?: string }} spec
     * @param {string | Function} handler
     * @param {string} label
     */
    #add(spec, handler, label) {
        const named = typeof handler === 'string';
        if (!named && typeof handler !== 'function') {
            throw new TypeError('定时任务必须传方法名或函数');
        }

        const key = named ? handler : label || `${spec.kind}#${(this.#seq += 1)}`;
        if (!named) {
            logger.warn(`定时任务「${label || key}」传了函数，无法持久化：进程重启后不会恢复`);
        }

        // 覆盖同名任务：先撤旧句柄，避免两份同时跑
        this.#handles.get(key)?.cancel();
        this.#handles.delete(key);

        const def = { ...spec, key, label, persist: named };
        const resolved = named ? this.#lookup(key) : handler;
        this.#tasks.set(key, { def, handler: resolved });

        if (named) this.#write();
        if (!this.#paused) this.#spawn(key);

        return {
            cancel: () => {
                if (!this.#tasks.delete(key)) return;
                this.#handles.get(key)?.cancel();
                this.#handles.delete(key);
                this.#write();
            },
        };
    }

    /** 按方法名找实现；找不到时退化为空操作并告警 */
    #lookup(key) {
        const fn = this.#resolve?.(key);
        if (typeof fn === 'function') return fn;
        logger.warn(`定时任务实现 ${key} 不存在，该任务将不执行`);
        return () => {};
    }

    /** 为一个已登记的任务建立定时器 */
    #spawn(key) {
        const task = this.#tasks.get(key);
        if (!task || this.#handles.has(key)) return;
        this.#handles.set(key, this.#create(task.def, task.handler, key));
    }

    /** @param {any} def @param {Function} handler @param {string} key */
    #create(def, handler, key) {
        const run = () => this.#run(handler, def.label || key);

        switch (def.kind) {
            case 'interval': {
                const timer = setInterval(run, def.ms);
                return { cancel: () => clearInterval(timer) };
            }
            case 'timeout': {
                const timer = setTimeout(() => {
                    // 一次性任务触发后出表，并同步磁盘
                    this.#handles.delete(key);
                    this.#tasks.delete(key);
                    this.#write();
                    run();
                }, def.ms);
                return { cancel: () => clearTimeout(timer) };
            }
            case 'cron': {
                const job = schedule.scheduleJob(def.expression, run);
                return { cancel: () => job?.cancel() };
            }
            default:
                return { cancel: () => {} };
        }
    }

    /** 按定义重建全部句柄（已存在的不重建） */
    #rebuild() {
        for (const key of [...this.#tasks.keys()]) {
            this.#spawn(key);
        }
    }

    #cancelAll() {
        for (const [key, handle] of [...this.#handles]) {
            try {
                handle.cancel();
            } catch {
                // 单个取消失败不影响其它
            }
            this.#handles.delete(key);
        }
    }

    /** 落盘：只写可序列化的定义 */
    #write() {
        if (!this.#file) return;
        const list = [...this.#tasks.values()].map(({ def }) => def).filter((def) => def.persist);
        try {
            mkdirSync(path.dirname(this.#file), { recursive: true });
            writeFileSync(this.#file, `${JSON.stringify(list, null, 4)}\n`);
        } catch (error) {
            logger.warn(`定时任务落盘失败: ${error.message}`);
        }
    }

    /**
     * 执行回调：同步抛错与 Promise 拒绝都走同一出口
     * @param {Function} handler
     * @param {string} label
     */
    #run(handler, label) {
        // 暂停中的插件不触发
        if (!this.#shouldRun()) return;
        void Promise.resolve()
            .then(() => handler())
            .catch((error) => this.#onError?.(error, label));
    }
}

/**
 * 间隔必须是正的有限数
 * @param {unknown} ms
 * @param {string} kind
 */
function assertPositive(ms, kind) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) {
        throw new TypeError(`${kind} 的间隔必须是正的有限数（当前为 ${String(ms)}）`);
    }
}

/** 表达式必须能被 node-schedule 解析，且不是永远过去的时刻 */
function assertCron(expression) {
    let job;
    try {
        job = schedule.scheduleJob(expression, () => {});
    } catch (error) {
        throw new TypeError(`无效的 cron 表达式: ${expression}（${error.message}）`);
    }
    if (!job) throw new TypeError(`无效的 cron 表达式: ${expression}`);
    job.cancel();
}
