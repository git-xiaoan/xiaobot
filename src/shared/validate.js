/**
 * 字段校验与类型判定（无状态）
 *
 * 配置层、账号层、事件层共用的同一口径：平台名格式、主人名单归一、对象类型判定。
 *
 * @module shared/validate
 */

// ── 平台名 ──────────────────────────────────────────────────

/**
 * 平台名格式
 *
 * 来自 OneBot v12 术语表：`^[a-z][\-a-z0-9]*(\.[\-a-z0-9]+)*$`
 */
export const PLATFORM_PATTERN = /^[a-z][\-a-z0-9]*(\.[\-a-z0-9]+)*$/;

/**
 * 平台名是否合法
 * @param {unknown} platform
 * @returns {boolean}
 */
export function isValidPlatform(platform) {
    return typeof platform === 'string' && PLATFORM_PATTERN.test(platform);
}

// ── 主人账号 ────────────────────────────────────────────────

/**
 * 主人账号名单归一化
 * @param {unknown} owners
 * @returns {string[]} 去空白、去重、统一为字符串
 */
export function normalizeOwners(owners) {
    if (!Array.isArray(owners)) return [];
    const list = owners
        .filter((item) => item !== null && item !== undefined && String(item).trim())
        .map((item) => String(item).trim());
    return [...new Set(list)];
}

// ── 类型判定 ──────────────────────────────────────────────

/**
 * 是否「记录型」对象：非 null、非数组
 *
 * 不排除类实例（如 `Date`）。配置项校验用这个口径。
 * @param {unknown} value
 */
export function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 是否「纯对象」：`{}` 字面量或 `Object.create(null)`
 *
 * 比 `isRecord` 严：类实例、`Date`、`Map` 都不算。事件过滤器用这个口径。
 * @param {unknown} value
 */
export function isPlainObject(value) {
    if (!isRecord(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}
