/**
 * 适配器能力声明
 *
 * 内核据此提前返回 10002 / 10005 等错误码，并把并集暴露给 get_supported_actions。
 */
export class AdapterCapabilities {
    /**
     * @param {{ actions?: string[], segments?: string[], detailTypes?: string[], multiplex?: boolean,
     *   transports?: string[], features?: Record<string, boolean> }} [options]
     */
    constructor(options = {}) {
        /** @type {Set<string>} 支持的动作，'*' 表示透传 */
        this.actions = new Set(options.actions ?? []);
        /** @type {Set<string>} 支持的消息段，'*' 表示全部 */
        this.segments = new Set(options.segments ?? []);
        /** @type {Set<string>} 支持的消息事件 detail_type（private / group / channel 等） */
        this.detailTypes = new Set(options.detailTypes ?? []);
        /** 是否支持一条连接承载多个账号 */
        this.multiplex = options.multiplex ?? false;
        /**
         * 允许的 `transport` 配置取值，默认项放第一位
         *
         * 平台原生适配器用平台自己的名字（`polling` / `gateway`），
         * OneBot 系用 OneBot Connect 的四种，见 `transport.js`。
         */
        this.transports = [...(options.transports ?? [])];
        /** 平台特性开关，如 message.edit */
        this.features = { ...(options.features ?? {}) };
    }

    /** 是否支持某动作 */
    supportsAction(action) {
        return this.actions.has('*') || this.actions.has(action);
    }

    /** 是否支持某传输方式（配置里的 transport 必须在这里面） */
    supportsTransport(transport) {
        return this.transports.includes(transport);
    }

    /**
     * 是否声明可能产生某类消息事件的 detail_type
     *
     * 声明为空时视为不限制。
     */
    supportsDetailType(detailType) {
        return this.detailTypes.size === 0 || this.detailTypes.has(detailType);
    }

    /** 序列化为可输出对象 */
    toJSON() {
        return {
            actions: [...this.actions],
            segments: [...this.segments],
            detailTypes: [...this.detailTypes],
            multiplex: this.multiplex,
            transports: [...this.transports],
            features: { ...this.features },
        };
    }
}
