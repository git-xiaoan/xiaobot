/**
 * 插件生命周期状态
 *
 * resolved → loaded → started → active
 * active ⇄ paused
 * active → draining → disabled / unloaded
 * 任意阶段失败进入 failed（按退避策略重试，用尽后停在 failed）。
 */
export const PluginState = Object.freeze({
    RESOLVED: 'resolved',
    LOADED: 'loaded',
    STARTED: 'started',
    ACTIVE: 'active',
    PAUSED: 'paused',
    DRAINING: 'draining',
    UNLOADED: 'unloaded',
    DISABLED: 'disabled',
    FAILED: 'failed',
});

/**
 * 单次加载的插件实例
 *
 * `reload` 会新建实例并分配新代次，蓝绿切换靠它区分新旧两代。
 */
export class PluginInstance {
    /**
     * @param {{ manifest: any, generation: number }} options
     */
    constructor({ manifest, generation }) {
        this.manifest = manifest;
        this.generation = generation;
        /** 运行宿主：PluginHost（独占一个 worker 线程） */
        this.host = null;
        // 实例总是由 discover() 创建，创建即「已解析」
        this.state = PluginState.RESOLVED;
        this.error = null;
        /** 已自动重试次数 */
        this.retries = 0;
        /** 重试用尽，不再自动重启 */
        this.exhausted = false;
        /** 待执行的重试定时器 */
        this.retryTimer = null;
    }

    get id() {
        return this.manifest.id;
    }

    /**
     * 可安全外发的快照
     *
     * 不含 `host` / `retryTimer` 等运行时对象，也不含磁盘路径。
     * 列表、单查、动作响应共用这一份形状。
     */
    summary() {
        const manifest = this.manifest;
        return {
            id: this.id,
            name: manifest.name,
            title: manifest.title ?? '',
            titles: manifest.titles ?? [],
            version: manifest.version,
            description: manifest.description,
            author: manifest.author,
            state: this.state,
            running: this.state === PluginState.ACTIVE || this.state === PluginState.STARTED,
            paused: this.state === PluginState.PAUSED,
            generation: this.generation,
            retries: this.retries,
            provides: manifest.provides ?? [],
            inject: manifest.inject ?? [],
            error: this.error,
        };
    }
}
