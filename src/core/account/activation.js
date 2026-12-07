/**
 * 账号上线与校验
 *
 * 「适配器上报了哪些身份」×「配置声明了哪些账号」→ 每个账号该是什么状态。
 * 纯策略：不持有连接、不感知协议，由 `App` 在正确时机调用。
 */

import { accountIdOf } from './account.js';
import { AccountStatus } from './status.js';
import { messageOf } from '../../shared/util.js';
import { isRecord, normalizeOwners } from '../../shared/validate.js';
import { logger } from '../../shared/logger/logger.js';

/**
 * 账号绑定的连接标识
 * @param {string} adapterId
 * @param {{ platform: string, user_id: string }} self
 */
export function connectionIdOf(adapterId, self) {
    return `${adapterId}-${self.platform}-${self.user_id}`;
}

export class AccountActivation {
    #accounts;
    #adapters;
    /** @type {any[]} `accounts.yaml` 展开后的扁平账号表 */
    #declared;
    #auditDelay;

    /**
     * @param {{ accounts: any, adapters: Map<string, any>, declared: any[], auditDelay?: number }} options
     *   `auditDelay` 是延迟校验的毫秒数
     */
    constructor({ accounts, adapters, declared, auditDelay = 10_000 }) {
        this.#accounts = accounts;
        this.#adapters = adapters;
        this.#declared = declared ?? [];
        this.#auditDelay = auditDelay;
    }

    /**
     * 上线：绑定连接、标记状态、校验声明
     *
     * 必须在适配器 `start()` 之后调用。
     */
    async activate() {
        /** @type {Map<string, { list: Array<{ self: any, online?: boolean }> | null, failed: boolean }>} */
        const snapshot = new Map();
        for (const [name, adapter] of this.#adapters) {
            snapshot.set(name, await this.#listDiscovered(name, adapter));
        }

        for (const account of this.#accounts.list()) {
            if (!this.#adapters.get(account.adapterId)) {
                this.#accounts.setStatus(account.id, AccountStatus.OFFLINE, '适配器不存在');
                continue;
            }
            this.#accounts.bindConnection(account.id, connectionIdOf(account.adapterId, account.self));
            // 适配器未连通：账号先标离线，重连成功后由 `reportConnected()` 自动纠正为在线
            if (this.#adapters.get(account.adapterId)?.connected === false) {
                this.#accounts.setStatus(account.id, AccountStatus.OFFLINE, '适配器未连接，等待重连');
                continue;
            }
            this.#accounts.setStatus(account.id, this.#statusOf(account, snapshot), this.#reasonOf(account, snapshot));
        }

        // 声明式账号的校验：先核一次，再等自身发现落地后核一次
        await this.audit(snapshot);
        // `unref`：这一拍只是补校验，不该拖住进程退出
        setTimeout(() => void this.audit(), this.#auditDelay).unref?.();
    }

    /**
     * 校验「配置的账号」是否真的存在
     *
     * 只对声明了 accounts 的实例生效；适配器无发现接口、查询失败或还没有结果时
     * 跳过（采用配置值）。只告警不阻止。
     *
     * @param {Map<string, { list: Array<{ self: any, online?: boolean }> | null, failed: boolean }> | null} snapshot
     *   已有的发现结果；省略时现查一次
     */
    async audit(snapshot = null) {
        for (const [name, adapter] of this.#adapters) {
            const declared = this.declaredOf(name);
            if (!declared.length) continue; // 自动模式，无需校验

            const probe = snapshot ? snapshot.get(name) : await this.#listDiscovered(name, adapter);
            if (!probe || probe.failed) {
                logger.debug(`${name} 账号查询失败，跳过账号校验（采用配置值）`);
                continue;
            }
            if (!Array.isArray(probe.list) || !probe.list.length) {
                logger.debug(`${name} 未提供已登录账号，跳过账号校验（采用配置值）`);
                continue;
            }

            const found = new Set(probe.list.map((item) => `${item.self?.platform}:${item.self?.user_id}`));
            for (const account of declared) {
                const key = `${account.self.platform}:${account.self.user_id}`;
                if (found.has(key)) continue;

                // 自身发现已完成，把乐观标成 online 的账号纠正过来
                this.#markOffline(account.id);

                logger.warn(`${name} 未发现配置的账号 ${key}，请检查是否已登录或 user_id 是否正确（不影响连接）`);
            }
        }
    }

    /**
     * 处理适配器上报的身份
     *
     * 顺序不能变：
     * 1. 已登记且属于本实例 → 复用
     * 2. 已登记但属于别的实例 → 报错拒绕
     * 3. 实例关闭了自动发现 → 不再新建
     * 4. 本实例声明了 `accounts` → 告警忽略（发现只用于校验）
     * 5. 否则注册为账号，继承实例级 owner / limits / features
     *
     * 关闭自动发现只阻止「新建」，不跳过复用与冲突检测。
     *
     * @param {string} adapterId 实例名
     * @param {{ platform: string, user_id: string }} self
     */
    discover(adapterId, self) {
        const existing = this.#accounts.getBySelf(self);
        if (existing) {
            // 同一身份不能挂在两个实例上
            if (existing.adapterId !== adapterId) {
                logger.error(
                    `${self.platform}:${self.user_id} 已由 ${existing.adapterId} 承载，` +
                        `${adapterId} 拒绝注册（同一身份不能挂在两个实例上）`
                );
                return null;
            }
            return existing;
        }

        // 显式关闭自动发现时不再新建账号
        if (this.#adapters.get(adapterId)?.config?.auto_discover === false) return null;

        // 声明了 accounts 的实例只使用自己声明的那些账号
        if (this.declaredOf(adapterId).length) {
            logger.warn(
                `${adapterId} 实现端存在未配置的账号 ${self.platform}:${self.user_id}，已忽略` +
                    `（该实例只使用 config/accounts.yaml 声明的账号）`
            );
            return null;
        }

        // 自动模式也不能绕过 multiplex
        const capabilities = this.#adapters.get(adapterId)?.capabilities;
        if (capabilities && !capabilities.multiplex) {
            const bound = this.#accounts.list({ adapterId });
            if (bound.length) {
                logger.error(
                    `${adapterId} 不支持多账号复用，拒绝注册 ${self.platform}:${self.user_id}` +
                        `（已绑定 ${bound.map((account) => account.id).join(', ')}）`
                );
                return null;
            }
        }

        const id = this.#accountIdFor(self);
        const clash = this.#accounts.get(id);
        if (clash) {
            logger.error(
                `账号 ID 冲突：${id} 已被 ${clash.adapterId} 使用，` +
                    `${adapterId} 的 ${self.platform}:${self.user_id} 未能注册；` +
                    `请在 config/accounts.yaml 里给它指定不同的 id`
            );
            return null;
        }

        try {
            // 自动发现的账号继承实例级配置
            const instance = this.#adapters.get(adapterId)?.config ?? {};
            const account = this.#accounts.register({
                id,
                self,
                adapterId,
                owner: normalizeOwners(instance.owner),
                limits: isRecord(instance.limits) ? instance.limits : {},
                features: isRecord(instance.features) ? instance.features : {},
            });
            this.#accounts.bindConnection(id, connectionIdOf(adapterId, self));
            this.#accounts.setStatus(id, AccountStatus.ONLINE, 'auto-discover');
            logger.info(`自动发现账号 ${id}（${self.platform}:${self.user_id}）`);
            return account;
        } catch (error) {
            logger.warn(`自动注册账号 ${id} 失败: ${messageOf(error)}`);
            return null;
        }
    }

    /**
     * 某实例在 accounts.yaml 里声明的账号
     *
     * 返回空数组表示该实例走自动发现。
     * @param {string} adapterId
     */
    declaredOf(adapterId) {
        return this.#declared.filter((account) => account.adapterId === adapterId);
    }

    /** 自动发现的账号 id：与声明式共用同一条规则 */
    #accountIdFor(self) {
        return accountIdOf(self.platform, self.user_id);
    }

    // ── 内部 ────────────────────────────────────────────────

    /** 单个账号的状态：不存在 / 查询失败 / 无结果 / 找到 / 未找到 */
    #statusOf(account, snapshot) {
        const probe = snapshot.get(account.adapterId) ?? { list: null, failed: false };
        if (probe.failed) return AccountStatus.DEGRADED;
        // 没有发现接口，或自身发现尚未完成：无法判断，采用配置值
        if (!Array.isArray(probe.list) || !probe.list.length) return AccountStatus.ONLINE;

        const found = this.#findIn(probe.list, account.self);
        if (!found) return AccountStatus.OFFLINE; // 能列出身份却没有这一个 → 没登录
        return found.online === false ? AccountStatus.OFFLINE : AccountStatus.ONLINE;
    }

    /** 与 `#statusOf` 配对的状态原因 */
    #reasonOf(account, snapshot) {
        const probe = snapshot.get(account.adapterId) ?? { list: null, failed: false };
        if (probe.failed) return '查询账号失败';
        if (!Array.isArray(probe.list) || !probe.list.length) return 'adapter';
        return this.#findIn(probe.list, account.self) ? 'adapter' : '未在实现端发现';
    }

    /** 身份由 platform + user_id 共同确定 */
    #findIn(list, self) {
        return list.find((item) => item.self?.platform === self.platform && item.self?.user_id === self.user_id);
    }

    #markOffline(id) {
        const live = this.#accounts.get(id);
        if (live && live.status !== AccountStatus.OFFLINE) {
            this.#accounts.setStatus(id, AccountStatus.OFFLINE, '未在实现端发现');
        }
    }

    /**
     * 向适配器要「它已经发现的身份」
     *
     * 三种结果：
     * - `{ list: null, failed: false }`：适配器返回 `null`，无从校验
     * - `{ list: [...], failed: false }`：拿到了结果（可能是空数组）
     * - `failed: true`：调用抛错，状态不可知
     *
     * @param {string} name
     * @param {any} adapter
     * @returns {Promise<{ list: Array<{ self: any, online?: boolean }> | null, failed: boolean }>}
     */
    async #listDiscovered(name, adapter) {
        try {
            const result = await adapter.listAccounts();
            // `null` / `undefined` 是基类的默认值，表示「本适配器不提供查询」
            if (result === null || result === undefined) return { list: null, failed: false };
            return { list: Array.isArray(result) ? result : [], failed: false };
        } catch (error) {
            logger.warn(`${name} 查询已登录账号失败: ${messageOf(error)}`);
            return { list: null, failed: true };
        }
    }
}
