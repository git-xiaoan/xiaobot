import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { ConfigError } from '../../shared/errors.js';
import { logger } from '../../shared/logger/logger.js';
import { RESERVED_CONFIG_DIRS } from '../config/modules.js';

/**
 * 插件清单
 *
 * 清单只承载标识信息：ID（即 package.json 的 `name`）、版本、描述、入口。
 * `title` / `titles` 由预加载阶段从插件代码回填。
 * 启用开关在 `plugin.yaml`，其余配置与运行控制由插件代码自己管。
 */
export class PluginManifest {
    /**
     * @param {{
     *   id: string,
     *   name: string,
     *   title?: string,
     *   titles?: string[],
     *   version: string,
     *   dir: string,
     *   entry: string,
     *   description?: string,
     *   author?: string,
     *   engines?: Record<string, string>,
     *   provides?: string[],
     *   inject?: string[],
     *   injectOptional?: string[],
     * }} options
     */
    constructor(options) {
        Object.assign(this, options);
    }

    /**
     * 序列化后的公开字段
     *
     * 不含 `dir` / `entry`。
     */
    toJSON() {
        return {
            id: this.id,
            name: this.name,
            title: this.title ?? '',
            titles: this.titles ?? [],
            version: this.version,
            description: this.description ?? '',
            author: this.author ?? '',
            provides: this.provides ?? [],
            inject: this.inject ?? [],
            injectOptional: this.injectOptional ?? [],
        };
    }
}

/** 插件 ID 允许的字符：不能带 `/`（它同时是 `config/<id>/` 的目录名） */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/**
 * 包名 → 插件 ID
 *
 * 不做任何裁剪：`package.json` 的 `name` 是什么，ID 就是什么。
 *
 * @param {string} packageName
 * @returns {string} trim 后的名称
 */
export function pluginIdOf(packageName) {
    return String(packageName ?? '').trim();
}

/**
 * 校验插件 ID 是否可用作目录名
 * @param {string} id
 * @returns {string | null} 错误信息，null 表示合法
 */
export function validatePluginId(id) {
    if (!id) return '插件 ID 不能为空（package.json 需要 name 字段）';
    if (id.includes('/')) {
        return `插件 ID 不能包含 "/"（当前为 ${id}）：它同时是 config/ 下的目录名，请去掉 package name 的 scope`;
    }
    if (!ID_PATTERN.test(id)) {
        return `插件 ID 只能包含字母、数字、下划线、短横线与点（当前为 ${id}）`;
    }
    // 插件 ID 同时是 config/<id>/ 目录名，不能与框架占用的名字冲突
    if (RESERVED_CONFIG_DIRS.includes(id)) {
        return `插件 ID 不能使用 config/ 下的保留名: ${id}（会与框架配置目录冲突）`;
    }
    return null;
}

/**
 * 读取单个插件目录的清单
 *
 * `package.json` 只需要 `name` / `version` / `description`（`main` 可选，入口默认 `src/index.js`）。
 *
 * @param {string} dir
 * @returns {Promise<PluginManifest | null>}
 */
export async function readManifest(dir) {
    const pkgFile = path.join(dir, 'package.json');
    let pkg = null;
    try {
        pkg = JSON.parse(await readFile(pkgFile, 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    if (!pkg) return null;

    // ID 就是 package.json 的 name；非法时直接报错
    const id = pluginIdOf(pkg.name) || path.basename(dir);
    const idError = validatePluginId(id);
    if (idError) {
        throw new ConfigError(`插件 ${dir} 的 ID 非法: ${idError}`);
    }

    const entry = pkg.main ?? 'src/index.js';

    return new PluginManifest({
        id,
        name: pkg.name ?? id,
        version: pkg.version ?? '0.0.0',
        dir,
        entry: path.resolve(dir, entry),
        description: pkg.description ?? '',
        author: pkg.author ?? '',
        engines: pkg.engines ?? {},
    });
}

/**
 * 扫描多个目录，返回清单列表
 * @param {string[]} dirs
 * @returns {Promise<PluginManifest[]>}
 */
export async function discoverPlugins(dirs) {
    const manifests = [];
    for (const dir of dirs) {
        let entries;
        try {
            entries = await readdir(dir, { withFileTypes: true });
        } catch (error) {
            if (error.code === 'ENOENT') continue;
            throw error;
        }
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
            const pluginDir = path.join(dir, entry.name);
            const info = await stat(pluginDir).catch(() => null);
            if (!info?.isDirectory()) continue;
            // 没有 package.json 的目录不是插件（返回 null）；读失败必须出声
            const manifest = await readManifest(pluginDir).catch((error) => {
                logger.warn(`插件目录 ${entry.name} 的清单无效，已跳过: ${error.message}`);
                return null;
            });
            if (manifest) manifests.push(manifest);
        }
    }
    return manifests;
}

/**
 * 依赖拓扑排序（服务级）
 * @param {PluginManifest[]} manifests
 * @returns {{ order: string[], missing: Array<{ id: string, needs: string[] }>, cycles: string[][] }}
 */
export function resolveDependencies(manifests) {
    const byId = new Map(manifests.map((manifest) => [manifest.id, manifest]));
    const providedBy = new Map();
    for (const manifest of manifests) {
        for (const service of manifest.provides ?? []) {
            providedBy.set(service, manifest.id);
        }
    }

    /** @type {Array<{ id: string, needs: string[] }>} */
    const missing = [];
    /** @type {Map<string, string[]>} */
    const edges = new Map();

    for (const manifest of manifests) {
        const needs = [];
        /** 本插件声明的、但无人提供的强依赖服务 */
        const lacking = [];
        // 强依赖：服务缺失记入 missing，插件会被标记失败
        for (const service of manifest.inject ?? []) {
            const provider = providedBy.get(service);
            if (!provider) {
                lacking.push(service);
                continue;
            }
            if (provider !== manifest.id) needs.push(provider);
        }
        // 一个插件只报一条
        if (lacking.length) missing.push({ id: manifest.id, needs: lacking });
        // 可选依赖：只影响启动顺序，服务缺失不报错
        for (const service of manifest.injectOptional ?? []) {
            const provider = providedBy.get(service);
            if (provider && provider !== manifest.id) needs.push(provider);
        }
        edges.set(manifest.id, [...new Set(needs)]);
    }

    /** @type {string[][]} */
    const cycles = [];
    const state = new Map();
    const order = [];

    const visit = (id, stack) => {
        const current = state.get(id);
        if (current === 'done') return;
        if (current === 'visiting') {
            const at = stack.indexOf(id);
            cycles.push([...stack.slice(at), id]);
            return;
        }
        state.set(id, 'visiting');
        for (const next of edges.get(id) ?? []) {
            if (byId.has(next)) visit(next, [...stack, id]);
        }
        state.set(id, 'done');
        order.push(id);
    };

    for (const manifest of manifests) {
        visit(manifest.id, []);
    }
    return { order, missing, cycles };
}
