import { ActionError, ConfigError } from '../../shared/errors.js';
import { RetCode } from '../../shared/retcode.js';
import { Account } from './account.js';
import { ALL_ACCOUNT_STATUS } from './status.js';

/**
 * 账号注册表
 *
 * 双索引：`id`（运维别名）与 `self`（规范身份）。
 * 事件与动作路由一律走 `self`，`id` 只用于配置与日志。
 */
export class AccountManager {
    /** @type {Map<string, Account>} */
    #byId = new Map();
    /** @type {Map<string, Account>} */
    #byKey = new Map();
    /**
     * 变更计数
     *
     * 订阅方（如插件宿主）靠它判断要不要重发账号快照。
     */
    #revision = 0;

    /** 当前变更计数，只增不减 */
    get revision() {
        return this.#revision;
    }

    /**
     * 注册账号
     * @param {ConstructorParameters<typeof Account>[0]} descriptor
     */
    register(descriptor) {
        if (this.#byId.has(descriptor.id)) {
            throw new ConfigError(`账号 id 重复: ${descriptor.id}`);
        }
        const account = new Account(descriptor);
        if (this.#byKey.has(account.key)) {
            throw new ConfigError(`账号 self 重复: ${account.key}`);
        }
        this.#byId.set(account.id, account);
        this.#byKey.set(account.key, account);
        this.#revision += 1;
        return account;
    }

    /** 按 id 查询 */
    get(id) {
        return this.#byId.get(id) ?? null;
    }

    /** 按 self 查询 */
    getBySelf(self) {
        if (!self) return null;
        return this.#byKey.get(Account.keyOf(self)) ?? null;
    }

    /**
     * 按 id 取账号，不存在时抛出 10102
     *
     * 动作路由入口，所以抛 `ActionError`。
     * @param {string} id
     */
    require(id) {
        const account = this.get(id);
        if (!account) throw new ActionError(`未知的机器人账号: ${id}`, RetCode.UNKNOWN_SELF);
        return account;
    }

    /** 列出账号 */
    list(filter = {}) {
        const all = [...this.#byId.values()];
        return filter.adapterId ? all.filter((account) => account.adapterId === filter.adapterId) : all;
    }

    /**
     * 更新账号状态
     *
     * 状态与 `reason` 都没变时不算变更（不推进 `revision`）。
     * @param {string} id
     * @param {string} status
     * @param {string} [reason]
     */
    setStatus(id, status, reason = '') {
        if (!ALL_ACCOUNT_STATUS.has(status)) throw new TypeError(`未知的账号状态: ${status}`);
        const account = this.require(id);
        if (account.transition(status, reason)) this.#revision += 1;
        return account;
    }

    /** 绑定连接 */
    bindConnection(id, connectionId) {
        const account = this.require(id);
        if (account.connectionId === connectionId) return account;
        account.connectionId = connectionId;
        this.#revision += 1;
        return account;
    }

    /** 清空 */
    dispose() {
        this.#byId.clear();
        this.#byKey.clear();
        this.#revision += 1;
    }
}
