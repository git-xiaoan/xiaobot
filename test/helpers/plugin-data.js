import { readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { CONFIG_DIR, DATA_DIR } from '../../src/shared/paths.js';

/**
 * 清理测试在真实 `config/` 下留下的插件数据目录
 *
 * 插件数据目录是硬编码常量（`config/<插件 ID>/`），测试不注入路径，
 * 而是用**唯一的插件 ID** 保证互不干扰，跑完由这里统一删除。
 *
 * 只在测试文件自己的 `test.after` 里调用，删的是自己那几个 ID。
 * @param {...string} pluginIds
 */
export async function removePluginData(...pluginIds) {
    for (const id of pluginIds) {
        await rm(path.join(CONFIG_DIR, id), { recursive: true, force: true });
    }
}

/**
 * 清理测试在真实 `data/timers/` 下留下的任务定义
 *
 * 与 `removePluginData` 同理：路径是硬编码常量，测试用唯一的插件 ID
 * 保证互不干扰，跑完由这里统一删除。
 * @param {...string} pluginIds
 */
export async function removeTimerData(...pluginIds) {
    for (const id of pluginIds) {
        await rm(path.join(DATA_DIR, 'timers', `${id}.json`), { force: true });
    }
}

/**
 * 同步读取插件的持久化存储（`data/storage/<id>.json`）
 *
 * 存储由 SDK 附加模块自己落盘，宿主不再持有，测试因此改看文件。
 * 同步是为了能直接塞进 `waitFor` 的 predicate。
 * @param {string} pluginId
 * @returns {Record<string, any>}
 */
export function readPluginStorage(pluginId) {
    try {
        return JSON.parse(readFileSync(path.join(DATA_DIR, 'storage', `${pluginId}.json`), 'utf8'));
    } catch {
        return {};
    }
}

/** 清理插件存储文件 */
export async function removePluginStorage(...pluginIds) {
    for (const id of pluginIds) {
        await rm(path.join(DATA_DIR, 'storage', `${id}.json`), { force: true });
    }
}
