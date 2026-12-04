/**
 * 框架错误
 *
 * 除 `ShotiumError` 外，所有可预期错误都继承 `XiaobotError`，并携带 `retcode`
 * （OneBot v12 返回码）。渲染不涉及协议返回码，直接继承 `Error`。
 *
 * 一个错误类型 = 一个 class；同类错误的共同行为加在对应子类上。
 *
 * `code` 是机器可读的错误类别（`ERR_CONFIG` 等）。
 */

/** 框架错误基类 */
export class XiaobotError extends Error {
    /**
     * @param {string} message 人类可读的错误信息
     * @param {{ code?: string, retcode?: number, cause?: unknown }} [options]
     */
    constructor(message, options = {}) {
        super(message, options.cause === undefined ? undefined : { cause: options.cause });
        this.name = new.target.name;
        /** 机器可读的错误码，如 ERR_CONFIG */
        this.code = options.code ?? 'ERR_XIAOBOT';
        /** OneBot v12 返回码，null 表示不属于动作错误 */
        this.retcode = options.retcode ?? null;
    }
}

/** 配置加载或校验失败 */
export class ConfigError extends XiaobotError {
    constructor(message, options = {}) {
        super(message, { code: 'ERR_CONFIG', ...options });
    }
}

/** 动作调用失败，携带 OneBot v12 返回码 */
export class ActionError extends XiaobotError {
    constructor(message, retcode = 20002, options = {}) {
        super(message, { code: 'ERR_ACTION', retcode, ...options });
    }
}

/** 适配器实现错误 */
export class AdapterError extends XiaobotError {
    constructor(message, options = {}) {
        super(message, { code: 'ERR_ADAPTER', retcode: 20002, ...options });
    }
}

/** 插件加载、生命周期或运行时错误 */
export class PluginError extends XiaobotError {
    constructor(message, options = {}) {
        super(message, { code: 'ERR_PLUGIN', ...options });
    }
}

/** 图片渲染失败 */
export class ShotiumError extends Error {
    constructor(message, options = {}) {
        super(message, options);
        this.name = 'ShotiumError';
    }
}
