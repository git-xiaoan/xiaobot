/**
 * 目录批量导入
 *
 * 「一个文件一个对象」的目录（`apps/`、`mcptools/` 之类）不必在入口里
 * 逐个 import 再拼成数组：加文件、删文件都不该回到入口改清单。
 *
 * 清单与文件不一致是最常见的「模块忽然不生效」来源，而且它不报错——
 * 只是少了一条规则、一个工具，人和模型都以为它还在。
 *
 * @module sdk/load
 */

import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** 参与导入的扩展名。项目是纯 ESM；`.mjs` 一并收下，避免作者混用后缀时静默漏掉 */
const EXTENSIONS = new Set(['.js', '.mjs']);

/** 扫描时跳过的目录名：隐藏目录与依赖目录里的模块不属于「本目录的模块」 */
function skippable(name) {
    return name.startsWith('.') || name === 'node_modules';
}

/**
 * 把入参归一化为目录 URL
 * @param {string | URL} dir - 目录
 * @param {string | URL | null} base - 相对路径的解析基准
 * @returns {URL}
 */
function toDirUrl(dir, base) {
    if (dir instanceof URL) return dir;
    const text = String(dir ?? '').trim();
    if (!text) throw new TypeError('loadModules 需要目录路径');
    if (path.isAbsolute(text)) return pathToFileURL(text);
    if (!base) {
        // 不按 process.cwd() 或本文件位置兜底：两者都不是调用方想指的目录，
        // 猜错的结果是「扫了个无关目录」而不是报错，比直接拒绝难查得多
        throw new TypeError('loadModules 收到相对路径时必须给 base（通常传 import.meta.url）');
    }
    return new URL(text, base);
}

/**
 * 收集目录下的模块文件
 * @param {string} dir - 目录绝对路径
 * @param {boolean} recursive - 是否递归子目录
 * @param {string[]} out - 结果累积
 * @returns {string[]}
 */
function collect(dir, recursive, out) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (recursive && !skippable(entry.name)) collect(abs, recursive, out);
        } else if (EXTENSIONS.has(path.extname(entry.name))) {
            out.push(abs);
        }
    }
    return out;
}

/**
 * 批量导入目录下的 ESM 模块，返回各模块的 `default` 导出
 *
 * 顺序按路径字典序，只是为了确定性：文件系统返回顺序没有规范保证。
 * 真正决定执行先后的是模块自己声明的 `priority`（见规则表），与导入顺序无关。
 *
 * 缺 `default` 直接抛错而不静默跳过：目录里混进一个漏写 `export default` 的
 * 文件，静默的表现是「某个功能消失」，排查成本远高于启动时失败。
 * 目录里确实有不需要导入的文件时，用 `filter` 显式排除。
 *
 * ```js
 * const apps = await loadModules('./apps', { base: import.meta.url });
 * ```
 *
 * @param {string | URL} dir - 目录；字符串可用绝对路径，或相对 `base` 的路径
 * @param {Object} [options]
 * @param {string | URL} [options.base] - 解析相对 `dir` 的基准，通常是 `import.meta.url`
 * @param {boolean} [options.recursive=true] - 是否递归子目录
 * @param {(file: string) => boolean} [options.filter] - 返回 false 的文件跳过；参数是模块绝对路径
 * @returns {Promise<Array>} 各模块 `default` 导出的数组
 */
export async function loadModules(dir, { base = null, recursive = true, filter = null } = {}) {
    const root = fileURLToPath(toDirUrl(dir, base));
    let files;
    try {
        files = collect(root, recursive !== false, []).sort();
    } catch (error) {
        if (error.code === 'ENOENT') throw new Error(`loadModules: 目录不存在 ${root}`);
        throw error;
    }
    const picked = typeof filter === 'function' ? files.filter((file) => filter(file)) : files;
    if (picked.length === 0) {
        throw new Error(`loadModules: ${root} 下没有可导入的模块`);
    }

    return Promise.all(
        picked.map(async (file) => {
            const mod = await import(pathToFileURL(file).href);
            if (mod.default === undefined) {
                throw new Error(`loadModules: ${path.relative(root, file)} 没有 export default`);
            }
            return mod.default;
        }),
    );
}
