/**
 * 事件过滤器
 *
 * `EventBus` 的订阅、插件 `ctx.on`、插件规则 `rule.event` 都用它编译。
 *
 * 支持五种写法：
 *
 * | 写法 | 说明 |
 * | --- | --- |
 * | 省略 / `null` | 匹配全部事件 |
 * | `'message'` | 单段：`type` 或 `detail_type` 命中即可 |
 * | `'message.group'` | `type` + `detail_type` |
 * | `'message.group.normal'` | 再加 `sub_type`，其中 `normal` 视为默认子类型，不做严格比较 |
 * | `{ type, detail_type, platform }` | 对象浅匹配，`platform` 自动取 `event.self.platform` |
 * | `(event, meta) => boolean` | 自定义谓词 |
 *
 * 数组表示逻辑或。正则不是合法过滤器（规则的 `reg` 才是正则）。
 */

/**
 * @param {unknown} filter
 * @returns {(event: any, meta?: any) => boolean}
 */
export function createMatcher(filter) {
    if (filter === undefined || filter === null) return () => true;
    if (typeof filter === 'function') return filter;

    if (Array.isArray(filter)) {
        const matchers = filter.map((item) => createMatcher(item));
        return (event, meta) => matchers.some((match) => match(event, meta));
    }

    if (typeof filter === 'string') {
        const text = filter.trim();
        if (!text) return () => true;
        return compilePattern(text);
    }

    if (typeof filter === 'object') {
        // 只接受普通对象；其它内建实例按对象处理会得到空条件 → 匹配全部
        if (!isPlainObject(filter)) {
            throw new TypeError(`无效的事件过滤器：${describe(filter)}`);
        }
        const entries = Object.entries(filter);
        return (event) => {
            for (const [key, expected] of entries) {
                const actual = key === 'platform' ? event?.self?.platform : event?.[key];
                if (actual !== expected) return false;
            }
            return true;
        };
    }

    throw new TypeError(`无效的事件过滤器：${describe(filter)}`);
}

/** 普通对象（排除 null、数组与内建实例） */
function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/** 报错信息里的类型描述 */
function describe(value) {
    if (typeof value === 'function') return 'function';
    if (value === null) return 'null';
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
