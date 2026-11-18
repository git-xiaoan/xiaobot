/**
 * Worker 侧存储
 *
 * SDK 附加模块，框架侧不参与：自己读写 `data/storage/<pluginId>.json`。
 * worker 线程有独立的 fs 访问权，不需要绕宿主。
 *
 * 写入立即更新内存并同步落盘 —— 插件存储量小，换来的是崩溃不丢数据。
 * 派生命名空间共享同一份缓存与文件，键加前缀区分。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { logger } from '../../src/shared/logger/logger.js';

export class WorkerStorage {
    #prefix;
    #cache;
    /** 持久化文件；为空则不落盘（纯内存） */
    #file = null;

    /**
     * @param {string} [prefix] 命名空间前缀
     * @param {Map<string, any>} [cache] 共享的本地缓存
     * @param {string | null} [file] 持久化文件
     */
    constructor(prefix = '', cache = new Map(), file = null) {
        this.#prefix = prefix;
        this.#cache = cache;
        this.#file = file ?? null;
    }

    /** 改持久化位置并读回已有数据（`setup` 阶段调用一次） */
    configure({ file } = {}) {
        if (file === undefined) return this;
        this.#file = file ?? null;
        this.#load();
        return this;
    }

    #key(key) {
        return this.#prefix ? `${this.#prefix}:${key}` : String(key);
    }

    /** 派生命名空间，共享同一份缓存与文件 */
    namespaceOf(child) {
        return new WorkerStorage(this.#key(child), this.#cache, this.#file);
    }

    get(key, fallback = undefined) {
        const full = this.#key(key);
        return this.#cache.has(full) ? this.#cache.get(full) : fallback;
    }

    set(key, value) {
        const full = this.#key(key);
        this.#cache.set(full, value);
        this.#flush();
        return value;
    }

    has(key) {
        return this.#cache.has(this.#key(key));
    }

    /** 读改写 */
    update(key, updater, fallback = undefined) {
        const next = updater(this.get(key, fallback));
        this.set(key, next);
        return next;
    }

    delete(key) {
        const full = this.#key(key);
        const existed = this.#cache.delete(full);
        if (existed) this.#flush();
        return existed;
    }

    keys() {
        const prefix = this.#prefix ? `${this.#prefix}:` : '';
        const result = [];
        for (const key of this.#cache.keys()) {
            if (!prefix) {
                if (!key.includes(':')) result.push(key);
            } else if (key.startsWith(prefix)) {
                result.push(key.slice(prefix.length));
            }
        }
        return result;
    }

    clear() {
        for (const key of this.keys()) {
            this.delete(key);
        }
    }

    #load() {
        if (!this.#file) return;
        let data;
        try {
            data = JSON.parse(readFileSync(this.#file, 'utf8'));
        } catch {
            // 文件不存在或内容损坏：从空表开始
            return;
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) return;
        for (const [key, value] of Object.entries(data)) {
            this.#cache.set(key, value);
        }
    }

    #flush() {
        if (!this.#file) return;
        try {
            mkdirSync(path.dirname(this.#file), { recursive: true });
            writeFileSync(this.#file, `${JSON.stringify(Object.fromEntries(this.#cache), null, 4)}\n`);
        } catch (error) {
            logger.warn(`插件存储落盘失败: ${error.message}`);
        }
    }
}
