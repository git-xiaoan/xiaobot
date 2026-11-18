import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 测试用临时目录
 *
 * 分两种：
 *
 * - `makeTempDir()`：系统临时目录，适用于**不需要解析 `xiaobot/sdk`**的测试。
 * - `makePluginTempDir()`：项目 `temp/tests/` 下，**插件测试必须用它**。
 *   插件源码要 `import { Plugin } from 'xiaobot/sdk'`，靠项目内
 *   `node_modules/xiaobot` 软链解析；Node 沿父目录逐级查找，
 *   `temp/tests/x/` 向上两级就是项目根，能解析到。
 *   产物也落在被 gitignore 的 `temp/` 里，不污染项目根目录。
 *
 * 清理归调用方：每个测试在 `t.after` / `test.after` 里自己 `rm(dir)`。
 * 这里不维护全局登记表 —— 登记了却没人调用清理，只会变成只增不减的列表。
 */

/** 项目根（本文件位于 `<root>/test/helpers/`，向上两级） */
const ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));

/** 插件测试的产物目录（`temp/` 已被 gitignore，可随时清空） */
export const PLUGIN_TEMP_ROOT = path.join(ROOT, 'temp', 'tests');

/**
 * 在系统临时目录下创建临时目录
 *
 * 只适用于**不需要解析 `xiaobot/sdk`**的测试。
 * @param {string} prefix 便于辨认来源
 * @param {{ parent?: string }} [options] 覆盖父目录（一般不用）
 */
export async function makeTempDir(prefix = 'xiaobot-test-', options = {}) {
    const base = options.parent ?? tmpdir();
    return mkdtemp(path.join(base, prefix));
}

/**
 * 为插件测试创建临时目录（放在项目 `temp/tests/` 下）
 *
 * 插件包放这里，`import 'xiaobot/sdk'` 能沿父目录链解析到项目根的
 * `node_modules/xiaobot`，同时产物不落到项目根。
 * @param {string} prefix
 */
export async function makePluginTempDir(prefix = 'plugin-') {
    await mkdir(PLUGIN_TEMP_ROOT, { recursive: true });
    return mkdtemp(path.join(PLUGIN_TEMP_ROOT, prefix));
}
