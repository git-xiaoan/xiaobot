/**
 * 插件管理策略
 *
 * 来自 `config/plugin.yaml`：
 *
 * ```yaml
 * defaults:
 *   enabled: true
 * plugins:
 *   example:
 *     enabled: false
 * ```
 *
 * `defaults` 兜底，`plugins.<id>` 单独覆盖。
 */
export class PluginPolicy {
    #defaults = { enabled: true };
    /** @type {Record<string, { enabled?: boolean }>} */
    #plugins = {};

    constructor(rule = {}) {
        this.#defaults = {
            enabled: rule.defaults?.enabled ?? this.#defaults.enabled,
        };
        this.#plugins = rule.plugins ?? {};
    }

    /** 是否允许启动 */
    enabledOf(id) {
        return this.#plugins[id]?.enabled ?? this.#defaults.enabled;
    }
}
