/**
 * 单个配置文件的句柄
 *
 * 读写走内存缓存 + 原子替换（先写 `.tmp` 再 rename）。
 *
 * 分层：声明了 `defaults`（包内默认配置）时，读取返回「默认值 ← 用户配置」的
 * 合并结果，因此插件升级新增的字段不用用户手动补。
 * 写回时**只增不删**：合并进来的默认字段会被写进用户文件，用户已有的值保持不变。
 *
 * @module runtime/config/file
 */

import { existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { stringify } from 'yaml';
import { PluginError } from '../../../src/shared/errors.js';
import { FORBIDDEN_KEYS, assertNoForbiddenKeys, clone, isPlainObject, merge, readObjectFile } from './values.js';

/** 用于区分「字段不存在」与「字段值为 undefined」 */
const MISSING = Symbol('missing');

/**
 * 拆分点号路径，同时拒绝会污染原型或绕到内置对象的段名
 *
 * `__proto__` 的赋值会落在 `Object.prototype` 上，污染整个进程。
 */
function splitPath(field) {
    if (typeof field !== 'string') throw new PluginError('字段名必须是字符串');
    const segments = field
        .split('.')
        .map((segment) => segment.trim())
        .filter(Boolean);
    for (const segment of segments) {
        if (FORBIDDEN_KEYS.has(segment)) {
            throw new PluginError(`非法的字段名: ${field}（不能含 ${segment}：会污染原型或绕到内置对象）`);
        }
    }
    return segments;
}

function safeStat(file) {
    try {
        return statSync(file);
    } catch {
        return { mtimeMs: 0 };
    }
}

/**
 * 单个配置文件句柄
 *
 * 通常不直接用，由 `PluginConfig` 按名字创建。
 */
export class PluginConfigFile {
    /** 用户文件的解析结果（原始，不含默认值） */
    #cache = null;
    #mtimeMs = 0;
    /** 包内默认值（原始） */
    #defaultsCache = null;
    #defaultsMtimeMs = -1;

    /**
     * @param {{ file: string, defaults?: string | null }} options
     *   `defaults` 是包内默认配置的绝对路径；不存在或不给则不合并
     */
    constructor({ file, defaults = null }) {
        this.file = file;
        this.defaultsFile = defaults ?? null;
    }

    /** 文件名（不含扩展名） */
    get name() {
        return path.basename(this.file, path.extname(this.file));
    }

    /** 文件是否已存在 */
    exists() {
        return existsSync(this.file);
    }

    /** 包内默认值；未声明或文件缺失时为 `{}` */
    defaults() {
        const file = this.defaultsFile;
        if (!file) return {};
        const { mtimeMs } = safeStat(file);
        if (this.#defaultsCache !== null && mtimeMs === this.#defaultsMtimeMs) return this.#defaultsCache;

        // 默认文件缺失（包残缺）不报错；语法错误会抛，属于插件自身问题，应当暴露
        const data = readObjectFile(file, `解析默认配置失败: ${file}`);
        this.#defaultsCache = data;
        this.#defaultsMtimeMs = mtimeMs;
        return data;
    }

    /**
     * 读取整份配置（含默认值）
     * @returns {Record<string, any>}
     */
    all() {
        return merge(this.defaults(), this.raw());
    }

    /**
     * 只读用户文件本身，不含默认值
     *
     * 排查「哪些字段是用户自己设的」时用它；业务读取一律用 `all()` / `get()`。
     * @returns {Record<string, any>}
     */
    raw() {
        if (!existsSync(this.file)) return {};
        const { mtimeMs } = safeStat(this.file);
        if (this.#cache && mtimeMs === this.#mtimeMs) return this.#cache;

        const data = readObjectFile(this.file, `解析配置文件失败: ${this.file}`);
        this.#cache = data;
        this.#mtimeMs = mtimeMs;
        return data;
    }

    /**
     * 读取字段，支持点号路径
     * @param {string} field
     * @param {any} [fallback]
     */
    get(field, fallback = undefined) {
        const segments = splitPath(field);
        let cursor = this.all();
        for (const segment of segments) {
            // 只看自有属性：`in` 会连原型链一起找，`get('toString')` 会返回函数
            if (cursor === null || typeof cursor !== 'object' || !Object.hasOwn(cursor, segment)) return fallback;
            cursor = cursor[segment];
        }
        return cursor === undefined ? fallback : cursor;
    }

    /** 字段是否存在 */
    has(field) {
        return this.get(field, MISSING) !== MISSING;
    }

    /**
     * 写入字段并落盘，返回写入后的完整配置
     * @param {string} field
     * @param {any} value
     * @returns {Record<string, any>}
     */
    set(field, value) {
        const segments = splitPath(field);
        if (!segments.length) throw new PluginError('字段名不能为空');

        // all() 每次返回新对象，可直接就地修改
        const data = this.all();
        let cursor = data;
        for (const segment of segments.slice(0, -1)) {
            if (cursor[segment] === null || typeof cursor[segment] !== 'object' || Array.isArray(cursor[segment])) {
                cursor[segment] = {};
            }
            cursor = cursor[segment];
        }
        cursor[segments.at(-1)] = value;
        return this.write(data);
    }

    /**
     * 批量写入（浅合并到顶层）
     * @param {Record<string, any>} patch
     */
    setMany(patch) {
        if (!isPlainObject(patch)) throw new PluginError('setMany 的参数必须是对象');
        return this.write({ ...this.all(), ...patch });
    }

    /**
     * 删除字段，并剪掉因此变空的父级
     *
     * 删除的是**用户文件里的值**：删掉后该字段回落到默认值。
     * @param {string} field
     */
    delete(field) {
        const segments = splitPath(field);
        const data = clone(this.raw());
        /** @type {Array<[Record<string, any>, string]>} 父对象与子键，用于自内向外剪枝 */
        const trail = [];

        let cursor = data;
        for (const segment of segments.slice(0, -1)) {
            if (!isPlainObject(cursor)) return data;
            trail.push([cursor, segment]);
            const next = cursor[segment];
            if (!isPlainObject(next)) return data;
            cursor = next;
        }
        if (!isPlainObject(cursor)) return data;
        delete cursor[segments.at(-1)];

        // 由内向外回收空对象
        for (let index = trail.length - 1; index >= 0; index -= 1) {
            const [parent, key] = trail[index];
            if (isPlainObject(parent[key]) && Object.keys(parent[key]).length === 0) {
                delete parent[key];
            }
        }
        // 已基于 raw() 删好字段，必须整份替换，否则 write() 会把旧 raw() 合并回来
        return this.write(data, { raw: true });
    }

    /**
     * 整份替换用户文件（落盘内容不含默认值）
     *
     * 传 `{}` 即“清空用户文件”，读取时全部回落到默认值。
     * 返回值是**含默认值的完整配置**（与 `all()` 一致）。
     * 注意：下一次 `set()` 会把合并结果整份写回（见 `write`）。
     * @param {Record<string, any>} data
     */
    replace(data) {
        return this.write(isPlainObject(data) ? clone(data) : {}, { raw: true });
    }

    /**
     * 落盘
     *
     * 默认「合并写回」：把默认值里**已有、而用户文件里没有**的字段补进去，
     * 用户已写的值一律不动、也不删除任何字段（只增不删）。
     * 这样插件升级新增的字段会随下一次写入落到用户文件里，可被用户看到与修改。
     *
     * `options.raw` 为真时直接写传入对象（`replace` 用，整份覆盖用户文件）。
     *
     * @param {Record<string, any>} data 期望的完整配置（通常来自 `all()` 的改动副本）
     * @param {{ raw?: boolean }} [options]
     * @returns {Record<string, any>} 写入后的完整配置（含默认值）
     */
    write(data, { raw = false } = {}) {
        const payload = isPlainObject(data) ? data : {};
        const stored = raw ? payload : merge(this.raw(), payload);
        // 写入前先查：只查读取侧会写出一个下次启动必然报错的文件
        assertNoForbiddenKeys(stored, this.file, '要写入的值');
        mkdirSync(path.dirname(this.file), { recursive: true });

        const temp = `${this.file}.tmp`;
        writeFileSync(temp, stringify(stored, { lineWidth: 0 }), 'utf8');
        renameSync(temp, this.file);

        this.#cache = clone(stored);
        this.#mtimeMs = safeStat(this.file).mtimeMs;
        return merge(this.defaults(), stored);
    }

    /** 让下次读取重新解析 */
    invalidate() {
        this.#cache = null;
        this.#mtimeMs = 0;
        this.#defaultsCache = null;
        this.#defaultsMtimeMs = -1;
    }
}
