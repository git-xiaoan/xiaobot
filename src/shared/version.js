import { readFileSync } from 'node:fs';
import { ConfigError } from './errors.js';
import { PACKAGE_FILE } from './paths.js';

/**
 * 从 package.json 读版本号
 *
 * 读盘失败时包一层 `ConfigError`。
 */
function readVersion() {
    try {
        return JSON.parse(readFileSync(PACKAGE_FILE, 'utf8')).version;
    } catch (error) {
        throw new ConfigError(`无法从 ${PACKAGE_FILE} 读取版本号`, { cause: error });
    }
}

/** 框架版本 */
export const VERSION = readVersion();

/** OneBot 实现名称，格式需满足 [a-z][\-a-z0-9]*(\.[\-a-z0-9]+)* */
export const IMPL = 'xiaobot';

/** 支持的 OneBot 标准版本 */
export const ONEBOT_VERSION = '12';
