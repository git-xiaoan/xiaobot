/**
 * OneBot Connect 鉴权
 *
 * 规范要求：优先检查 `Authorization: Bearer <token>`，其次 `access_token` query 参数。
 * access_token 不做两侧空白裁剪。
 */

/**
 * 校验请求是否通过鉴权
 * @param {{ headers?: Record<string, any>, query?: URLSearchParams | Record<string, any> }} input
 * @param {string} accessToken 为空表示不鉴权
 * @returns {boolean}
 */
export function checkAuth(input, accessToken) {
    if (!accessToken) return true;

    const headers = input.headers ?? {};
    const authorization = pickHeader(headers, 'authorization');
    if (authorization !== undefined) {
        return authorization === `Bearer ${accessToken}`;
    }

    const query = input.query;
    if (query instanceof URLSearchParams) return query.get('access_token') === accessToken;
    if (query && typeof query === 'object') return query.access_token === accessToken;

    return false;
}

function pickHeader(headers, name) {
    if (typeof headers.get === 'function') {
        const value = headers.get(name);
        return value === null ? undefined : value;
    }
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === name) return value;
    }
    return undefined;
}

/**
 * 构造请求头
 * @param {string} accessToken
 * @param {string} [onebotVersion]
 * @param {string} [impl]
 */
export function authHeaders(accessToken, onebotVersion, impl) {
    const headers = {};
    if (onebotVersion) headers['X-OneBot-Version'] = onebotVersion;
    if (impl) headers['X-Impl'] = impl;
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    return headers;
}
