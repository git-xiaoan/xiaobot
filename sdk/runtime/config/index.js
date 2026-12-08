/**
 * 插件配置目录
 *
 * 一个插件独占 `config/<插件 ID>/`，目录下每个 yaml 是一份独立配置。
 * 插件侧入口是 `this.configs` / `ctx.configs`。
 *
 * 经 `super({ configs })` 声明过的目标文件会与包内默认配置分层合并，
 * 合并与写回规则见 `./file.js`。
 *
 * @module runtime/config/index
 */

import { readdirSync } from 'node:fs';
import path from 'node:path';
import { logger } from '../../../src/shared/logger/logger.js';
import { PluginError } from '../../../src/shared/errors.js';
import { PluginConfigFile } from './file.js';

export { PluginConfigFile } from './file.js';
export { backfillDefaults, missingDefaults } from './backfill.js';
export { deployDefaults, validateConfigDeclarations } from './deploy.js';

/** 配置文件名允许的字符 */
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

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

/**
 * 插件配置目录
 *
 * 按名字管理目录下的一堆 yaml 文件，是插件侧 `ctx.configs` 的实现。
 */
export class PluginConfig {
    /** @type {Map<string, PluginConfigFile>} */
    #files = new Map();
    /** @type {Map<string, string>} 用户文件名 → 包内默认文件绝对路径 */
    #defaults;

    /**
     * @param {{ dir: string, defaults?: Record<string, string> }} options
     *   `defaults` 是「用户文件名 → 包内默认文件绝对路径」的映射，
     *   由 `deployDefaults()` 的返回值得出
     */
    constructor({ dir, defaults = {} } = {}) {
        this.dir = dir;
        this.#defaults = new Map(Object.entries(defaults ?? {}));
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
            handle = new PluginConfigFile({
                file: path.join(this.dir, `${key}.yaml`),
                defaults: this.#defaults.get(key) ?? null,
            });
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
     * 只读用户文件本身（不含默认值）
     * @param {string} name
     */
    raw(name) {
        return this.file(name).raw();
    }

    /**
     * 包内默认值；未声明时为 `{}`
     * @param {string} name
     */
    defaults(name) {
        return this.file(name).defaults();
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
