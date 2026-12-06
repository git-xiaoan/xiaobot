/**
 * 插件数据目录与 JSON 文件
 *
 * 插件的全部数据都在 `data/<插件ID>/` 下，由框架在 `setup` 阶段建好。
 *
 * 早期版本把插件状态塞进 `data/storage/<插件ID>.json` 这一份键值文件里，
 * 带来了三个问题：整份文件全量重写、无法分类归档、人工排查时所有数据混在一起。
 * 现在改为**目录 + 各自独立的 JSON 文件**：
 *
 * ```
 * data/<插件ID>/
 *   ├── accounts.json      （插件自己命名，互不影响）
 *   ├── stats.json
 *   ├── timers.json        （框架 SDK 的定时任务定义）
 *   ├── logs/              （子目录）
 *   └── engine/            （子目录）
 * ```
 *
 * 每个文件句柄都带完整的写入安全特性：
 *  - 原子落盘：先写 `.tmp` 再 rename，中断不会留下半个 JSON；
 *  - 损坏保护：解析失败时拒绝覆盖，原文件保留供人工排查；
 *  - 快照隔离：读写都走副本，避免内存与磁盘分叉。
 *
 * @module runtime/storage
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { logger } from '../../src/shared/logger/logger.js';
import { PluginError } from '../../src/shared/errors.js';

/**
 * 校验值能被 JSON 原样存回
 *
 * JSON 的规则与插件预期经常对不上：`undefined` 被丢掉、`NaN` / `Infinity` 变 `null`、
 * 函数与 `Symbol` 直接消失、循环引用直接抛错。这些都会让写入失败或数据莫名不见，
 * 排查成本极高。所以写入时直接拒绝，并把出错路径写进消息里。
 *
 * @param {any} value
 * @param {string} key 出错信息里展示的文件名
 * @param {string} [path] 出错字段路径（递归时层层拼接）
 * @param {Set<any>} [seen] 递归路径上的对象，用于检测循环引用
 */
function assertStorable(value, key, path = '', seen = new Set()) {
    const at = path ? `${key} → ${path}` : key;

    if (value === undefined) {
        throw new TypeError(`不能存储 undefined（${at}）：JSON 会丢掉它`);
    }
    if (typeof value === 'function' || typeof value === 'symbol') {
        throw new TypeError(`不能存储 ${typeof value}（${at}）`);
    }
    if (typeof value === 'bigint') {
        throw new TypeError(`不能存储 bigint（${at}）：JSON.stringify 无法处理，请先转成字符串或数字`);
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
        throw new TypeError(`不能存储 ${String(value)}（${at}）：JSON 会把它变成 null`);
    }
    if (value === null || typeof value !== 'object') return;

    if (value instanceof Map || value instanceof Set) {
        throw new TypeError(`不能存储 ${value.constructor.name}（${at}）：JSON 会把它变成空对象`);
    }
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
        throw new TypeError(`不能存储二进制数据（${at}）：请转成 base64 字符串再存`);
    }
    if (value instanceof Date) {
        throw new TypeError(`不能存储 Date（${at}）：请先 toISOString() 存字符串`);
    }

    if (seen.has(value)) {
        throw new TypeError(`存在循环引用（${at}）`);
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

/** Windows 保留设备名：带任意扩展名仍被当成设备，写入不会报错也不会落盘 */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * 名字归一与校验
 *
 * 文件与目录共用一套规则，保证 `file('accounts.json')` 与 `dirOf('accounts.json')`
 * 指的是同一个名字：`.json` 后缀剥掉，首尾空白与尾随的点剪掉（Windows 会丢弃尾随
 * 的点，不剪就会出现「写了 `abc.` 却读到 `abc`」）。
 *
 * 剪完之后为空、或含路径分隔符，一律报错。**不做静默修正**：把 `a/b` 改写成
 * `a-b` 会和真正的 `a-b` 挤到同一个文件里，这种无声合并比直接报错难查得多。
 *
 * Windows 上额外拦两种会**静默丢数据**的名字（fs 不报错）：
 *  - 含 `:` 的名字（`a:b.json` 是 NTFS 备用数据流，写进了 `a` 的隐藏流里）；
 *  - `CON` / `NUL` / `COM1` 等保留设备名（带扩展名也仍是设备，写入直接被吞）。
 *
 * 其余非法字符（`?` `*` `<` `>` `|` `"`、过长）不预检 —— 交给 fs 抛 `EINVAL` /
 * `ENAMETOOLONG`，那条路径的错误信息更准确，也省得这里抄一遍各平台的规则。
 *
 * @param {unknown} name
 * @param {string} label 错误信息里的称呼（`文件` / `目录`）
 * @returns {string} 归一后的名字
 */
function normalizeName(name, label) {
    const raw = String(name ?? '')
        .trim()
        .replace(/\.json$/i, '')
        .replace(/[.\s]+$/, '')
        .trim();

    if (!raw) throw new PluginError(`非法的${label}名: ${String(name)}（不能为空）`);
    if (/[\\/]/.test(raw)) {
        throw new PluginError(`非法的${label}名: ${raw}（不能含路径分隔符，数据目录下只有一层）`);
    }
    if (process.platform === 'win32') {
        if (raw.includes(':')) {
            throw new PluginError(`非法的${label}名: ${raw}（不能含冒号：会被当成 NTFS 数据流）`);
        }
        if (WINDOWS_RESERVED.test(raw.split('.')[0])) {
            throw new PluginError(`非法的${label}名: ${raw}（Windows 保留设备名，写入会被丢弃）`);
        }
    }
    return raw;
}

/**
 * 把名字解析成插件目录内的绝对路径（文件）
 *
 * 除归一之外只做一件事：**确保结果不会跑出插件数据目录**。
 *
 * 为什么这一条必须自己校验：`path.join(dir, '../x')` 会被归一化成插件目录**之外**的
 * 路径，`fs` 完全不会报错，数据就写到别的插件或配置目录里去了。这是安全边界。
 *
 * @param {string} dir 插件数据目录
 * @param {string} name 文件名，可省略 `.json`
 * @returns {string} 绝对路径
 */
function resolveInside(dir, name) {
    const raw = normalizeName(name, '文件');
    const target = path.resolve(dir, `${raw}.json`);

    const rel = path.relative(dir, target);
    // 空串（名字是 `.`）、以 `..` 开头（跳到上层）、绝对路径（盘符不同）都算越界
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new PluginError(`非法的数据文件名: ${name}（不能指向插件数据目录之外）`);
    }
    return target;
}

/**
 * 单个 JSON 文件句柄
 *
 * 不直接构造，由 `PluginStorage.file(name)` 创建。
 */
export class StorageFile {
    /** 文件内容（原始） */
    #cache = null;
    #mtimeMs = 0;
    /** 解析失败：拒绝写回，避免把坏文件覆盖成「只剩新写入的内容」 */
    #corrupted = false;
    /** 写盘失败：数据只在内存，可经 `dirty` 感知 */
    #dirty = false;

    /**
     * @param {string} file 绝对路径
     */
    constructor(file) {
        this.file = file;
    }

    /** 文件名（不含目录与扩展名） */
    get name() {
        return path.basename(this.file, path.extname(this.file));
    }

    /** 文件是否已存在 */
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
     * 读取整份内容；文件不存在时返回 `fallback`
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
        if (data !== null) return structuredClone(data);
        try {
            return structuredClone(fallback);
        } catch {
            return fallback;
        }
    }

    /**
     * 覆盖整份内容
     *
     * 存一份副本，并**返回那份副本**：调用方拿到后再改，不会影响已落盘的值。
     *
     * @param {any} value
     * @returns {any} 写入的副本
     */
    write(value) {
        assertStorable(value, this.name);
        const copy = structuredClone(value);
        this.#flush(copy);
        return copy;
    }

    /**
     * 读改写
     *
     * `updater` 必须是**同步**函数：异步读改写不原子，并发的两次会互相覆盖。
     * 返回 `undefined` 视为删除文件。
     *
     * 与 `read()` 一样，返回的是写入值的副本：调用方改它不会影响存储。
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

        this.#cache = null;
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
        this.#cache = null;
        this.#mtimeMs = 0;
        this.#corrupted = false;
        this.#dirty = false;
    }

    /**
     * 读取并缓存
     *
     * 文件不存在、读取失败、解析失败都返回 `null`（失败时已置 `corrupted`）。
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
        if (this.#cache !== null && mtimeMs === this.#mtimeMs) return this.#cache;
        // 损坏但文件没被改动过：保持只读，不再解析也不再告警
        if (this.#corrupted && mtimeMs === this.#mtimeMs) return null;
        // 文件不存在：没有缓存时只能给兜底值
        if (!mtimeMs) return null;

        let text;
        try {
            text = readFileSync(this.file, 'utf8');
        } catch (error) {
            this.#corrupted = true;
            this.#mtimeMs = mtimeMs;
            logger.warn(`读取数据文件失败（${this.file}）: ${error.message}`);
            return null;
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
            return null;
        }
        this.#corrupted = false;
        this.#cache = parsed;
        this.#mtimeMs = mtimeMs;
        return parsed;
    }

    /**
     * 落盘（原子替换）
     *
     * 失败只记日志：数据仍留在缓存里，下一次写入会带着完整内容重试。
     * @param {any} value
     */
    #flush(value) {
        // 磁盘内容已损坏：保留原文件供人工排查，只更新内存。
        // 这条路径此前是静默的 —— 调用方以为写成功了，至少留一条 warn。
        this.#cache = value;
        if (this.#corrupted) {
            this.#mtimeMs = safeMtime(this.file);
            logger.warn(`数据文件已损坏，写入未落盘（${this.file}）：只改内存，原文件保留待人工处理`);
            return;
        }

        const temp = `${this.file}.tmp`;
        try {
            mkdirSync(path.dirname(this.file), { recursive: true });
            writeFileSync(temp, `${JSON.stringify(value, null, 4)}\n`, 'utf8');
            // 写临时文件再改名：写入过程本身是原子的，不会留下半个 JSON
            renameSync(temp, this.file);
            this.#mtimeMs = safeMtime(this.file);
            this.#dirty = false;
        } catch (error) {
            // 写盘失败：内存保留新值，并把 mtime 同步到磁盘当前状态，
            // 否则下次 read() 会因 mtime 不同而重读旧文件，把内存里的新值丢掉。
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

/**
 * 插件数据目录
 *
 * 是插件侧 `ctx.storage` 的实现：管理 `data/<插件ID>/` 下的 JSON 文件与子目录。
 *
 * ```js
 * this.ctx.storage.file('accounts').read()        // data/<id>/accounts.json
 * this.ctx.storage.file('stats').write({ ok: 1 })
 * this.ctx.storage.dirOf('logs')                  // data/<id>/logs/（已创建）
 * this.ctx.dataDir                                // data/<id>/ 绝对路径
 * ```
 */
export class PluginStorage {
    /** @type {Map<string, StorageFile>} */
    #files = new Map();
    /** @type {Set<string>} 已创建的子目录 */
    #dirs = new Set();

    /**
     * @param {{ dir?: string | null }} [options] `dir` 为插件数据目录；为空时退化为纯内存
     */
    constructor({ dir = null } = {}) {
        this.dir = dir;
        if (this.dir) this.#ensureDir();
    }

    /**
     * 换数据目录并清空句柄缓存
     *
     * 旧目录的句柄与内容不该带进新目录，否则下一次写入会把两处数据混在一起。
     * @param {{ dir?: string | null }} [options]
     */
    configure({ dir } = {}) {
        if (dir === undefined) return this;
        this.dir = dir ?? null;
        this.#files.clear();
        this.#dirs.clear();
        this.#ensureDir();
        return this;
    }

    /** 数据目录是否可用 */
    get available() {
        return Boolean(this.dir);
    }

    /** 数据目录绝对路径（不可用时为 `null`） */
    get path() {
        return this.dir;
    }

    /**
     * 取一个 JSON 文件句柄（句柄本身不创建文件，首次写入时才落盘）
     *
     * 只接受文件名，`name` 可省略 `.json`；含路径分隔符或归一后为空时抛 `PluginError`。
     * @param {string} name
     * @returns {StorageFile}
     */
    file(name) {
        if (!this.dir) throw new PluginError('插件数据目录不可用，无法创建数据文件');

        const target = resolveInside(this.dir, name);
        const key = path.basename(target, '.json');
        let handle = this.#files.get(key);
        if (!handle) {
            handle = new StorageFile(target);
            this.#files.set(key, handle);
        }
        return handle;
    }

    /**
     * 取子目录（不存在则创建），返回绝对路径
     *
     * 用于非 JSON 的数据：日志、下载的二进制、引擎安装目录等。
     * 名字规则与 `file()` 相同（共用 `normalizeName`）：含路径分隔符直接报错，
     * 数据目录下只有一层，不存在「子目录里的子目录」。
     *
     * 建目录失败直接抛错：返回一个不存在的路径后面只会引发更难懂的写入失败。
     * @param {string} name
     * @returns {string}
     */
    dirOf(name) {
        if (!this.dir) throw new PluginError('插件数据目录不可用，无法创建子目录');
        const raw = normalizeName(name, '目录');
        const target = path.resolve(this.dir, raw);
        const rel = path.relative(this.dir, target);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
            throw new PluginError(`非法的目录名: ${name}（不能指向插件数据目录之外）`);
        }
        if (!this.#dirs.has(target)) {
            try {
                mkdirSync(target, { recursive: true });
            } catch (error) {
                throw new PluginError(`创建数据子目录失败（${target}）: ${error.message}`);
            }
            this.#dirs.add(target);
        }
        return target;
    }

    /** 数据目录下已有的 JSON 文件名（不含扩展名；写盘中断留下的 `.json.tmp` 不算） */
    names() {
        if (!this.dir || !existsSync(this.dir)) return [];
        try {
            return readdirSync(this.dir)
                .filter((entry) => entry.endsWith('.json'))
                .map((entry) => path.basename(entry, '.json'))
                .sort();
        } catch (error) {
            logger.warn(`列出数据文件失败（${this.dir}）: ${error.message}`);
            return [];
        }
    }

    /**
     * 建数据目录（只做一次，失败记日志）
     *
     * 单个文件写盘时还会 `mkdir -p` 一次，所以这里失败不影响后续写入。
     */
    #ensureDir() {
        if (!this.dir) return;
        try {
            mkdirSync(this.dir, { recursive: true });
        } catch (error) {
            logger.warn(`创建插件数据目录失败（${this.dir}）: ${error.message}`);
        }
    }
}
