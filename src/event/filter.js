/**
 * 事件过滤器
 *
 * `EventBus` 订阅与规则 `rule.event` 共用这一份实现。合法写法只有两种：
 *
 * - 省略 / `null` —— 匹配全部
 * - `'message'` —— `type` 或 `detail_type` 命中即可
 * - `'message.group'` / `'message.group.normal'` —— 逐层加限定（`normal` 为默认子类型）
 *
 * 数组表示逻辑或。正则非法（规则的 `reg` 才是正则）。
 *
 * 不接受函数或对象：规则的过滤器要在内核侧跨线程匹配，自定义条件写在处理器里。
 */

/**
 * @param {unknown} filter
 * @returns {(event: any, meta?: any) => boolean}
 */
export function createMatcher(filter) {
    if (filter === undefined || filter === null) return () => true;

    if (Array.isArray(filter)) {
        const matchers = filter.map((item) => createMatcher(item));
        return (event, meta) => matchers.some((match) => match(event, meta));
    }

    if (typeof filter === 'string') {
        const text = filter.trim();
        if (!text) return () => true;
        return compilePattern(text);
    }

    throw new TypeError(`无效的事件过滤器：${describe(filter)}（只能是字符串或字符串数组）`);
}

/** 报错信息里的类型描述 */
function describe(value) {
    if (typeof value === 'function') return 'function';
    const proto = Object.getPrototypeOf(value);
    return proto?.constructor?.name ?? typeof value;
}

/**
 * 编译点号写法
 * @param {string} pattern
 */
function compilePattern(pattern) {
    const [type, detailType, subType] = pattern.split('.');

    // 单段写法：type 或 detail_type 命中即算匹配
    if (detailType === undefined) {
        return (event) => event?.type === type || event?.detail_type === type;
    }

    return (event) => {
        if (event?.type !== type) return false;
        if (event?.detail_type !== detailType) return false;
        // `normal` 是各平台默认子类型的通用写法，不参与严格比较
        if (subType && subType !== 'normal' && event?.sub_type !== subType) return false;
        return true;
    };
}
