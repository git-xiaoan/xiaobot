/**
 * 分层配置读盘
 *
 * `Config` 用 `shared/paths.js` 的常量组装配置层后交给本模块。
 * 单独成文件是为了让校验、归一和回退规则可单独测试。
 *
 * 合并规则：
 * - 对象深合并、列表整体替换；上层缺失的文件直接沿用下层
 * - `adapters/<type>.yaml` 只描述类型默认值，不允许出现实例/账号字段
 * - 默认层随代码分发、视为可信，不参与校验；只有涉及用户层时才校验
 * - 归一后的形状由 `schema.js` 的 `normalize` 决定
 *
 * @module core/config/reader
 */

import path from 'node:path';
import { ADAPTER_DEFAULT_FORBIDDEN, deepMerge, normalize, substituteEnv, validate } from './schema.js';
import { ConfigError } from '../../shared/errors.js';
import { CONFIG_MODULES, MODULE_NAMES, emptyModuleValue } from './modules.js';
import { readModuleFile, scanFragmentDir, unknownModules } from './files.js';

/**
 * 按优先级依次尝试读取若干方案
 *
 * 方案是「一组层」：先用用户层，失败则只用默认层，最后回退到内置默认值。
 *
 * 不回退到出错的层：用户配置有一处写错就整份不生效。
 * 默认层不经校验，失败只可能来自读盘/解析。
 * @param {Layer[][]} plans 按优先级从高到低
 * @param {{ env?: Record<string, string | undefined> }} [options]
 * @returns {Promise<{ value: any, warnings: string[] }>}
 */
export async function loadConfig(plans, { env = process.env } = {}) {
    /** @type {string[]} */
    const warnings = [];

    for (const [index, layers] of plans.entries()) {
        try {
            return { value: await readLayers(layers, { env }), warnings };
        } catch (error) {
            // 第一条是「用户层坏了」，之后的都是「已经降过级还不行」
            warnings.push(
                index === 0
                    ? `配置无效，已回退到项目默认配置：${error.message}`
                    : `项目默认配置也不可用，已回退到内置默认值：${error.message}`
            );
        }
    }

    return { value: normalize({}), warnings };
}

/**
 * @typedef {{ dir: string, slot: 'defaults' | 'user' }} Layer
 *   按优先级从低到高排列；`slot` 只用于记录「这个文件来自哪一层」
 */

/**
 * 读取并合并若干层
 * @param {Layer[]} layers
 * @param {{ env?: Record<string, string | undefined> }} [options]
 *   `env` 用于 `${VAR}` 替换
 * @returns {Promise<any>} 归一后的配置对象（含 `sources`）
 */
export async function readLayers(layers, { env = process.env } = {}) {
    /** @type {Record<string, any>} */
    const modules = {};
    /** @type {Record<string, { defaults: string | null, user: string | null }>} */
    const moduleSources = {};

    for (const spec of CONFIG_MODULES) {
        const fallback = emptyModuleValue(spec.kind);
        let value = fallback;
        /** @type {{ defaults: string | null, user: string | null }} */
        const layerSources = { defaults: null, user: null };

        for (const { dir, slot } of layers) {
            const read = await readModuleFile(dir, spec, fallback);
            // 记录每个文件的实际来源
            if (read.exists) layerSources[slot] = read.file;
            if (!read.exists) continue;

            // 列表模块整体替换
            value = spec.kind === 'array' ? read.value : deepMerge(value, read.value);
        }

        modules[spec.name] = value;
        moduleSources[spec.name] = layerSources;
    }

    const adapterDefaults = await collectAdapterDefaults(layers);

    const combined = {
        ...modules,
        adapters: Object.fromEntries([...adapterDefaults].map(([type, item]) => [type, item.value])),
    };

    const resolved = substituteEnv(combined, env);
    // 默认层随代码分发、视为可信，不做校验；只有用户层写错才拦
    if (layers.some((layer) => layer.slot === 'user')) validate(resolved);

    const config = normalize(resolved);

    // 用户层实际存在哪些文件
    const userFiles = [
        ...Object.values(moduleSources).map((item) => item.user),
        ...[...adapterDefaults.values()].map((item) => item.userFile),
    ].filter(Boolean);

    // 拼写错误的模块文件不会生效，只在有用户层时能查
    const userDir = lastUserLayer(layers);

    config.sources = {
        modules: moduleSources,
        adapters: Object.fromEntries([...adapterDefaults].map(([type, item]) => [type, item.file])),
        userFiles: [...new Set(userFiles)],
        unknownModules: userDir ? await unknownModules(userDir, MODULE_NAMES) : [],
    };
    return config;
}

/**
 * 收集各适配器类型的启动参数默认值
 *
 * 目录约定：`<层>/adapters/<type>.yaml`，**文件名即适配器类型**。
 * 默认层与用户层同名文件逐字段深合并。
 *
 * 命中禁用字段时直接抛错：只坏一个字段也让整份用户配置不生效。
 *
 * @param {Layer[]} layers 按优先级从低到高
 * @returns {Promise<Map<string, { value: any, file: string, userFile: string | null }>>}
 */
async function collectAdapterDefaults(layers) {
    /** @type {Map<string, { value: any, file: string, userFile: string | null }>} */
    const merged = new Map();

    for (const { dir, slot } of layers) {
        const fragments = await scanFragmentDir(path.join(dir, 'adapters'));

        for (const fragment of fragments) {
            for (const [key, hint] of Object.entries(ADAPTER_DEFAULT_FORBIDDEN)) {
                if (key in fragment.value) {
                    throw new ConfigError(`适配器默认配置 ${fragment.file} 不应包含 ${key} 字段：${hint}`);
                }
            }

            const previous = merged.get(fragment.id);
            merged.set(fragment.id, {
                value: deepMerge(previous?.value ?? {}, fragment.value),
                file: fragment.file,
                userFile: slot === 'user' ? fragment.file : (previous?.userFile ?? null),
            });
        }
    }
    return merged;
}

/** 最后一层的目录（用户层），没有则 null */
function lastUserLayer(layers) {
    const user = layers.filter((layer) => layer.slot === 'user');
    return user.length ? user[user.length - 1].dir : null;
}
