/**
 * 写入前的可存储性校验
 *
 * JSON 的规则与插件预期经常对不上：`undefined` 被丢掉、`NaN` / `Infinity` 变 `null`、
 * 函数与 `Symbol` 直接消失、循环引用直接抛错。这些都会让写入失败或数据莫名不见，
 * 排查成本极高。所以在落盘前整体校验一次，有问题直接拒绝，并把出错路径写进消息里。
 *
 * @module runtime/storage/validate
 */

/**
 * 校验值能被 JSON 原样存回
 *
 * @param {any} value
 * @param {string} key 出错信息里展示的数据名
 * @param {string} [path] 出错字段路径（递归时层层拼接）
 * @param {Set<any>} [seen] 递归路径上的对象，用于检测循环引用
 */
export function assertStorable(value, key, path = '', seen = new Set()) {
    const at = path ? `${key} → ${path}` : key;

    if (value === undefined) {
        throw new TypeError(`不能存储 undefined（${at}）：JSON 会丢掉它`);
    }
    if (typeof value === 'function' || typeof value === 'symbol') {
        throw new TypeError(`不能存储 ${typeof value}（${at}）`);
    }
    if (typeof value === 'bigint') {
        throw new TypeError(`不能存储 bigint（${at}）：JSON.stringify 无法处理，请先转成字符串或数字`);
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
        throw new TypeError(`不能存储 ${String(value)}（${at}）：JSON 会把它变成 null`);
    }
    if (value === null || typeof value !== 'object') return;

    // 这些对象的 JSON 表示都是 `{}`（Map/Set 变成空对象、RegExp/Error 只留下自有可枚举属性），
    // 存进去等于丢数据。
    if (value instanceof Map || value instanceof Set || value instanceof RegExp || value instanceof Error) {
        throw new TypeError(`不能存储 ${value.constructor.name}（${at}）：JSON 会把它变成空对象`);
    }
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
        throw new TypeError(`不能存储二进制数据（${at}）：请转成 base64 字符串再存`);
    }
    if (value instanceof Date) {
        throw new TypeError(`不能存储 Date（${at}）：请先 toISOString() 存字符串`);
    }

    if (seen.has(value)) {
        throw new TypeError(`存在循环引用（${at}）`);
    }
    seen.add(value);
    try {
        if (Array.isArray(value)) {
            // 用下标遍历而不是 forEach：稀疏数组的空位（`[1,,3]`）会被 forEach 跳过，
            // JSON 却把它变成 `null`，同样是静默变化。
            for (let index = 0; index < value.length; index += 1) {
                assertStorable(value[index], key, `${path}[${index}]`, seen);
            }
            return;
        }
        for (const [name, item] of Object.entries(value)) {
            assertStorable(item, key, path ? `${path}.${name}` : name, seen);
        }
    } finally {
        // 同一对象在兄弟位置重复出现是合法的（不是环），所以离开时移除
        seen.delete(value);
    }
}
