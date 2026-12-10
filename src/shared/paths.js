import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 全局路径
 *
 * 硬编码常量，不可配置覆盖（需要换位置时用挂载点或软链接）。
 * 全部以 `ROOT` 为基准：`resources/config/` 默认配置层、`config/` 用户层与插件数据、
 * `data/` 存储与日志、`temp/` 中转与媒体缓存、`plugins/` 插件包。
 */

/**
 * 项目根目录（本文件位于 `src/shared/paths.js`，向上两级）
 *
 * 用 `realpathSync.native`：`d:` 与 `D:` 会生成两个不同 URL，
 * 同一文件被加载成两份模块，各持一份模块级状态。
 */
export const ROOT = fs.realpathSync.native(path.resolve(fileURLToPath(new URL('../../', import.meta.url))));

/** 默认配置层 */
export const DEFAULTS_DIR = path.join(ROOT, 'resources', 'config');

/** 用户配置层 */
export const CONFIG_DIR = path.join(ROOT, 'config');

/** 运行数据：存储、账号状态 */
export const DATA_DIR = path.join(ROOT, 'data');

/** 日志目录 */
export const LOGS_DIR = path.join(ROOT, 'data', 'logs');

/** 缓存与临时产物，可随时清空 */
export const TEMP_DIR = path.join(ROOT, 'temp');

/** 入站媒体缓存：内容哈希命名，按总大小自动修剪 */
export const CACHE_DIR = path.join(TEMP_DIR, 'cache');

/** 插件包存放处 */
export const PLUGINS_DIR = path.join(ROOT, 'plugins');

/** package.json，读版本号用 */
export const PACKAGE_FILE = path.join(ROOT, 'package.json');

/**
 * 同一组路径的对象形态（小驼峰）
 *
 * 与上面的常量一一对应，供 `ctx.paths` 与 SDK 的 `paths` 导出使用。
 * 冻结后不可改。
 */
export const PATHS = Object.freeze({
    root: ROOT,
    defaultsDir: DEFAULTS_DIR,
    configDir: CONFIG_DIR,
    dataDir: DATA_DIR,
    logsDir: LOGS_DIR,
    tempDir: TEMP_DIR,
    cacheDir: CACHE_DIR,
    pluginsDir: PLUGINS_DIR,
    packageFile: PACKAGE_FILE,
});
