/**
 * 单个 JSON 数据文件
 *
 * 每个文件一个用途（账号表、统计、结果……），互不影响：改 `stats` 不会重写
 * `accounts`，人工排查时也能按文件定位。
 *
 * 写入带三条保证：
 *  - 原子落盘：先写 `.tmp` 再 rename，中断不会留下半个 JSON；
 *  - 损坏保护：解析失败时拒绝覆盖，原文件保留供人工排查；
 *  - 快照隔离：`read()` 返回副本，`write()` / `update()` 入内存与磁盘的都另存快照，
 *    调用方拿到返回值后再改它不会让内存与磁盘分叉。
 *
 * 缓存与磁盘用 `mtimeMs` 对齐：文件没被别人改过就用内存值，改过就重读。
 *
 * @module runtime/storage/file
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { logger } from '../../../src/shared/logger/logger.js';
import { assertStorable } from './validate.js';

/**
 * 「磁盘上没有这份数据」的哨兵
 *
 * 不能用 `null` 表示：`null` 是合法的 JSON 值（文件内容就是 `null` 时解析结果也是它），
 * 混用会让「没数据」和「数据是 null」分不开。
 *
 * 写入侧已禁止整份写成 `null`（见 `write()`），所以只在手工改坏文件时才会遇到。
 */
const MISSING = Symbol('missing');

/**
 * 单个 JSON 文件句柄
 *
 * 不直接构造，由 `PluginStorage.file(name)` 创建。
 */
export class StorageFile {
    /** 数据名（相对数据目录，不含 `.json`），由 `PluginStorage.file()` 传入 */
    #rel;
    /** 已解析的内容；`undefined` 表示还没读过，`MISSING` 表示读过但磁盘上没有数据 */
    #cache = undefined;
    #mtimeMs = 0;
    /** 解析失败：拒绝写回，避免把坏文件覆盖成「只剩新写入的内容」 */
    #corrupted = false;
    /** 有未落盘的改动（写盘失败，或文件损坏期间的写入） */
    #dirty = false;

    /**
     * @param {string} file 绝对路径
     * @param {string} rel 相对数据目录的路径（不含 `.json`），用于 `name`
     */
    constructor(file, rel) {
        this.file = file;
        this.#rel = rel;
    }

    /** 相对数据目录的数据名（多级用 `/` 分隔，不含 `.json`） */
    get name() {
        return this.#rel;
    }

    /**
     * 文件是否已存在
     *
     * 只看磁盘。有未落盘的改动（`dirty`）而文件又不存在时，`read()` 仍能拿到内存值，
     * 但这里返回 `false` —— 那个值重启后会丢。
     */
    exists() {
        return existsSync(this.file);
    }

    /** 是否有未成功落盘的改动 */
    get dirty() {
        return this.#dirty;
    }

    /** 磁盘内容是否已损坏（损坏期间只写内存） */
    get corrupted() {
        return this.#corrupted;
    }

    /**
     * 读取整份内容；文件不存在（或内容是 `null`）时返回 `fallback`
     *
     * 返回副本：调用方就地修改不会影响存储。
     * 兜底值不必可 JSON 化（读路径不该因为兜底值里有函数就抛）——
     * 克隆失败时原样返回，此时它是共享的，不要就地改。
     * @template T
     * @param {T} [fallback]
     * @returns {T}
     */
    read(fallback = {}) {
        const data = this.#load();
        // 磁盘/内存里的内容一定来自 JSON，克隆不会失败
        if (data !== MISSING) return structuredClone(data);
        try {
            return structuredClone(fallback);
        } catch {
            return fallback;
        }
    }

    /**
     * 覆盖整份内容
     *
     * 整份写成 `null` / `undefined` 没有意义（等于「没有这份数据」），直接拒绝：
     * 要清空就用 `remove()`，要删键就从对象里删掉该字段。嵌套值为 `null` 不受影响。
     *
     * 返回传入的值本身（调用方接着用它很方便）；存储内部另存一份快照，
     * 所以之后再改这个对象也不会影响已落盘的数据。
     *
     * @param {any} value
     * @returns {any} 写入的值
     */
    write(value) {
        if (value === null) {
            throw new TypeError(`不能把整份数据写成 null（${this.name}）：要清空请用 remove()`);
        }
        assertStorable(value, this.name);
        this.#flush(value);
        return value;
    }

    /**
     * 读改写
     *
     * `updater` 必须是**同步**函数：异步读改写不原子，并发的两次会互相覆盖。
     * 返回 `undefined` 视为删除文件。
     *
     * 返回的是 `updater` 的返回值本身（与 `write()` 一致）；存储内部存的是快照，
     * 拿到后再改它不会影响已落盘的数据。
     *
     * @template T
     * @param {(value: T) => T} updater
     * @param {T} [fallback]
     * @returns {T}
     */
    update(updater, fallback = {}) {
        if (typeof updater !== 'function') throw new TypeError('update 的 updater 必须是函数');

        const next = updater(this.read(fallback));
        if (next && typeof next.then === 'function') {
            throw new TypeError(
                'update 的 updater 必须是同步函数（返回了 Promise）。需要异步计算请先 await 得到值，再调用 write()'
            );
        }
        if (next === undefined) {
            this.remove();
            return next;
        }
        return this.write(next);
    }

    /**
     * 删除文件（不存在时无操作）
     *
     * 删除失败时**恢复缓存**：内存里仍认这份文件，下次 `read()` 拿到的还是旧内容，
     * 与磁盘一致。不能先把缓存清掉再删 —— 那样删除失败就变成「内存说没了、磁盘还有」，
     * 之后的 `update()` 会基于空值覆盖掉旧数据。
     */
    remove() {
        const cache = this.#cache;
        const mtimeMs = this.#mtimeMs;
        const corrupted = this.#corrupted;
        const dirty = this.#dirty;

        this.#cache = undefined;
        this.#mtimeMs = 0;
        this.#corrupted = false;
        this.#dirty = false;
        try {
            rmSync(this.file, { force: true });
        } catch (error) {
            this.#cache = cache;
            this.#mtimeMs = mtimeMs;
            this.#corrupted = corrupted;
            this.#dirty = dirty;
            logger.warn(`删除数据文件失败（${this.file}）: ${error.message}`);
        }
    }

    /**
     * 让下次读取重新解析
     *
     * 会把尚未落盘的改动一起丢掉，先告警，免得调用方以为它们还在。
     */
    invalidate() {
        if (this.#dirty) {
            logger.warn(`丢弃未落盘的改动（${this.file}）：内存里的新值不会写回磁盘`);
        }
        this.#cache = undefined;
        this.#mtimeMs = 0;
        this.#corrupted = false;
        this.#dirty = false;
    }

    /**
     * 读取并缓存
     *
     * 文件不存在、内容为 `null`、读失败、解析失败都返回 `MISSING`（后两种已置 `corrupted`）。
     * 已判定损坏后不再重复读盘，避免每次 `read()` 都刷一遍 error 日志。
     */
    #load() {
        let mtimeMs = 0;
        try {
            mtimeMs = statSync(this.file).mtimeMs;
        } catch {
            mtimeMs = 0;
        }

        // 命中缓存（含「写盘失败」「损坏期间写入」两种只在内存里的新值）：
        // 缓存与磁盘 mtime 一致就说明磁盘没被别人改过，内存值最新。
        if (this.#cache !== undefined && mtimeMs === this.#mtimeMs) return this.#cache;
        // 写盘失败且文件后来被动过（或删掉）：内存才是最新状态，磁盘那份本来就不完整。
        // 损坏态不走这条 —— 那时磁盘上的原文件是人工修复的线索，mtime 一变就该重读。
        if (this.#dirty && !this.#corrupted && this.#cache !== undefined) return this.#cache;
        // 损坏但文件没被改动过：保持只读，不再解析也不再告警
        if (this.#corrupted && mtimeMs === this.#mtimeMs) return MISSING;
        // 文件不存在：没有内存值时只能给兜底值
        if (!mtimeMs) return MISSING;

        let text;
        try {
            text = readFileSync(this.file, 'utf8');
        } catch (error) {
            this.#corrupted = true;
            this.#mtimeMs = mtimeMs;
            logger.warn(`读取数据文件失败（${this.file}）: ${error.message}`);
            return MISSING;
        }
        if (!text.trim()) {
            this.#corrupted = false;
            this.#cache = {};
            this.#mtimeMs = mtimeMs;
            return this.#cache;
        }

        let parsed;
        try {
            parsed = JSON.parse(text);
        } catch (error) {
            // 内容损坏：标记为只读，不拿空值去覆盖 —— 否则原有数据永久丢失
            this.#corrupted = true;
            this.#mtimeMs = mtimeMs;
            logger.error(`数据文件内容损坏，已停止写入以保护原文件（${this.file}）: ${error.message}`);
            return MISSING;
        }
        // 文件内容是 `null`：写入侧已禁止，只可能是手工改的。按「没有数据」处理，
        // 与写入侧的语义一致（null 等于空）。缓存成 MISSING，避免每次 read() 都重解析。
        if (parsed === null) {
            this.#cache = MISSING;
            this.#mtimeMs = mtimeMs;
            return MISSING;
        }
        this.#corrupted = false;
        this.#cache = parsed;
        this.#mtimeMs = mtimeMs;
        return parsed;
    }

    /**
     * 落盘（原子替换）
     *
     * 先做一份快照再进缓存与磁盘：调用方拿到 `write()` 的入参后若就地修改，
     * 不能连带改掉内存副本（否则 `read()` 会返回被外部改过的值）。
     *
     * 失败只记日志：数据仍留在缓存里，下一次写入会带着完整内容重试。
     * @param {any} value
     */
    #flush(value) {
        const snapshot = structuredClone(value);
        this.#cache = snapshot;
        if (this.#corrupted) {
            // 文件可能已被人工修好：重新解析一次再决定。
            // 文件没动过时 `#load()` 会直接命中缓存、保持 `corrupted`；改动过就重读，
            // 解析成功则清掉标记、这次写入正常落盘。
            this.#load();
            if (this.#corrupted) {
                this.#dirty = true;
                this.#mtimeMs = safeMtime(this.file);
                logger.warn(`数据文件已损坏，写入未落盘（${this.file}）：只改内存，原文件保留待人工处理`);
                return;
            }
            this.#cache = snapshot;
        }

        const temp = `${this.file}.tmp`;
        try {
            mkdirSync(path.dirname(this.file), { recursive: true });
            writeFileSync(temp, `${JSON.stringify(snapshot, null, 4)}\n`, 'utf8');
            // 写临时文件再改名：写入过程本身是原子的，不会留下半个 JSON
            renameSync(temp, this.file);
            this.#mtimeMs = safeMtime(this.file);
            this.#dirty = false;
        } catch (error) {
            // 写盘失败：内存保留新值并标脏，下次写入再试。
            // mtime 同步到磁盘当前状态，让下一次 read() 直接命中内存而不是重读旧文件；
            // 磁盘那份之后若又被动过（#load 的 dirty 分支），同样以内存为准。
            this.#dirty = true;
            this.#mtimeMs = safeMtime(this.file);
            logger.warn(`数据文件落盘失败（${this.file}）: ${error.message}`);
            try {
                rmSync(temp, { force: true });
            } catch {
                // 删除临时文件失败无所谓，下次写入会覆盖它
            }
        }
    }
}

/** 取文件 mtime；不存在或读取失败时为 0 */
function safeMtime(file) {
    try {
        return statSync(file).mtimeMs;
    } catch {
        return 0;
    }
}
