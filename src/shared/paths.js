import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 全局路径
 *
 * 硬编码常量，直接 import 使用：
 *
 * ```js
 * import { DATA_DIR, LOGS_DIR } from '../shared/paths.js';
 * ```
 *
 * 不可配置覆盖；需要换位置时用挂载点或软链接。
 *
 * | 常量 | 位置 | 用途 |
 * | --- | --- | --- |
 * | `ROOT` | 项目根 | 所有路径的基准 |
 * | `DEFAULTS_DIR` | `<root>/resources/config/` | 默认配置层 |
 * | `CONFIG_DIR` | `<root>/config/` | 用户配置层；插件数据在 `<此目录>/<插件ID>/` |
 * | `DATA_DIR` | `<root>/data/` | 存储、账号状态 |
 * | `LOGS_DIR` | `<root>/data/logs/` | 日志 |
 * | `TEMP_DIR` | `<root>/temp/` | 上传中转、调试产物，可随时清空 |
 * | `CACHE_DIR` | `<root>/temp/cache/` | 入站媒体缓存（按大小自动修剪） |
 * | `PLUGINS_DIR` | `<root>/plugins/` | 插件包目录 |
 * | `PACKAGE_FILE` | `<root>/package.json` | 读版本号 |
 */

/** 项目根目录（本文件位于 `src/shared/paths.js`，向上两级） */
export const ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));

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
