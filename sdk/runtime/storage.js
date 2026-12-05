/**
 * Worker 侧存储
 *
 * SDK 附加模块，框架侧不参与：自己读写 `data/storage/<pluginId>.json`。
 * worker 线程有独立的 fs 访问权，不需要绕宿主。
 *
 * 写入立即更新内存并**原子落盘**（先写 `.tmp` 再 rename）：写入过程本身不会留下
 * 半个文件。读取时仍可能遇到坏文件（旧版本遗留、外部工具改写、磁盘/文件系统故障），
 * 所以另外做了损坏保护 —— 解析失败时不拿空表覆盖原文件。
 * 派生命名空间共享同一份缓存与文件，键加前缀区分。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { logger } from '../../src/shared/logger/logger.js';

/**
 * 校验值能被 JSON 原样存回
 *
 * JSON 的规则与插件预期经常对不上：`undefined` 被丢掉、`NaN` / `Infinity` 变 `null`、
 * 函数与 `Symbol` 直接消失、循环引用直接抛错。这些都会让写入失败或数据莫名不见，
 * 排查成本极高。所以写入时直接拒绝，并把出错路径写进消息里。
 *
 * @param {any} value
 * @param {string} key 出错信息里展示的完整键名
 * @param {string} [path] 出错字段路径（递归时层层拼接）
 * @param {Set<any>} [seen] 递归路径上的对象，用于检测循环引用
 */
function assertStorable(value, key, path = '', seen = new Set()) {
    const at = path ? `${key} → ${path}` : key;

    if (value === undefined) {
        throw new TypeError(`存储值不能是 undefined（键 ${at}）；要删除请用 delete()`);
    }
    if (typeof value === 'function' || typeof value === 'symbol') {
        throw new TypeError(`存储值不能是 ${typeof value}（键 ${at}）`);
    }
    if (typeof value === 'bigint') {
        // BigInt 会让 JSON.stringify 直接抛错，且位于深层时错误信息看不出是哪个键
        throw new TypeError(`存储值不能是 bigint（键 ${at}）：JSON.stringify 无法处理，请先转成字符串或数字`);
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
        throw new TypeError(`存储值不能是 ${String(value)}（键 ${at}）：JSON 会把它变成 null`);
    }
    if (value === null || typeof value !== 'object') return;

    // 这些对象 JSON 表达不了，直接序列化会变成 {} 或字符串，存进去等于丢数据
    if (value instanceof Map || value instanceof Set) {
        throw new TypeError(`存储值不能是 ${value.constructor.name}（键 ${at}）：JSON 会把它变成空对象`);
    }
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
        throw new TypeError(`存储值不能是二进制数据（键 ${at}）：请转成 base64 字符串再存`);
    }
    if (value instanceof Date) {
        // Date 会被 JSON 转成 ISO 字符串，读回来就不是 Date 了，容错成本高，直接拒绝
        throw new TypeError(`存储值不能是 Date（键 ${at}）：请先 toISOString() 存字符串`);
    }

    if (seen.has(value)) {
        throw new TypeError(`存储值存在循环引用（键 ${at}）`);
    }
    seen.add(value);
    try {
        if (Array.isArray(value)) {
            value.forEach((item, index) => assertStorable(item, key, `${path}[${index}]`, seen));
            return;
        }
        for (const [name, item] of Object.entries(value)) {
            assertStorable(item, key, path ? `${path}.${name}` : name, seen);
        }
    } finally {
        // 同一对象在兄弟位置重复出现是合法的（不是环），所以离开时移除
        seen.delete(value);
    }
}

export class WorkerStorage {
    #prefix;
    #cache;
    /** 持久化文件；为空则不落盘（纯内存） */
    #file = null;
    /**
     * 共享的损坏状态：为 true 时拒绝写回，避免把坏文件覆盖成「只剩新写入的键」
     *
     * 必须与 `#cache` 一样共享：命名空间拿到的是同一个磁盘文件，
     * 若各自持一份标记，`namespaceOf()` 就能绕过保护直接覆掉原文件。
     * @type {{ corrupted: boolean, batchDepth: number, dirty: boolean }}
     */
    #state;

    /**
     * @param {string} [prefix] 命名空间前缀
     * @param {Map<string, any>} [cache] 共享的本地缓存
     * @param {string | null} [file] 持久化文件
     * @param {{ corrupted: boolean, batchDepth: number, dirty: boolean }} [state] 共享的损坏与批量状态
     */
    constructor(prefix = '', cache = new Map(), file = null, state = { corrupted: false, batchDepth: 0, dirty: false }) {
        this.#prefix = prefix;
        this.#cache = cache;
        this.#file = file ?? null;
        this.#state = state;
    }

    /**
     * 重新从磁盘加载，丢弃内存缓存
     *
     * 存储只在启动时读一次，之后一直用内存缓存（写入即时落盘）。
     * 因此运行期人工修改/删除存储文件不会生效，下一次写入还会把旧缓存覆盖回去。
     * 需要在运行期接受外部改动时（管理后台重置数据、手工修复），插件主动调用它。
     *
     * 不能在 `batch()` 区间内调用：那会连同批内尚未落盘的写入一起丢掉。
     *
     * 返回 `true` 表示加载成功，`false` 表示磁盘内容有问题（文件已进入保护状态）。
     */
    reload() {
        if (this.#state.batchDepth > 0) {
            throw new Error('不能在 batch() 区间内调用 reload()：批内写入会被静默丢弃');
        }
        this.#cache.clear();
        this.#state.corrupted = false;
        this.#state.dirty = false;
        this.#load();
        return !this.#state.corrupted;
    }

    /**
     * 改持久化位置并读回已有数据（`setup` 阶段调用一次）
     *
     * 换文件时清空缓存并重置损坏标记：旧文件的数据不该带进新文件，
     * 否则下一次写入会把两个文件的内容混在一起。
     */
    configure({ file } = {}) {
        if (file === undefined) return this;
        this.#file = file ?? null;
        this.reload();
        return this;
    }

    /**
     * 拼出完整键名
     *
     * 只接受字符串与非空数字：其它类型会被 `String()` 压成同一个值
     * （`{}` 与 `[object Object]`、`Symbol()` 与 `Symbol()`），
     * 不同的 key 会静默互相覆盖，所以直接拒绝。
     */
    #key(key) {
        const plain =
            typeof key === 'string' ? key : typeof key === 'number' && Number.isFinite(key) ? String(key) : null;
        if (plain === null) {
            throw new TypeError(`存储 key 必须是非空字符串或数字（当前为 ${typeof key}）`);
        }
        if (!plain) throw new TypeError('存储 key 不能为空字符串');
        return this.#prefix ? `${this.#prefix}:${plain}` : plain;
    }

    /** 派生命名空间，共享同一份缓存、文件与损坏状态 */
    namespaceOf(child) {
        return new WorkerStorage(this.#key(child), this.#cache, this.#file, this.#state);
    }

    /**
     * 是否有尚未成功落盘的改动
     *
     * 写盘失败（磁盘满、文件被占用）时数据只留在内存，进程崩溃即丢失。
     * 插件在关键节点可以检查它，决定是否重试或提示。
     * 损坏保护生效时磁盘内容本就不该被覆盖，此时恒为 `false`。
     */
    get dirty() {
        return this.#state.dirty;
    }

    /** 磁盘内容是否已损坏（损坏期间写入只进内存、不落盘） */
    get corrupted() {
        return this.#state.corrupted;
    }

    get(key, fallback = undefined) {
        const full = this.#key(key);
        // 命中：返回副本，避免调用方就地改掉存储里的值（否则内存与磁盘会悄悄分叉）
        if (this.#cache.has(full)) return structuredClone(this.#cache.get(full));

        // 未命中：兜底值要也拷贝一份，否则同一个 fallback 对象会在多次调用间互相污染
        // （常见写法是拿到后直接 push）。但它不必满足「可 JSON 化」——`get` 是读取路径，
        // 不该因为兜底值里有函数就抛 DataCloneError，所以克隆失败时退回原值。
        try {
            return structuredClone(fallback);
        } catch {
            return fallback;
        }
    }

    set(key, value) {
        const full = this.#key(key);
        // JSON 里存不进去的值会在落盘时被静默丢弃（undefined 直接消失、NaN 变 null），
        // 内存与磁盘就此不一致。这里直接拒绝，让问题在使用处暴露。
        assertStorable(value, full);
        // 存副本：调用方 set 之后再改原对象，不应影响已落盘的值（否则重启就回滚）
        this.#cache.set(full, structuredClone(value));
        this.#flush();
        return value;
    }

    has(key) {
        return this.#cache.has(this.#key(key));
    }

    /**
     * 读改写
     *
     * `updater` 必须是**同步**函数：存储本身是同步 API，异步读改写不原子，
     * 并发的两次 `update` 会互相覆盖（后者读到的是前者的旧值）。
     * `updater` 返回 `undefined` 视为删除该键，避免落盘时被 JSON 丢掉
     * 造成「内存有、磁盘没有」。
     */
    update(key, updater, fallback = undefined) {
        if (typeof updater !== 'function') throw new TypeError('update 的 updater 必须是函数');

        const next = updater(this.get(key, fallback));
        if (next && typeof next.then === 'function') {
            throw new TypeError(
                'update 的 updater 必须是同步函数（返回了 Promise）。' +
                    '需要异步计算请先 await 得到值，再调用 set()'
            );
        }
        if (next === undefined) {
            this.delete(key);
            return next;
        }
        this.set(key, next);
        return next;
    }

    delete(key) {
        const full = this.#key(key);
        const existed = this.#cache.delete(full);
        if (existed) this.#flush();
        return existed;
    }

    /**
     * 批量写入：区间内只落盘一次
     *
     * 每次 `set` 都会把整份配置序列化并写盘，逐条写入几百个键时开销叠加明显
     * （实测 200 次约 150ms）。批量接口把写盘推迟到区间结束。
     *
     * 区间内仍是**立即对读可见**的：`get` / `keys` 拿到的都是最新值。
     * `fn` 抛错时已写入的键依然保留（与逐条 `set` 一致），错误原样抛出。
     *
     * ```js
     * storage.batch(() => {
     *     for (const user of users) storage.set(user.id, user);
     * });
     * ```
     *
     * @template T
     * @param {() => T} fn
     * @returns {T} `fn` 的返回值
     */
    batch(fn) {
        if (typeof fn !== 'function') throw new TypeError('batch 需要传入函数');
        this.#state.batchDepth += 1;
        try {
            return fn();
        } finally {
            this.#state.batchDepth -= 1;
            // 只在最外层结束、且批内确有改动时落盘：空 batch 不该凭空建出文件
            if (this.#state.batchDepth === 0 && this.#state.dirty) {
                this.#state.dirty = false;
                this.#writeNow();
            }
        }
    }

    keys() {
        const prefix = this.#prefix ? `${this.#prefix}:` : '';
        if (!prefix) {
            // 根命名空间：只看「不含冒号」的键 —— 含冒号的属于某个子命名空间
            const result = [];
            for (const key of this.#cache.keys()) {
                if (!key.includes(':')) result.push(key);
            }
            return result;
        }

        // 子命名空间：只认本层，`x` 不该看到 `x:y:z` 这种更深一层的键
        const result = [];
        for (const key of this.#cache.keys()) {
            if (!key.startsWith(prefix)) continue;
            const rest = key.slice(prefix.length);
            if (rest.includes(':')) continue;
            result.push(rest);
        }
        return result;
    }

    /** 清空当前命名空间（一次性落盘，不是逐个 delete） */
    clear() {
        let changed = false;
        for (const key of this.#rawKeys()) {
            changed = this.#cache.delete(key) || changed;
        }
        if (changed) this.#flush();
    }

    /** 当前命名空间在缓存里的完整键名（含前缀），不做层级判断 */
    #rawKeys() {
        const prefix = this.#prefix ? `${this.#prefix}:` : '';
        const result = [];
        for (const key of this.#cache.keys()) {
            if (!prefix) {
                if (!key.includes(':')) result.push(key);
            } else if (key.startsWith(prefix)) {
                result.push(key);
            }
        }
        return result;
    }

    #load() {
        if (!this.#file) return;
        // 文件不存在是正常情况（首次启动）
        if (!existsSync(this.#file)) return;

        let text;
        try {
            text = readFileSync(this.#file, 'utf8');
        } catch (error) {
            this.#state.corrupted = true;
            logger.warn(`插件存储读取失败（${this.#file}）: ${error.message}`);
            return;
        }
        if (!text.trim()) return;

        let data;
        try {
            data = JSON.parse(text);
        } catch (error) {
            // 内容损坏：标记为只读，不拿空表去覆盖 —— 否则原有数据永久丢失
            this.#state.corrupted = true;
            logger.error(`插件存储内容损坏，已停止写入以保护原文件（${this.#file}）: ${error.message}`);
            return;
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            this.#state.corrupted = true;
            logger.error(`插件存储根节点不是对象，已停止写入以保护原文件（${this.#file}）`);
            return;
        }
        // 先整份校验再入缓存：中途失败时不能留下「一半键在内存」的残缺状态，
        // 那会让插件读到部分数据，又因为损坏保护而永远写不回去。
        const entries = Object.entries(data);
        for (const [key, value] of entries) {
            try {
                assertStorable(value, key);
            } catch (error) {
                this.#state.corrupted = true;
                logger.error(`插件存储包含无法存储的值，已停止写入以保护原文件（${this.#file}）: ${error.message}`);
                return;
            }
        }
        for (const [key, value] of entries) {
            this.#cache.set(key, value);
        }
    }

    /**
     * 标脏并按需落盘
     *
     * 处于 `batch()` 区间内时只标脏：区间结束时由 `batch` 统一写一次。
     */
    #flush() {
        this.#state.dirty = true;
        // 批处理中：推迟到 batch 结束
        if (this.#state.batchDepth > 0) return;
        this.#state.dirty = false;
        this.#writeNow();
    }

    /**
     * 立即把缓存写到磁盘（原子替换）
     *
     * 失败只记日志：任务在内存里照常生效，不该因为磁盘问题打断业务。
     * 写失败时数据仍留在缓存里，下一次写入会带着完整内容重试。
     */
    #writeNow() {
        if (!this.#file) return;
        // 磁盘内容已损坏：保留原文件供人工排查，不覆盖
        if (this.#state.corrupted) return;

        const temp = `${this.#file}.tmp`;
        try {
            mkdirSync(path.dirname(this.#file), { recursive: true });
            writeFileSync(temp, `${JSON.stringify(Object.fromEntries(this.#cache), null, 4)}\n`, 'utf8');
            // 写临时文件再改名：写入过程本身是原子的，不会留下半个 JSON
            renameSync(temp, this.#file);
        } catch (error) {
            // 标记仍未落盘：调用方可经 `storage.dirty` 感知，下次写入会带着完整缓存重试
            this.#state.dirty = true;
            logger.warn(`插件存储落盘失败: ${error.message}`);
            try {
                rmSync(temp, { force: true });
            } catch {
                // 删除临时文件失败无所谓，下次写入会覆盖它
            }
        }
    }
}
