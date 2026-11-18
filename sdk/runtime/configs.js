import {
    copyFileSync,
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    renameSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import { PluginError } from '../../src/shared/errors.js';
import { logger } from '../../src/shared/logger/logger.js';

/**
 * 插件配置：`config/<插件 ID>/`
 *
 * 目录下每个 yaml 文件都是一份独立配置，由插件自己命名、自己定义结构。三部分：
 *
 * - `deployDefaults()` 把包内默认配置拷到用户目录（首次启动一次）
 * - `PluginConfigFile` 单个文件的读写（内存缓存 + 原子替换）
 * - `PluginConfig`     按名字管理一堆文件，即插件侧的 `ctx.configs`
 *
 * ```js
 * this.configs.set('settings', 'welcome', '欢迎');
 * this.configs.get('settings', 'welcome');
 * this.configs.all('settings');
 * ```
 *
 * 插件也可以直接读写 `this.configDir`。
 */

// ── 默认配置部署 ─────────────────────────────────────────

/**
 * 把插件包内的默认配置拷到用户目录
 *
 * 插件在 `super({ configs })` 里声明：
 *
 * ```js
 * super({ configs: [{ source: 'config/default.yaml', target: 'api.yaml' }] });
 * ```
 *
 * 目标已存在则跳过。
 *
 * @param {{
 *   pluginDir: string,
 *   configDir: string,
 *   configs?: Array<{ source: string, target: string }>,
 * }} options
 * @returns {{ copied: string[], skipped: string[], failed: Array<{ target: string, error: string }> }}
 */
export function deployDefaults({ pluginDir, configDir, configs = [] }) {
    mkdirSync(configDir, { recursive: true });

    const copied = [];
    const skipped = [];
    const failed = [];

    for (const item of configs) {
        const target = item?.target;
        const source = item?.source;
        if (typeof target !== 'string' || !target || typeof source !== 'string' || !source) {
            continue;
        }

        const sourceFile = path.resolve(pluginDir, source);
        const targetFile = path.join(configDir, target);

        // 目标已存在则跳过
        if (existsSync(targetFile)) {
            skipped.push(target);
            continue;
        }

        if (!existsSync(sourceFile)) {
            failed.push({ target, error: `默认配置文件不存在: ${source}` });
            logger.warn(`默认配置缺失: ${source}`);
            continue;
        }

        try {
            mkdirSync(path.dirname(targetFile), { recursive: true });
            copyFileSync(sourceFile, targetFile);
            copied.push(target);
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            failed.push({ target, error: reason });
            logger.warn(`默认配置拷贝失败（${target}）: ${reason}`);
        }
    }

    if (copied.length) {
        // 首次启动才会发生，属于排查细节
        logger.debug(`已部署默认配置: ${copied.join(', ')}`);
    }
    return { copied, skipped, failed };
}

/**
 * 校验 `configs` 声明结构
 *
 * @param {any} configs
 * @returns {string[]} 错误列表，空数组表示合法
 */
export function validateConfigDeclarations(configs) {
    if (configs === undefined || configs === null) return [];
    if (!Array.isArray(configs)) return ['configs 必须是数组'];

    const errors = [];
    for (const [index, item] of configs.entries()) {
        const at = `configs[${index}]`;
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
            errors.push(`${at} 必须是对象`);
            continue;
        }
        if (typeof item.source !== 'string' || !item.source) {
            errors.push(`${at}.source 必须是非空字符串`);
        }
        if (typeof item.target !== 'string' || !item.target) {
            errors.push(`${at}.target 必须是非空字符串`);
        } else if (path.isAbsolute(item.target) || item.target.split('/').includes('..')) {
            errors.push(`${at}.target 不能是绝对路径或包含 ..`);
        }
    }
    return errors;
}

/**
 * 单个配置文件句柄
 *
 * 读写走内存缓存 + 原子替换（先写 `.tmp` 再 rename）。
 * 通常不直接用，由 `PluginConfig` 按名字创建。
 */
export class PluginConfigFile {
    #cache = null;
    #mtimeMs = 0;

    /**
     * @param {{ file: string }} options
     */
    constructor({ file }) {
        this.file = file;
    }

    /** 文件名（不含扩展名） */
    get name() {
        return path.basename(this.file, path.extname(this.file));
    }

    /** 文件是否已存在 */
    exists() {
        return existsSync(this.file);
    }

    /**
     * 读取整份配置
     * @returns {Record<string, any>}
     */
    all() {
        if (!existsSync(this.file)) return {};
        const { mtimeMs } = safeStat(this.file);
        if (this.#cache && mtimeMs === this.#mtimeMs) return this.#cache;

        const text = readFileSync(this.file, 'utf8');
        if (!text.trim()) {
            this.#cache = {};
            this.#mtimeMs = mtimeMs;
            return {};
        }
        let parsed;
        try {
            parsed = parse(text);
        } catch (error) {
            throw new PluginError(`解析配置文件失败: ${this.file}`, { cause: error });
        }
        if (parsed === null || parsed === undefined) parsed = {};
        if (typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new PluginError(`配置文件必须是对象: ${this.file}`);
        }
        this.#cache = parsed;
        this.#mtimeMs = mtimeMs;
        return parsed;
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
            if (cursor === null || typeof cursor !== 'object' || !(segment in cursor)) return fallback;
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

        const data = clone(this.all());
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
        return this.write({ ...clone(this.all()), ...patch });
    }

    /**
     * 删除字段，并剪掉因此变空的父级
     * @param {string} field
     */
    delete(field) {
        const segments = splitPath(field);
        const data = clone(this.all());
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
        return this.write(data);
    }

    /**
     * 覆盖整份配置
     * @param {Record<string, any>} data
     */
    replace(data) {
        return this.write(isPlainObject(data) ? clone(data) : {});
    }

    /**
     * 落盘
     * @param {Record<string, any>} data
     * @returns {Record<string, any>}
     */
    write(data) {
        const payload = isPlainObject(data) ? data : {};
        mkdirSync(path.dirname(this.file), { recursive: true });

        const temp = `${this.file}.tmp`;
        writeFileSync(temp, stringify(payload, { lineWidth: 0 }), 'utf8');
        renameSync(temp, this.file);

        this.#cache = payload;
        this.#mtimeMs = safeStat(this.file).mtimeMs;
        return payload;
    }

    /** 让下次读取重新落盘解析 */
    invalidate() {
        this.#cache = null;
        this.#mtimeMs = 0;
    }
}

/** 用于区分「字段不存在」与「字段值为 undefined」 */
const MISSING = Symbol('missing');

function splitPath(field) {
    if (typeof field !== 'string') throw new PluginError('字段名必须是字符串');
    return field
        .split('.')
        .map((segment) => segment.trim())
        .filter(Boolean);
}

function safeStat(file) {
    try {
        return statSync(file);
    } catch {
        return { mtimeMs: 0 };
    }
}

function clone(value) {
    if (Array.isArray(value)) return value.map((item) => clone(item));
    if (isPlainObject(value)) {
        const out = {};
        for (const [key, item] of Object.entries(value)) {
            out[key] = clone(item);
        }
        return out;
    }
    return value;
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 配置文件名允许的字符 */
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/**
 * 插件配置目录
 *
 * 按名字管理目录下的一堆 yaml 文件，是插件侧 `ctx.configs` 的实现。
 */
export class PluginConfig {
    /** @type {Map<string, PluginConfigFile>} */
    #files = new Map();

    /**
     * @param {{ dir: string }} options
     */
    constructor({ dir }) {
        this.dir = dir;
    }

    /**
     * 取某个配置文件的句柄
     * @param {string} name 文件名，可省略 `.yaml`
     * @returns {PluginConfigFile}
     */
    file(name) {
        const key = assertName(name);
        let handle = this.#files.get(key);
        if (!handle) {
            handle = new PluginConfigFile({ file: path.join(this.dir, `${key}.yaml`) });
            this.#files.set(key, handle);
        }
        return handle;
    }

    /**
     * 读取整份配置
     * @param {string} name
     */
    all(name) {
        return this.file(name).all();
    }

    /**
     * 读取字段；省略 `field` 时返回整份配置
     * @param {string} name 配置文件名
     * @param {string} [field] 字段名，支持点号路径
     * @param {any} [fallback]
     */
    get(name, field, fallback = undefined) {
        const file = this.file(name);
        if (field === undefined) return file.all();
        return file.get(field, fallback);
    }

    /**
     * 写入字段并立即落盘
     * @param {string} name 配置文件名
     * @param {string} field 字段名，支持点号路径
     * @param {any} value
     */
    set(name, field, value) {
        const data = this.file(name).set(field, value);
        logger.debug(`配置已保存: ${name}.yaml#${field}`);
        return data;
    }

    /**
     * 批量写入（顶层浅合并）
     * @param {string} name
     * @param {Record<string, any>} patch
     */
    setMany(name, patch) {
        const data = this.file(name).setMany(patch);
        logger.debug(`配置已保存: ${name}.yaml`);
        return data;
    }

    /**
     * 删除字段
     * @param {string} name
     * @param {string} field
     */
    delete(name, field) {
        return this.file(name).delete(field);
    }

    /**
     * 覆盖整份配置
     * @param {string} name
     * @param {Record<string, any>} data
     */
    replace(name, data) {
        return this.file(name).replace(data);
    }

    /** 目录下已有的配置文件（不含扩展名） */
    names() {
        try {
            return readdirSync(this.dir)
                .filter((entry) => entry.endsWith('.yaml') || entry.endsWith('.yml'))
                .map((entry) => path.basename(entry, path.extname(entry)))
                .sort();
        } catch (error) {
            if (error?.code === 'ENOENT') return [];
            throw error;
        }
    }
}

/**
 * 校验文件名
 * @param {string} name
 */
function assertName(name) {
    const value = String(name ?? '')
        .trim()
        .replace(/\.ya?ml$/, '');
    if (!NAME_PATTERN.test(value)) {
        throw new PluginError(`非法的配置文件名: ${name}（只允许字母、数字、下划线、短横线与点）`);
    }
    return value;
}
