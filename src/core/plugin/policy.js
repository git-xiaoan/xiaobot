/**
 * 插件启用开关（来自 `config/plugin.yaml` 的 `plugins` 映射）
 *
 * 默认值硬编码为启用：只有显式写了 `enabled: false` 的插件才停用。
 */
export class PluginPolicy {
    /** @type {Record<string, { enabled?: boolean }>} */
    #plugins = {};

    constructor(rule = {}) {
        this.#plugins = rule.plugins ?? {};
    }

    /** 是否允许启动 */
    enabledOf(id) {
        return this.#plugins[id]?.enabled !== false;
    }
}
