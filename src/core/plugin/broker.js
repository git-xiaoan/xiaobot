import { PluginError } from '../../shared/errors.js';

/**
 * 跨插件服务注册表
 *
 * 服务实现留在提供者的线程里，这里只保留「服务名 → 提供者宿主 + 方法名」。
 * 调用时路由到提供者宿主，由它在本地分派。
 *
 * 宿主释放时由它自己调用 `unregisterOwner`。
 */
export class ServiceBroker {
    /** @type {Map<string, { host: any, pluginId: string, methods: string[] }>} */
    #services = new Map();
    #invoke;

    /**
     * @param {(name: string, method: string, args: any[]) => Promise<any>} invoke
     *   实际发起调用
     */
    constructor(invoke) {
        this.#invoke = invoke;
    }

    register(host, name, methods) {
        const existing = this.#services.get(name);
        // 蓝绿重载期间新旧两代同时在线：同一插件的新代次直接接管
        if (existing && existing.host !== host && existing.pluginId !== host.pluginId) {
            throw new PluginError(
                `插件服务 ${name} 已由 ${existing.pluginId} 提供，${host.pluginId} 不能重复注册`,
                { code: 'ERR_SERVICE_CONFLICT' }
            );
        }
        this.#services.set(name, { host, pluginId: host.pluginId, methods: [...new Set(methods)] });
    }

    unregister(host, name) {
        if (this.#services.get(name)?.host === host) this.#services.delete(name);
    }

    /** 宿主释放时清掉它提供的全部服务 */
    unregisterOwner(host) {
        for (const [name, record] of [...this.#services]) {
            if (record.host === host) this.#services.delete(name);
        }
    }

    /** 查询服务是否存在及其方法名 */
    resolve(name) {
        const record = this.#services.get(name);
        return record ? { pluginId: record.pluginId, methods: [...record.methods] } : null;
    }

    call(name, method, args) {
        return this.#invoke(name, method, args);
    }
}
