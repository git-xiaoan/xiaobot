/**
 * 字段校验（无状态）
 *
 * 多个层次共用的校验规则：
 *
 * - 平台名：`core/config` 与 `event` 共用同一口径
 * - 主人名单：`core/config` 与 `core/account` 共用归一化逻辑
 *
 * 放在 `shared` 是因为配置层、账号层、事件层都要用。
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
