import { logger } from '../../shared/logger/logger.js';
import { connectionIdOf } from '../account/account.js';

/**
 * 适配器 SPI 上下文
 *
 * 适配器能用到内核的哪些能力，全在这里定义：适配器只依赖本对象，不 import 内核任何模块。
 * 配置不在这里提供（`Adapter` 基类已存为 `this.config`）。
 *
 * @param {{
 *   adapterId: string,
 *   storage: any,
 *   accounts: any,
 *   adapters: Map<string, any>,
 *   eventBus: any,
 *   discoverAccount: (self: { platform: string, user_id: string }) => any,
 * }} options
 */
export function createAdapterContext({ adapterId, storage, accounts, adapters, eventBus, discoverAccount }) {
    /** @type {Set<string>} 已告警过的 detail_type，避免刷屏 */
    const warned = new Set();

    return {
        storage: storage.namespaceOf(`adapter:${adapterId}`),
        /** 已绑定到本适配器的账号 */
        accounts: () => accounts.list({ adapterId }),
        /** 推送已归一化事件 */
        emit: async (event, meta = {}) => {
            // 适配器声明了 detailTypes 却不按声明发消息事件时告警（每个类型只告一次）
            const capabilities = adapters.get(adapterId)?.capabilities;
            const detailType = event?.detail_type;
            if (
                capabilities &&
                event?.type === 'message' &&
                typeof detailType === 'string' &&
                !capabilities.supportsDetailType(detailType) &&
                !warned.has(detailType)
            ) {
                warned.add(detailType);
                logger.warn(
                    `${adapterId} 发出了未声明的 detail_type=${detailType}（已声明：${[
                        ...capabilities.detailTypes,
                    ].join(' / ')}）`
                );
            }
            // 媒体由适配器在 `Adapter.emit()` 里落盘，这里只管上抛
            // 连接标识按事件身份生成，与账号侧同一规则；无 self 的事件退到实例默认值
            const self = event?.self;
            const connectionId =
                meta.connectionId ??
                (self?.platform && self?.user_id ? connectionIdOf(adapterId, self) : `${adapterId}-default`);
            return eventBus.publish(event, {
                adapterId,
                connectionId,
            });
        },
        /**
         * 上报账号状态
         *
         * 账号未注册时返回 `false`。
         * @returns {boolean}
         */
        reportStatus: (self, status, reason = '') => {
            const account = accounts.getBySelf(self);
            if (!account) return false;
            accounts.setStatus(account.id, status, reason);
            return true;
        },
        /**
         * 自动发现账号：适配器见到某个 self 时调用
         *
         * 声明模式下只做校验，自动模式下才落库。
         */
        discoverAccount: (self) => discoverAccount(self),
    };
}
