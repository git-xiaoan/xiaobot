/**
 * 存储抽象
 *
 * 默认内存实现；所有键都带命名空间前缀，避免插件之间互相覆盖。
 *
 * Storage 是运行时依赖的最小接口。需要持久化时可注入实现，
 * 不应让内核模块直接依赖数据库或 Redis 客户端。
 */
export class Storage {
    /** @type {Map<string, any>} */
    #store;
    #namespace;

    /**
     * @param {Map<string, any>} [store] 共享的底层映射
     * @param {string} [namespace]
     */
    constructor(store = new Map(), namespace = '') {
        this.#store = store;
        this.#namespace = namespace;
    }

    /** 当前命名空间 */
    get namespace() {
        return this.#namespace;
    }

    #key(key) {
        return this.#namespace ? `${this.#namespace}:${key}` : String(key);
    }

    /**
     * 派生一个子命名空间，共享同一份底层数据
     * @param {string} child
     */
    namespaceOf(child) {
        return new Storage(this.#store, this.#key(child));
    }

    /**
     * 读取
     * @param {string} key
     * @param {any} [fallback]
     */
    get(key, fallback = undefined) {
        const full = this.#key(key);
        return this.#store.has(full) ? this.#store.get(full) : fallback;
    }

    /** 写入 */
    set(key, value) {
        this.#store.set(this.#key(key), value);
        return value;
    }

    /** 是否存在 */
    has(key) {
        return this.#store.has(this.#key(key));
    }

    /** 删除 */
    delete(key) {
        return this.#store.delete(this.#key(key));
    }

    /** 当前命名空间下的所有键（不含命名空间前缀） */
    keys() {
        const prefix = this.#namespace ? `${this.#namespace}:` : '';
        const result = [];
        for (const key of this.#store.keys()) {
            if (!prefix) {
                if (!key.includes(':')) result.push(key);
            } else if (key.startsWith(prefix)) {
                result.push(key.slice(prefix.length));
            }
        }
        return result;
    }

    /** 清空当前命名空间 */
    clear() {
        for (const key of this.keys()) {
            this.delete(key);
        }
    }

    /** 读改写 */
    update(key, updater, fallback = undefined) {
        const next = updater(this.get(key, fallback));
        this.set(key, next);
        return next;
    }
}

/**
 * 创建根存储
 * @param {{ namespace?: string }} [options]
 */
export function createStorage(options = {}) {
    return new Storage(new Map(), options.namespace ?? '');
}
