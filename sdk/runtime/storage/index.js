/**
 * 插件数据目录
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
 * 本文件只管「哪份数据在哪」：把名字解析成路径、缓存文件句柄。
 * 拆出去的部分：
 *  - `name.js`      名字归一与路径解析（含越界防护）
 *  - `validate.js`  写入前的「能否被 JSON 原样存回」校验
 *  - `file.js`      单个文件的读写，含原子落盘、损坏保护、快照隔离
 *
 * @module runtime/storage
 */

import { mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { logger } from '../../../src/shared/logger/logger.js';
import { PluginError } from '../../../src/shared/errors.js';
import { StorageFile } from './file.js';
import { resolveRelative } from './name.js';

export { StorageFile };

/**
 * 插件数据目录
 *
 * 是插件侧 `ctx.storage` 的实现：管理 `data/<插件ID>/` 下的 JSON 文件与子目录。
 *
 * 名字**统一转小写**，与 Windows / macOS 的不区分大小写对齐：`file('State')` 与
 * `file('state')` 是同一份文件，拿到的是同一个句柄。
 *
 * ```js
 * this.ctx.storage.file('accounts').read()          // data/<id>/accounts.json
 * this.ctx.storage.file('messages/10001').write({}) // data/<id>/messages/10001.json
 * this.ctx.storage.dirOf('logs/2026')               // data/<id>/logs/2026/（已创建）
 * this.ctx.dataDir                                  // data/<id>/ 绝对路径
 * ```
 */
export class PluginStorage {
    /** 数据目录；为空时退化为纯内存（`file()` / `dirOf()` 抛错） */
    #dir;
    /**
     * 文件句柄缓存（键是归一后的相对路径）
     *
     * 句柄本身很轻（只有路径 + 一份内存副本），按 ID 大量取也不会失控。
     * 缓存条目只在 `configure()` 换目录时统一清空；只想丢某个文件的内容副本时用
     * `file(name).invalidate()`。
     * @type {Map<string, StorageFile>}
     */
    #files = new Map();

    /**
     * @param {{ dir?: string | null }} [options] `dir` 为插件数据目录；为空时退化为纯内存
     */
    constructor({ dir = null } = {}) {
        this.#dir = dir ?? null;
        this.#ensureDir();
    }

    /**
     * 换数据目录并清空句柄缓存
     *
     * 旧目录的句柄与内容不该带进新目录，否则下一次写入会把两处数据混在一起。
     * 目录私有、只走这里：直接赋值会绕过 `#files` 的重置，拿到指向旧目录的句柄。
     * @param {{ dir?: string | null }} [options]
     */
    configure({ dir } = {}) {
        if (dir === undefined) return this;
        this.#dir = dir ?? null;
        this.#files.clear();
        this.#ensureDir();
        return this;
    }

    /** 数据目录是否可用 */
    get available() {
        return Boolean(this.#dir);
    }

    /** 数据目录绝对路径（不可用时为 `null`） */
    get path() {
        return this.#dir;
    }

    /**
     * 取一个 JSON 文件句柄（句柄本身不创建文件，首次写入时才落盘）
     *
     * `name` 是**相对数据目录的路径**，可多级、可省 `.json`，统一转小写：
     * `file('Messages/10001')` → `data/<id>/messages/10001.json`，中间目录自动创建。
     * 越界（`../x`、绝对路径）、空段、NUL 字符或 `:` / 保留设备名（Windows）抛 `PluginError`。
     * @param {string} name
     * @returns {StorageFile}
     */
    file(name) {
        if (!this.#dir) throw new PluginError('插件数据目录不可用，无法创建数据文件');

        const { rel, target } = resolveRelative(this.#dir, name, '文件');
        let handle = this.#files.get(rel);
        if (!handle) {
            handle = new StorageFile(`${target}.json`, rel);
            this.#files.set(rel, handle);
        }
        return handle;
    }

    /**
     * 取子目录（不存在则创建），返回绝对路径
     *
     * 用于非 JSON 的数据：日志、下载的二进制、引擎安装目录等。
     * 名字规则与 `file()` 相同（都走 `name.js` 的 `resolveRelative`），可多级：
     * `dirOf('history/10001')` → `data/<id>/history/10001/`，逐级创建。
     *
     * **每次调用都 mkdir**（`recursive` 是幂等的，已有目录不报错）：目录可能被外部
     * 删掉（重置数据、清理脚本），缓存「已创建」会让第二次拿到一个不存在的路径。
     *
     * 建目录失败直接抛错：返回一个不存在的路径后面只会引发更难懂的写入失败。
     * @param {string} name
     * @returns {string}
     */
    dirOf(name) {
        if (!this.#dir) throw new PluginError('插件数据目录不可用，无法创建子目录');
        const { target } = resolveRelative(this.#dir, name, '目录');
        try {
            mkdirSync(target, { recursive: true });
        } catch (error) {
            throw new PluginError(`创建数据子目录失败（${target}）: ${error.message}`);
        }
        return target;
    }

    /**
     * 数据目录下已有的 JSON 文件名（不含 `.json`，多级用 `/` 分隔）
     *
     * 递归列出，与 `file()` 入参同形：`['accounts', 'messages/10001', 'stats']`。
     * 写盘中断留下的 `.json.tmp` 不算。
     *
     * 名字统一转小写，与 `file()` 一致 —— 手工放进去的 `Accounts.json` 会列成
     * `accounts`，否则把它交给 `file()` 在 Linux（区分大小写）上读不到。
     * 大小写重复（Linux 上 `a.json` 与 `A.json` 共存）会归并成一项。
     *
     * 点开头的子目录（`.git` 之类）不下钻：数据目录里放一个 git 仓库是常见做法
     * （引擎安装目录），递归进去既慢又毫无意义。深度不设限，插件自己的层级自己负责。
     */
    names() {
        if (!this.#dir) return [];
        /** @type {Set<string>} 归一后可能重复，用 Set 归并 */
        const out = new Set();
        /** @param {string} dir @param {string} base */
        const walk = (dir, base) => {
            let list;
            try {
                list = readdirSync(dir, { withFileTypes: true });
            } catch (error) {
                // 读不到不等于没有数据：权限、路径异常都会落到这里，不能静默返回空表
                logger.warn(`列出数据文件失败（${dir}）: ${error.message}`);
                return;
            }
            for (const item of list) {
                const rel = base ? `${base}/${item.name}` : item.name;
                if (item.isDirectory()) {
                    if (!item.name.startsWith('.')) walk(path.join(dir, item.name), rel);
                    continue;
                }
                if (!item.isFile() || !item.name.endsWith('.json')) continue;
                const name = rel.slice(0, -'.json'.length).toLowerCase();
                // 恰好叫 `.json` 的文件归一后是空名，`file()` 永远读不到它
                if (name && !name.endsWith('/')) out.add(name);
            }
        };
        walk(this.#dir, '');
        return [...out].sort();
    }

    /**
     * 建数据目录（失败只记 warn）
     *
     * 单个文件写盘时还会 `mkdir -p` 一次，所以这里失败不影响后续写入。
     */
    #ensureDir() {
        if (!this.#dir) return;
        try {
            mkdirSync(this.#dir, { recursive: true });
        } catch (error) {
            logger.warn(`创建插件数据目录失败（${this.#dir}）: ${error.message}`);
        }
    }
}
