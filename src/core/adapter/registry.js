import { ConfigError } from '../../shared/errors.js';

/**
 * 适配器注册表
 *
 * 官方与第三方适配器使用同一注册契约：`register(type, factory)`，
 * 配置里通过 `accounts.yaml` 的 `type` 引用。
 */
export class AdapterRegistry {
    /** @type {Map<string, (options: any) => import('./adapter.js').Adapter>} */
    #factories = new Map();

    /**
     * 注册适配器工厂
     * @param {string} type
     * @param {((options: any) => any) | { create: (options: any) => any }} factory
     */
    register(type, factory) {
        if (typeof type !== 'string' || !type) throw new TypeError('适配器 type 必须是非空字符串');
        const create = typeof factory === 'function' ? factory : factory?.create;
        if (typeof create !== 'function') throw new TypeError(`适配器 ${type} 需要提供 create 方法`);
        if (this.#factories.has(type)) throw new ConfigError(`适配器 type 重复注册: ${type}`);
        this.#factories.set(type, create);
        return this;
    }

    /** 取工厂，不存在时抛错（配置里写了未注册的 type） */
    require(type) {
        const create = this.#factories.get(type);
        if (!create) throw new ConfigError(`未知的适配器类型: ${type}`);
        return create;
    }

    /**
     * 创建适配器实例
     * @param {string} type
     * @param {{ id: string, config?: Record<string, any>, context: any }} options
     */
    create(type, options) {
        return this.require(type)(options);
    }
}
