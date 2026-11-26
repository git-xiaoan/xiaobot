/**
 * 插件管理策略（来自 `config/plugin.yaml`）
 *
 * `defaults.enabled` 兜底，`plugins.<id>.enabled` 单独覆盖。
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
