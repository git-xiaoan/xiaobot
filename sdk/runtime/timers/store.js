/**
 * 定时任务的持久化
 *
 * 一个插件一个文件：`data/timers/<插件ID>.json`，形如 `{ tasks: [...], lastRun: { key: 时间戳 } }`。
 * 原子写入（临时文件 + 改名），进程被杀不会留下截断的 JSON。
 *
 * `lastRun` 是运行状态，与插件声明的任务定义分开存：定义由插件写，
 * 触发时间由调度器写，混在一起会让定义变得不可预测。
 *
 * 只负责读写，不参与调度：`read()` 返回原始记录数组，怎么还原由上层决定。
 *
 * @module runtime/timers/store
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { logger } from '../../../src/shared/logger/logger.js';

export class TimerStore {
    /** @type {string | null} 为空则不落盘 */
    #file;

    /** @param {string | null} [file] */
    constructor(file = null) {
        this.#file = file ?? null;
    }

    /** 更换落盘位置（`setup` 阶段调用一次） */
    configure(file) {
        this.#file = file ?? null;
        return this;
    }

    /**
     * 读回任务记录
     *
     * 文件不存在或内容损坏都返回空数组：坏一次不该让插件起不来。
     * @returns {any[]}
     */
    read() {
        return this.#readFile().tasks;
    }

    /**
     * 读回「上次触发时间」表
     *
     * 键是任务 key，值是时间戳（毫秒）。旧文件没有这个字段时返回空对象。
     * @returns {Record<string, number>}
     */
    readLastRun() {
        return this.#readFile().lastRun;
    }

    /**
     * 解析记录文件（任务与 lastRun 共用一次读盘）
     * @returns {{ tasks: any[], lastRun: Record<string, number> }}
     */
    #readFile() {
        const empty = { tasks: [], lastRun: {} };
        if (!this.#file) return empty;
        let data;
        try {
            data = JSON.parse(readFileSync(this.#file, 'utf8'));
        } catch {
            return empty;
        }
        const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
        /** @type {Record<string, number>} */
        const lastRun = {};
        if (data?.lastRun && typeof data.lastRun === 'object' && !Array.isArray(data.lastRun)) {
            for (const [key, value] of Object.entries(data.lastRun)) {
                if (typeof value === 'number' && Number.isFinite(value)) lastRun[key] = value;
            }
        }
        return { tasks, lastRun };
    }

    /**
     * 写入任务记录
     *
     * 落盘失败只记日志：任务在内存里照常生效，不该因为磁盘问题打断调度。
     * @param {any[]} tasks 只传需要持久化的定义
     * @param {Record<string, number>} [lastRun] 上次触发时间表，不传则保留磁盘上的
     */
    write(tasks, lastRun) {
        if (!this.#file) return;
        try {
            const payload = { tasks, lastRun: lastRun ?? this.readLastRun() };
            writeAtomic(this.#file, `${JSON.stringify(payload, null, 4)}\n`);
        } catch (error) {
            logger.warn(`定时任务落盘失败: ${error.message}`);
        }
    }

    /** 删除记录文件（整体重置用）；未配置落盘位置时为空操作 */
    clear() {
        if (!this.#file) return;
        try {
            rmSync(this.#file, { force: true });
        } catch (error) {
            logger.warn(`删除定时任务记录失败: ${error.message}`);
        }
    }
}

/** 原子写入：先写临时文件再改名，避免进程被杀导致记录被截断 */
function writeAtomic(file, text) {
    const tmp = `${file}.tmp`;
    mkdirSync(path.dirname(file), { recursive: true });
    try {
        writeFileSync(tmp, text, 'utf8');
        renameSync(tmp, file);
    } catch {
        // 改名失败（如文件被占用）时退化为直接写入
        writeFileSync(file, text, 'utf8');
        rmSync(tmp, { force: true });
    }
}
