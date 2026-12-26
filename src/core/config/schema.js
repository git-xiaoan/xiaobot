/**
 * 配置的纯函数层
 *
 * 合并、展开、校验、归一 —— 全部无 I/O、无状态。读盘与分层编排在 `config.js`。
 *
 * 三个阶段的数据形状（同一个 `adapters` 键在两个阶段含义不同）：
 *
 * | 阶段 | `adapters` | `accounts` |
 * | --- | --- | --- |
 * | 原始（`expand` 之前） | `adapters/<type>.yaml` 的类型默认值 | `accounts.yaml` 的实例清单 |
 * | 归一（`normalize` 之后） | 不存在，换成 `instances` | 扁平账号表，`adapterId` 指向实例名 |
 *
 * @module core/config/schema
 */

import { ConfigError } from '../../shared/errors.js';
import { PLATFORM_PATTERN, isRecord, normalizeOwners } from '../../shared/validate.js';
import { PLUGINS_DIR } from '../../shared/paths.js';
import { accountIdOf } from '../account/account.js';
import { RESERVED_CONFIG_DIRS } from './modules.js';

/** 环境变量占位符：${VAR} 或 ${VAR:-默认值} */
const ENV_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-(.*?))?\}/g;

/**
 * `kernel.log_level` 允许的取值
 *
 * `fatal` 来自 `logger.js` 的 LEVELS，`off` 由 manager 特判（静默不落盘）。
 * 写错时 log4js 会静默降级到默认级别，因此必须在这里拦住。
 */
const LOG_LEVELS = Object.freeze(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'off']);

/**
 * 适配器默认配置里禁止出现的字段
 *
 * `adapters/<type>.yaml` 只描述这类适配器怎么启动，
 * 实例与账号在 `accounts.yaml`。
 */
export const ADAPTER_DEFAULT_FORBIDDEN = Object.freeze({
    type: '适配器类型由文件名决定',
    name: '实例名写在 accounts.yaml 的 name',
    accounts: '账号写在 accounts.yaml',
    enabled: '要关掉某个实例，直接把 accounts.yaml 里那一段注释掉',
});

/** 配置来源信息的空形态：保证 `config.sources` 恒为对象 */
function emptySources() {
    return { modules: {}, adapters: {}, userFiles: [], unknownModules: [] };
}

/**
 * 递归替换字符串中的环境变量占位符
 *
 * 缺失且没写默认值时报错。
 * @param {unknown} input
 * @param {Record<string, string | undefined>} [env]
 * @returns {unknown}
 */
export function substituteEnv(input, env = process.env) {
    if (typeof input === 'string') {
        return input.replace(ENV_PATTERN, (raw, name, fallback) => {
            const value = env[name];
            if (value !== undefined) return value;
            if (fallback !== undefined) return fallback;
            throw new ConfigError(`环境变量 ${name} 未定义（出现在 ${raw}）`);
        });
    }
    if (Array.isArray(input)) return input.map((item) => substituteEnv(item, env));
    if (input && typeof input === 'object') {
        const result = {};
        for (const [key, value] of Object.entries(input)) {
            result[key] = substituteEnv(value, env);
        }
        return result;
    }
    return input;
}

/**
 * 深度合并：对象递归合并，数组与标量由 override 覆盖
 *
 * 上层的 `null` 视为「没写」：YAML 里 `plugins:` 后只留注释或留空解析出来就是 `null`，
 * 不能让它把默认层的整段配置抹掉。
 * @param {any} base
 * @param {any} override
 */
export function deepMerge(base, override) {
    if (!isRecord(base) || !isRecord(override)) return override === undefined ? base : override;
    const result = { ...base };
    for (const [key, value] of Object.entries(override)) {
        if (value === null || value === undefined) continue;
        result[key] = isRecord(value) && isRecord(base[key]) ? deepMerge(base[key], value) : value;
    }
    return result;
}

/**
 * 展开实例
 *
 * `accounts.yaml` 的每一项是一个适配器实例（`name` / `type` / 连接参数 / `accounts`），
 * 实例配置 = 类型默认值 ⊕ 实例写的字段。
 *
 * 产出 `instances`（实例名 → 完整配置，`App` 拿它建适配器）与
 * `accounts`（扁平账号表，`adapterId` 指向实例名）。校验错误随返回值一起给出。
 *
 * @param {any} config 原始配置（尚未归一）
 * @returns {{ instances: Record<string, any>, accounts: any[], errors: string[] }}
 */
export function expand(config) {
    const defaults = isRecord(config?.adapters) ? config.adapters : {};
    /** @type {Record<string, any>} */
    const instances = {};
    /** @type {any[]} */
    const accounts = [];
    /** @type {string[]} */
    const errors = [];

    const entries = Array.isArray(config?.accounts) ? config.accounts : [];
    for (const [index, entry] of entries.entries()) {
        const at = `accounts[${index}]`;
        if (!isRecord(entry)) {
            errors.push(`${at} 必须是对象`);
            continue;
        }

        const type = entry.type;
        if (typeof type !== 'string' || !type) {
            errors.push(`${at}.type 必须是非空字符串（适配器类型，如 onebot11）`);
            continue;
        }

        // 同一类型只开一个时，名字和类型重复，直接省掉
        const name = entry.name === undefined ? type : entry.name;
        if (typeof name !== 'string' || !name) {
            errors.push(`${at}.name 必须是非空字符串`);
            continue;
        }
        if (Object.hasOwn(instances, name)) {
            errors.push(`${at}.name 重复: ${name}（同一类型多开时给每个实例起不同的名字）`);
            continue;
        }
        if (!Object.hasOwn(defaults, type)) {
            errors.push(`${at}.type 缺少默认配置: ${type}（应存在 resources/config/adapters/${type}.yaml）`);
        }

        const { name: _name, accounts: list = [], ...rest } = entry;
        if (!Array.isArray(list)) {
            errors.push(`${at}.accounts 必须是列表`);
            continue;
        }
        // 省略 accounts = 自动发现该实例上的所有账号；一旦声明，就只使用声明的那些

        const instance = deepMerge(defaults[type] ?? {}, { ...rest, type, name });
        // 实例级 platform 用于归一入站事件的身份：单账号直接继承，
        // 多账号只在平台一致时继承
        if (instance.platform === undefined) {
            const platforms = new Set(
                list.filter((item) => isRecord(item) && typeof item.platform === 'string').map((item) => item.platform)
            );
            if (platforms.size === 1) instance.platform = [...platforms][0];
        }
        // 实例级 owner：该实例下的账号（含自动发现的）默认都用它当主人
        errors.push(...validateOwners(instance.owner, at));
        if (instance.owner !== undefined) instance.owner = normalizeOwners(instance.owner);
        // auto_discover 只认布尔值
        if (instance.auto_discover !== undefined && typeof instance.auto_discover !== 'boolean') {
            errors.push(`${at}.auto_discover 必须是布尔值`);
        }
        errors.push(...validateLimits(instance.limits, `${at}.limits`));
        errors.push(...validateFeatures(instance.features, `${at}.features`));
        // 单条消息字符上限：内置指令（如 /log）按它裁剪输出。
        // 平台各异，必须由适配器 yaml 自己声明，框架不兜底
        if (!(Number.isInteger(instance.message_max_chars) && instance.message_max_chars > 0)) {
            errors.push(`${at}.message_max_chars 必须是正整数（应写在 config/adapters/${type}.yaml）`);
        }
        instances[name] = instance;

        for (const [position, account] of list.entries()) {
            const where = `${at}.accounts[${position}]`;
            if (!isRecord(account)) {
                errors.push(`${where} 必须是对象`);
                continue;
            }

            const { platform, user_id: userId } = account;
            if (typeof platform !== 'string' || !PLATFORM_PATTERN.test(platform)) {
                errors.push(`${where}.platform 必填，且需符合平台名格式（当前为 ${String(platform)}）`);
                continue;
            }
            if (userId === undefined || userId === null || !String(userId).trim()) {
                errors.push(`${where}.user_id 必填`);
                continue;
            }

            errors.push(...validateOwners(account.owner, where));
            errors.push(...validateLimits(account.limits, `${where}.limits`));
            errors.push(...validateFeatures(account.features, `${where}.features`));
            accounts.push({
                // 与自动发现同一条命名规则
                id: typeof account.id === 'string' && account.id ? account.id : accountIdOf(platform, userId),
                self: { platform, user_id: String(userId) },
                adapterId: name,
                // 账号级覆盖实例级，未写的字段沿用实例级
                features: deepMerge(
                    isRecord(instance.features) ? instance.features : {},
                    isRecord(account.features) ? account.features : {}
                ),
                limits: deepMerge(
                    isRecord(instance.limits) ? instance.limits : {},
                    isRecord(account.limits) ? account.limits : {}
                ),
                // 账号自己写了 owner 就用它（包括空数组），没写才继承实例级
                owner: normalizeOwners(account.owner === undefined ? instance.owner : account.owner),
            });
        }
    }

    return { instances, accounts, errors };
}

/**
 * 收集配置错误
 *
 * 一次返回全部问题。
 * @param {any} config
 * @returns {string[]}
 */
export function collectErrors(config) {
    const errors = [];
    if (!isRecord(config)) return ['配置根节点必须是对象'];

    const kernel = config.kernel ?? {};
    if (!isRecord(kernel)) errors.push('kernel 必须是对象');

    if (isRecord(kernel) && kernel.log_level !== undefined) {
        const level = kernel.log_level;
        if (typeof level !== 'string' || !LOG_LEVELS.includes(level)) {
            errors.push(`kernel.log_level 必须是 ${LOG_LEVELS.join('|')} 之一（当前为 ${String(level)}）`);
        }
    }

    if (isRecord(kernel) && kernel.log_keep_days !== undefined) {
        const days = kernel.log_keep_days;
        if (!(Number.isInteger(days) && days > 0)) errors.push('kernel.log_keep_days 必须是正整数');
    }

    if (isRecord(kernel)) {
        // 超时类：0 或负数会让 withTimeout 变成「不限制」，必须为正
        for (const key of ['action_timeout', 'handler_timeout']) {
            if (kernel[key] !== undefined && !(Number.isFinite(kernel[key]) && kernel[key] > 0)) {
                errors.push(`kernel.${key} 必须是正数（毫秒）`);
            }
        }
        // 去重：ttl=0 表示窗口为空、max=0 表示记不住任何条目，两者都等于关掉去重
        if (kernel.dedupe !== undefined) {
            const dedupe = kernel.dedupe;
            if (!isRecord(dedupe)) {
                errors.push('kernel.dedupe 必须是对象');
            } else {
                if (dedupe.ttl !== undefined && !(Number.isFinite(dedupe.ttl) && dedupe.ttl > 0)) {
                    errors.push('kernel.dedupe.ttl 必须是正数（秒）');
                }
                if (dedupe.max !== undefined && !(Number.isInteger(dedupe.max) && dedupe.max > 0)) {
                    errors.push('kernel.dedupe.max 必须是正整数');
                }
            }
        }
        // 并发：0 表示不限制（Semaphore 的约定），负数与非法值不是
        if (kernel.concurrency !== undefined) {
            const concurrency = kernel.concurrency;
            if (!isRecord(concurrency)) {
                errors.push('kernel.concurrency 必须是对象');
            } else {
                for (const key of ['event', 'action']) {
                    const value = concurrency[key];
                    if (value !== undefined && !(Number.isInteger(value) && value >= 0)) {
                        errors.push(`kernel.concurrency.${key} 必须是非负整数（0 表示不限制）`);
                    }
                }
            }
        }
    }

    if (isRecord(kernel) && kernel.cache !== undefined) {
        const cache = kernel.cache;
        if (!isRecord(cache)) {
            errors.push('kernel.cache 必须是对象');
        } else {
            for (const key of ['max_mb', 'max_file_mb', 'timeout']) {
                if (cache[key] !== undefined && !(typeof cache[key] === 'number' && cache[key] >= 0)) {
                    errors.push(`kernel.cache.${key} 必须是非负数`);
                }
            }
            if (cache.enabled !== undefined && typeof cache.enabled !== 'boolean') {
                errors.push('kernel.cache.enabled 必须是布尔值');
            }
        }
    }

    const adapters = config.adapters ?? {};
    if (isRecord(adapters)) {
        for (const [type, defaults] of Object.entries(adapters)) {
            if (!isRecord(defaults)) {
                errors.push(`adapters.${type} 必须是对象`);
                continue;
            }
            for (const [key, hint] of Object.entries(ADAPTER_DEFAULT_FORBIDDEN)) {
                if (key in defaults) errors.push(`adapters.${type} 不应包含 ${key} 字段：${hint}`);
            }
        }
    } else {
        errors.push('adapters 必须是对象');
    }

    if (config.accounts !== undefined && !Array.isArray(config.accounts)) {
        errors.push('accounts 必须是列表（每一项是一个适配器实例）');
    }

    // 实例 → 账号的展开与逐项校验都在 expand 里做，这里只补全局唯一性
    const expanded = expand(config);
    errors.push(...expanded.errors);

    const ids = new Set();
    const selfs = new Set();
    for (const account of expanded.accounts) {
        if (ids.has(account.id)) errors.push(`账号 id 重复: ${account.id}`);
        ids.add(account.id);

        const key = `${account.self.platform}:${account.self.user_id}`;
        if (selfs.has(key)) errors.push(`账号 self 重复: ${key}`);
        selfs.add(key);
    }

    const plugin = config.plugin ?? {};
    if (!isRecord(plugin)) {
        errors.push('plugin 必须是对象');
    } else {
        const perPlugin = plugin.plugins ?? {};
        if (!isRecord(perPlugin)) {
            errors.push('plugin.plugins 必须是对象');
        } else {
            for (const [id, policy] of Object.entries(perPlugin)) {
                if (RESERVED_CONFIG_DIRS.includes(id)) {
                    errors.push(`plugin.plugins 的键不能使用保留名: ${id}`);
                    continue;
                }
                errors.push(...validatePluginSwitch(policy, `plugin.plugins.${id}`));
            }
        }
    }

    return errors;
}

/** 校验配置，失败时一次性抛出全部错误 */
export function validate(config) {
    const errors = collectErrors(config);
    if (errors.length) {
        throw new ConfigError(`配置校验失败:\n- ${errors.join('\n- ')}`);
    }
    return config;
}

/**
 * 补齐默认值
 *
 * 把 YAML 里的下划线写法归一为驼峰字段，并补上内置默认值。
 * 目录不进入配置对象。
 *
 * 信任调用方已经校验过。
 *
 * @param {any} config
 */
export function normalize(config) {
    const kernel = config.kernel ?? {};
    // 实例 = 类型默认值 ⊕ accounts.yaml 里写的字段；账号从实例里摊平
    const { instances, accounts } = expand(config);

    return {
        ...config,
        kernel: {
            logLevel: kernel.log_level ?? 'info',
            logKeepDays: kernel.log_keep_days ?? 7,
            actionTimeout: kernel.action_timeout ?? 30_000,
            handlerTimeout: kernel.handler_timeout ?? 120_000,
            concurrency: {
                event: kernel.concurrency?.event ?? 64,
                action: kernel.concurrency?.action ?? 32,
            },
            dedupe: {
                ttl: kernel.dedupe?.ttl ?? 300,
                max: kernel.dedupe?.max ?? 10_000,
            },
            // 媒体缓存：入站与出站共用，目录固定为 temp/cache
            cache: {
                enabled: kernel.cache?.enabled ?? true,
                maxMb: kernel.cache?.max_mb ?? 512,
                maxFileMb: kernel.cache?.max_file_mb ?? 64,
                timeout: kernel.cache?.timeout ?? 15_000,
            },
        },
        // 归一后 `adapters` 换成实例表
        instances,
        accounts,
        plugin: {
            // 只列写了的插件；没写的默认启用（`PluginPolicy` 兜底）
            plugins: Object.fromEntries(
                Object.entries(config.plugin?.plugins ?? {}).map(([id, policy]) => [
                    id,
                    { enabled: policy?.enabled },
                ])
            ),
            dirs: [PLUGINS_DIR], // 插件目录固定
        },
        sources: emptySources(),
    };
}

/** 限流配置支持的字段：qps（次/秒）、min_interval（毫秒） */
const LIMIT_KEYS = ['qps', 'min_interval', 'minInterval'];

/**
 * 校验限流配置
 *
 * 0 表示不启用该项限流；非数字与负数会让 `RateLimiter` 静默当成 0，必须拦住。
 * @param {unknown} limits
 * @param {string} at
 * @returns {string[]}
 */
function validateLimits(limits, at) {
    if (limits === undefined || limits === null) return [];
    if (!isRecord(limits)) return [`${at} 必须是对象`];

    const errors = [];
    for (const [key, value] of Object.entries(limits)) {
        if (!LIMIT_KEYS.includes(key)) {
            errors.push(`${at}.${key} 不是有效字段（只支持 qps / min_interval）`);
            continue;
        }
        if (!(typeof value === 'number' && value >= 0)) {
            errors.push(`${at}.${key} 必须是非负数字`);
        }
    }
    return errors;
}

/**
 * 校验平台特性开关
 *
 * 键为特性名，值必须是布尔值；写错会被当成空对象，导致插件读不到该开关。
 * @param {unknown} features
 * @param {string} at
 * @returns {string[]}
 */
function validateFeatures(features, at) {
    if (features === undefined || features === null) return [];
    if (!isRecord(features)) return [`${at} 必须是对象`];

    const errors = [];
    for (const [key, value] of Object.entries(features)) {
        if (typeof value !== 'boolean') errors.push(`${at}.${key} 必须是布尔值`);
    }
    return errors;
}

/**
 * 校验单个账号的主人名单
 *
 * 只写 user_id，不需要平台前缀。
 * @param {unknown} owner
 * @param {string} at
 * @returns {string[]}
 */
function validateOwners(owner, at) {
    if (owner === undefined || owner === null) return [];
    if (!Array.isArray(owner)) return [`${at}.owner 必须是数组`];

    const errors = [];
    for (const [index, entry] of owner.entries()) {
        if (entry === null || entry === undefined || !String(entry).trim()) {
            errors.push(`${at}.owner[${index}] 必须是非空值`);
            continue;
        }
        if (String(entry).includes(':')) {
            errors.push(`${at}.owner[${index}] 只写 user_id，不需要平台前缀（当前为 ${entry}）`);
        }
    }
    return errors;
}

/**
 * 校验单个插件的开关
 *
 * 只支持 `enabled`，其余字段直接报错，避免写了却不生效。
 * @param {any} policy
 * @param {string} at
 * @returns {string[]}
 */
function validatePluginSwitch(policy, at) {
    if (policy === undefined || policy === null) return [];
    if (!isRecord(policy)) return [`${at} 必须是对象`];

    const errors = [];
    if (policy.enabled !== undefined && typeof policy.enabled !== 'boolean') {
        errors.push(`${at}.enabled 必须是布尔值`);
    }
    for (const key of Object.keys(policy)) {
        if (key !== 'enabled') errors.push(`${at}.${key} 不是有效字段（只支持 enabled）`);
    }
    return errors;
}
