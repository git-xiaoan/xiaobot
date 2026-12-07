import { isValidPlatform, normalizeOwners } from '../../shared/validate.js';
import { RateLimiter } from './rate-limit.js';
import { AccountStatus } from './status.js';

/**
 * 账号 ID 的生成规则
 *
 * 声明式（`accounts.yaml`）与自动发现两条路径用同一条规则。
 * @param {string} platform
 * @param {string | number} userId
 */
export function accountIdOf(platform, userId) {
    return `${platform}-${userId}`;
}

/**
 * 账号绑定的连接标识
 *
 * 账号注册与事件上抛共用同一条规则，两边才能对上：
 * 同一实例下不同账号各一条连接，粒度为账号。
 * @param {string} adapterId
 * @param {{ platform: string, user_id: string | number }} self
 */
export function connectionIdOf(adapterId, self) {
    return `${adapterId}-${self.platform}-${self.user_id}`;
}

/**
 * 账号
 *
 * `self` 是 OneBot v12 的规范身份，参与事件与动作路由；
 * `id` 是运维别名，仅用于配置、日志与 CLI。
 */
export class Account {
    /**
     * @param {{ id: string, self: { platform: string, user_id: string }, adapterId: string,
     *   connectionId?: string | null, features?: Record<string, any>, limits?: Record<string, any>,
     *   owner?: string[] }} descriptor
     */
    constructor(descriptor) {
        const { id, self, adapterId, connectionId = null, features = {}, limits = {}, owner = [] } = descriptor;
        if (typeof id !== 'string' || !id) throw new TypeError('账号 id 必须是非空字符串');
        if (typeof adapterId !== 'string' || !adapterId) {
            throw new TypeError(`账号 ${id} 的 adapterId 必须是非空字符串`);
        }
        if (!self || !isValidPlatform(self.platform)) throw new TypeError(`账号 ${id} 的 platform 不合法`);
        if (typeof self.user_id !== 'string' || !self.user_id)
            throw new TypeError(`账号 ${id} 的 user_id 必须是非空字符串`);

        this.id = id;
        this.self = Object.freeze({ platform: self.platform, user_id: self.user_id });
        this.adapterId = adapterId;
        this.connectionId = connectionId;
        this.features = Object.freeze({ ...features });
        this.limits = Object.freeze({ ...limits });
        /** 主人账号：能对本账号触发内核指令的人（平台由 self.platform 决定） */
        this.owners = Object.freeze(normalizeOwners(owner));
        this.#ownerSet = new Set(this.owners);
        this.limiter = new RateLimiter(limits);
        this.status = AccountStatus.REGISTERED;
        this.reason = '';
        this.updatedAt = Date.now();
    }

    /** @type {Set<string>} 主人账号查找表 */
    #ownerSet;

    /**
     * 是否为本账号的主人
     *
     * 平台由本账号的 `self.platform` 确定，配置里只写 user_id。
     * @param {string | number | null | undefined} userId
     */
    isOwner(userId) {
        if (userId === null || userId === undefined) return false;
        return this.#ownerSet.has(String(userId));
    }

    /**
     * 申请一次动作放行
     *
     * 未配置 `limits` 时是零开销的空调用。
     * @param {string} target
     */
    throttle(target) {
        return this.limiter.acquire(target);
    }

    /** 规范身份键 platform:user_id */
    get key() {
        return Account.keyOf(this.self);
    }

    /** 是否可收发 */
    get online() {
        return this.status === AccountStatus.ONLINE || this.status === AccountStatus.DEGRADED;
    }

    /**
     * 迁移状态
     * @param {string} status
     * @param {string} [reason]
     */
    transition(status, reason = '') {
        if (this.status === status && this.reason === reason) return false;
        this.status = status;
        this.reason = reason;
        this.updatedAt = Date.now();
        return true;
    }

    /** 静态身份键 */
    static keyOf(self) {
        return `${self.platform}:${self.user_id}`;
    }

    /**
     * 序列化为可输出对象
     *
     * 跨线程传的是纯数据，`online` 必须显式带上（getter 不会被 JSON 自动取到）。
     */
    toJSON() {
        return {
            id: this.id,
            self: { ...this.self },
            adapterId: this.adapterId,
            connectionId: this.connectionId,
            status: this.status,
            online: this.online,
            reason: this.reason,
            features: { ...this.features },
            limits: { ...this.limits },
            owners: [...this.owners],
            updatedAt: this.updatedAt,
        };
    }
}
