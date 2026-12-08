/**
 * 包内默认配置的部署
 *
 * 首次启动把 `config/<插件 ID>/` 下缺失的配置从包内默认文件拷贝过去，
 * 同时返回「用户文件名 → 默认文件绝对路径」的映射，
 * 供 `PluginConfigFile` 做分层合并。
 *
 * @module runtime/config/deploy
 */

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { logger } from '../../../src/shared/logger/logger.js';
import { backfillDefaults } from './backfill.js';

/**
 * 把包内默认配置拷到用户目录（目标已存在则跳过）
 *
 * `super({ configs: [{ source: 'config/default.yaml', target: 'api.yaml' }] })`
 *
 * @param {{
 *   pluginDir: string,
 *   configDir: string,
 *   configs?: Array<{ source: string, target: string }>,
 * }} options
 * @returns {{
 *   copied: string[],
 *   skipped: string[],
 *   backfilled: string[],
 *   failed: Array<{ target: string, error: string }>,
 *   sources: Map<string, string>,
 * }} `sources` 是「用户文件名（不含扩展名）→ 包内默认文件绝对路径」
 */
export function deployDefaults({ pluginDir, configDir, configs = [] }) {
    mkdirSync(configDir, { recursive: true });

    const copied = [];
    const skipped = [];
    const backfilled = [];
    const failed = [];
    /** @type {Map<string, string>} 用户文件名 → 默认文件绝对路径 */
    const sources = new Map();

    for (const item of configs) {
        const target = item?.target;
        const source = item?.source;
        if (typeof target !== 'string' || !target || typeof source !== 'string' || !source) {
            continue;
        }

        const sourceFile = path.resolve(pluginDir, source);
        const targetFile = path.join(configDir, target);
        const key = path.basename(target, path.extname(target));

        // 默认文件存在就登记为合并来源，与是否拷贝无关
        if (existsSync(sourceFile)) {
            sources.set(key, sourceFile);
        }

        // 目标已存在则跳过拷贝，但要把默认层新增的顶层键补进用户文件（只增不改）
        if (existsSync(targetFile)) {
            skipped.push(target);
            if (existsSync(sourceFile) && backfillDefaults(targetFile, sourceFile).length) {
                backfilled.push(target);
            }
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
    if (backfilled.length) {
        logger.debug(`已补齐用户配置缺失字段: ${backfilled.join(', ')}`);
    }
    return { copied, skipped, backfilled, failed, sources };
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
        } else if (path.isAbsolute(item.target) || item.target.split(/[\\/]/).includes('..')) {
            errors.push(`${at}.target 不能是绝对路径或包含 ..`);
        } else if (item.target.split(/[\\/]/).length > 1) {
            // config/<id>/ 是平铺目录，带子目录会让 sources 的 basename 键与实际路径对不上
            errors.push(`${at}.target 只能是文件名，不能包含目录分隔符`);
        }
    }
    return errors;
}
