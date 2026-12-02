import { ActionError } from '../../shared/errors.js';
import { RetCode } from '../../shared/retcode.js';

/**
 * Bot 门面
 *
 * 绑定到某个账号，把动作调用收敛为方法。
 */
export class Bot {
    /**
     * @param {{ accountId: string, dispatcher: any, accounts: any, origin?: string | null }} options
     *   `origin` 是日志归属（`Plugin` / `Command`）
     */
    constructor({ accountId, dispatcher, accounts, origin = null }) {
        this.accountId = accountId;
        this.dispatcher = dispatcher;
        this.accounts = accounts;
        this.origin = origin;
    }

    /** 账号快照 */
    get account() {
        return this.accounts?.get?.(this.accountId) ?? null;
    }

    get self() {
        return this.account?.self ?? null;
    }

    /**
     * 平台特性开关
     *
     * 适配器声明与账号配置叠加，账号配置优先。
     *
     * 主线程读适配器声明，插件（worker）侧只有账号快照里的 `features`。
     */
    get features() {
        const fromAdapter = this.capabilities?.features ?? {};
        return { ...fromAdapter, ...(this.account?.features ?? {}) };
    }

    /**
     * 适配器能力声明（仅主线程可用）
     *
     * 插件跑在 worker 里，`dispatcher` 只是 RPC 代理，拿到的是 `null`。
     */
    get capabilities() {
        return this.dispatcher?.capabilitiesOf?.(this.accountId) ?? null;
    }

    /**
     * 通用动作调用，返回原始响应
     *
     * `options.silent` 为真时不写出站日志。
     * @param {string} action
     * @param {Record<string, any>} [params]
     * @param {{ silent?: boolean }} [options]
     */
    call(action, params = {}, options = {}) {
        return this.dispatcher.call({
            accountId: this.accountId,
            action,
            params,
            origin: this.origin,
            silent: options.silent === true,
        });
    }

    /**
     * 通用动作调用，失败抛 ActionError
     * @param {string} action
     * @param {Record<string, any>} [params]
     */
    async callOrThrow(action, params = {}) {
        const response = await this.call(action, params);
        if (response.status !== 'ok') {
            throw new ActionError(response.message || `动作 ${action} 失败`, response.retcode);
        }
        return response.data;
    }

    /**
     * 发送消息
     *
     * `options` 透传给动作调用，`silent` 时不写出站日志。
     * @param {{ detail_type: string, user_id?: string, group_id?: string, guild_id?: string, channel_id?: string }} target
     * @param {any} message
     * @param {{ silent?: boolean }} [options]
     */
    send(target, message, options = {}) {
        return this.call('send_message', { ...target, message }, options);
    }

    /**
     * 发送私聊
     * @param {string|number} userId
     * @param {any} message
     * @param {{ silent?: boolean }} [options]
     */
    sendPrivate(userId, message, options = {}) {
        return this.send({ detail_type: 'private', user_id: String(userId) }, message, options);
    }

    /**
     * 发送群聊
     * @param {string|number} groupId
     * @param {any} message
     * @param {{ silent?: boolean }} [options]
     */
    sendGroup(groupId, message, options = {}) {
        return this.send({ detail_type: 'group', group_id: String(groupId) }, message, options);
    }

    /**
     * 发送频道消息
     * @param {string|number|null} guildId - 无 guild 概念时传 null
     * @param {string|number} channelId
     * @param {any} message
     * @param {{ silent?: boolean }} [options]
     */
    sendChannel(guildId, channelId, message, options = {}) {
        const target = { detail_type: 'channel', channel_id: String(channelId) };
        if (guildId) target.guild_id = String(guildId);
        return this.send(target, message, options);
    }

    /** 撤回消息 */
    deleteMessage(messageId) {
        return this.call('delete_message', { message_id: String(messageId) });
    }

    /** 获取自身信息 */
    getSelfInfo() {
        return this.callOrThrow('get_self_info');
    }

    /** 获取用户信息 */
    getUserInfo(userId) {
        return this.callOrThrow('get_user_info', { user_id: String(userId) });
    }

    /** 获取群列表 */
    getGroupList() {
        return this.callOrThrow('get_group_list');
    }

    /** 获取群成员列表 */
    getGroupMemberList(groupId) {
        return this.callOrThrow('get_group_member_list', { group_id: String(groupId) });
    }

    /** 获取好友列表 */
    getFriendList() {
        return this.callOrThrow('get_friend_list');
    }

    /**
     * 调用扩展动作；未声明 '*' 的适配器会返回 10002
     *
     * 只拦「不带 `prefix.` 的名字」，报错信息才看得懂。
     * @param {string} action
     * @param {Record<string, any>} [params]
     */
    callExtension(action, params = {}) {
        if (!action.includes('.')) {
            throw new ActionError('扩展动作名需要 `<prefix>.<action>` 形式', RetCode.BAD_REQUEST);
        }
        return this.call(action, params);
    }
}
