import fs from 'node:fs';
import { messageOf } from '../../shared/util.js';
import { logger } from '../../shared/logger/logger.js';

/** 目录变动触发的重新扫描最小间隔（毫秒） */
const WATCH_SCAN_INTERVAL_MS = 30_000;

/** 变动事件合并窗口（毫秒）：一次保存或删除的连续回调只扫一次 */
const WATCH_DEBOUNCE_MS = 1_000;

/**
 * 变动路径是否影响插件集合
 *
 * 只认两类：顶层插件目录本身的新增/删除，以及插件目录下 package.json 的变动。
 * 插件内部文件（src/、node_modules/、temp/ 等）的写入一律忽略，不触发重扫。
 *
 * @param {string} eventType `fs.watch` 给出的事件类型
 * @param {string | null | undefined} filename `fs.watch` 给出的相对路径
 */
export function isPluginLayoutChange(eventType, filename) {
    // 拿不到文件名时宁可扫一次，避免漏掉变化
    if (!filename) return true;
    const parts = String(filename).split(/[\\/]/);
    if (parts[0].startsWith('.') || parts[0] === 'node_modules') return false;
    // 顶层条目：目录增删报 rename；Windows 上内部写入也会让插件目录自己报 change，那就不是集合变化
    if (parts.length === 1) return eventType === 'rename';
    return parts.length === 2 && parts[1] === 'package.json';
}

/**
 * 插件目录监听
 *
 * 监听各插件根目录，把「插件目录增删」与「package.json 变动」合并成一次重扫。
 * 首次变化 1 秒后扫，之后至少间隔 30 秒才扫下一次；扫描在途时的变化会在本轮
 * 结束后按间隔再排一次。
 */
export class PluginWatcher {
    /** @type {Array<import('node:fs').FSWatcher>} */
    #watchers = [];
    /** 待执行的重新扫描定时器 */
    #timer = null;
    /** 上一次重新扫描的时间戳（毫秒） */
    #lastScanAt = 0;
    /** 重新扫描是否在途 */
    #running = false;
    /** 扫描在途期间收到过变动：结束后再排一次 */
    #pending = false;
    #stopped = false;
    /** @type {number} */
    #intervalMs = WATCH_SCAN_INTERVAL_MS;
    /** @type {number} */
    #debounceMs = WATCH_DEBOUNCE_MS;

    /**
     * @param {{ dirs: string[], onRescan: () => void | Promise<void>, intervalMs?: number, debounceMs?: number }} options
     */
    constructor({ dirs, onRescan, intervalMs, debounceMs }) {
        this.dirs = dirs ?? [];
        this.onRescan = onRescan;
        if (intervalMs !== undefined) this.#intervalMs = intervalMs;
        if (debounceMs !== undefined) this.#debounceMs = debounceMs;
    }

    /** 开始监听；重复调用无效果 */
    start() {
        if (this.#stopped || this.#watchers.length) return this;
        for (const dir of this.dirs) {
            try {
                const watcher = fs.watch(dir, { recursive: true, persistent: false }, (eventType, filename) => {
                    if (!isPluginLayoutChange(eventType, filename)) return;
                    this.#schedule();
                });
                watcher.on('error', (error) => {
                    logger.warn(`插件目录监听出错 ${dir}: ${messageOf(error)}`);
                });
                this.#watchers.push(watcher);
            } catch (error) {
                logger.warn(`无法监听插件目录 ${dir}: ${messageOf(error)}`);
            }
        }
        return this;
    }

    /** 关闭监听并清除待执行的扫描 */
    stop() {
        this.#stopped = true;
        this.#pending = false;
        if (this.#timer) {
            clearTimeout(this.#timer);
            this.#timer = null;
        }
        for (const watcher of this.#watchers) {
            try {
                watcher.close();
            } catch {
                // 已关闭
            }
        }
        this.#watchers = [];
    }

    /** 安排一次重新扫描：合并连续变动，且 30 秒内最多扫一次 */
    #schedule() {
        if (this.#stopped || this.#timer) return;
        if (this.#running) {
            this.#pending = true;
            return;
        }
        const elapsed = Date.now() - this.#lastScanAt;
        const delay = elapsed >= this.#intervalMs ? this.#debounceMs : this.#intervalMs - elapsed;
        this.#timer = setTimeout(() => void this.#rescan(), delay);
        this.#timer.unref?.();
    }

    async #rescan() {
        this.#timer = null;
        if (this.#stopped) return;
        this.#running = true;
        try {
            await this.onRescan();
        } finally {
            this.#running = false;
            this.#lastScanAt = Date.now();
            if (this.#pending) {
                this.#pending = false;
                this.#schedule();
            }
        }
    }
}
