/**
 * 配置的通用工具：对象判断、深拷贝、深合并、yaml 对象读取
 *
 * 这几个函数同时被默认配置部署、单文件句柄与目录句柄使用，
 * 单独一层避免读写逻辑分散在多个文件里。
 *
 * @module runtime/config/values
 */

import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { PluginError } from '../../../src/shared/errors.js';

/** 普通对象（非 null、非数组） */
export function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 会污染原型链的键名；字段路径校验与文件内容校验共用这一份
 *
 * `out['__proto__'] = x` 改的是所有对象的原型。
 */
export const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * 安全赋值：危险键用 defineProperty 写成普通自有属性
 *
 * 直接赋值会改原型，字段看起来「存不进去」。
 */
function safeAssign(target, key, value) {
    if (FORBIDDEN_KEYS.has(key)) {
        Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
        return;
    }
    target[key] = value;
}

/** 深拷贝：数组逐项、普通对象逐键，其余原样返回 */
export function clone(value) {
    if (Array.isArray(value)) return value.map((item) => clone(item));
    if (isPlainObject(value)) {
        const out = {};
        for (const [key, item] of Object.entries(value)) {
            safeAssign(out, key, clone(item));
        }
        return out;
    }
    return value;
}

/**
 * 深合并：`over` 覆盖 `base`
 *
 * - 对象：递归合并
 * - 数组：整体替换（不按下标合并）
 * - `undefined`：不覆盖
 * - 其余标量 / `null`：覆盖
 *
 * 不修改入参，返回新对象。
 * @param {Record<string, any>} base
 * @param {Record<string, any>} over
 * @returns {Record<string, any>}
 */
export function merge(base, over) {
    if (!isPlainObject(base)) return isPlainObject(over) ? clone(over) : (over ?? {});
    if (!isPlainObject(over)) return clone(base);

    const out = clone(base);
    for (const [key, value] of Object.entries(over)) {
        if (value === undefined) continue;
        const merged = isPlainObject(value) && isPlainObject(out[key]) ? merge(out[key], value) : clone(value);
        safeAssign(out, key, merged);
    }
    return out;
}

/**
 * 读取一个 yaml 对象文件
 *
 * 文件不存在、空白、`null` 都返回 `{}`；解析失败或不是普通对象时抛错。
 * 只吞 `ENOENT`：其它读取错误（权限、是目录等）必须抛出，
 * 否则会把「读不到」当成「空配置」，随后的写入会覆盖掉用户原有配置。
 * @param {string} file
 * @param {string} message 解析失败时的错误信息
 * @returns {Record<string, any>}
 */
export function readObjectFile(file, message) {
    let text;
    try {
        text = readFileSync(file, 'utf8');
    } catch (error) {
        if (error?.code === 'ENOENT') return {};
        throw new PluginError(`读取配置文件失败: ${file}`, { cause: error });
    }
    if (!text.trim()) return {};

    let parsed;
    try {
        parsed = parse(text);
    } catch (error) {
        throw new PluginError(message, { cause: error });
    }
    if (parsed === null || parsed === undefined) return {};
    if (!isPlainObject(parsed)) throw new PluginError(`配置文件必须是对象: ${file}`);
    assertNoForbiddenKeys(parsed, file);
    return parsed;
}

/**
 * 递归检查危险键，读到或写到都直接报错
 *
 * 静默当成普通数据的话，下一次写入会把它丢掉，用户只会看到「配置怎么没了」。
 * @param {any} value
 * @param {string} file 出错信息里的文件路径
 * @param {string} [what] 出错信息里的主语（读取时是「配置文件」，写入时是「要写入的值」）
 * @param {string} [path] 当前字段路径
 */
export function assertNoForbiddenKeys(value, file, what = '配置文件', path = '') {
    if (Array.isArray(value)) {
        value.forEach((item, index) => assertNoForbiddenKeys(item, file, what, `${path}[${index}]`));
        return;
    }
    if (!isPlainObject(value)) return;
    for (const [key, item] of Object.entries(value)) {
        const at = path ? `${path}.${key}` : key;
        if (FORBIDDEN_KEYS.has(key)) {
            throw new PluginError(`${what}不能使用字段名 ${at}（${file}）：它会污染原型链`);
        }
        assertNoForbiddenKeys(item, file, what, at);
    }
}
