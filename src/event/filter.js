/**
 * 事件过滤器
 *
 * 规则 `rule.event` 使用的匹配器。合法写法：
 *
 * - 省略 / `null` / 空串 —— 匹配全部
 * - `'message'` —— `type` 或 `detail_type` 命中即可
 * - `'message.group'` / `'message.group.normal'` —— 逐层加限定（`normal` 为默认子类型）
 *
 * 最多三段，且每段不能为空；写错在注册时直接报错，不静默失效。
 * 数组表示逻辑或。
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
 *
 * 段数超过三段、出现空段或段内含空白时直接报错：这类拼写错误会让规则永不命中，
 * 静默接受只会把问题推到运行时。点号两侧的空格会被忽略。
 * @param {string} pattern
 */
function compilePattern(pattern) {
    // 容忍 `message . group` 这类写法，但段内空格（`message group`）视为拼错
    const parts = pattern.split('.').map((part) => part.trim());
    if (parts.length > 3) {
        throw new TypeError(`无效的事件过滤器：${pattern}（最多三段，如 message.group.normal）`);
    }
    if (parts.some((part) => !part)) {
        throw new TypeError(`无效的事件过滤器：${pattern}（点号之间不能为空，如 message.group）`);
    }
    if (parts.some((part) => /\s/.test(part))) {
        throw new TypeError(`无效的事件过滤器：${pattern}（段内不能有空格）`);
    }

    const [type, detailType, subType] = parts;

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
