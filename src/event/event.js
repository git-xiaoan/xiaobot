import { extractText, toAltMessage } from '../shared/message/message.js';
import { RetCode } from '../shared/retcode.js';
import { logger } from '../shared/logger/logger.js';
import { Session } from './session.js';

/**
 * 事件对象
 *
 * 一条适配器产出的 v12 事件的包装：把 `event.*` 的字段平铺成属性，
 * 并绑定好「用哪个账号回」的 bot 与「回到哪里」的 replyTarget。
 *
 * 生命周期等于一次插件调用，不持有跨事件状态。
 */
export class Event {
    #session;

    /**
     * @param {{ event: any, meta?: any, bot: any, account?: any }} options
     */
    constructor({ event, meta = {}, bot, account = null }) {
        /** 原始 v12 事件，字段未在下面开访问器时可直接读 */
        this.raw = event;
        this.meta = meta;
        this.bot = bot;
        this.account = account;
        this.#session = undefined;
    }

    /**
     * 本次事件所属的会话
     *
     * `key` 是跨平台唯一的会话标识（`group-qq-123` 这类），可直接做存储键与文件名；
     * 已经绑好本次事件的发送账号，`session.send()` 不会再找号。
     * 事件不属于任何会话（如元事件）时为 `null`。
     *
     * @type {Session | null}
     */
    get session() {
        if (this.#session === undefined) {
            const descriptor = Session.parse(Session.keyOf(this.raw));
            this.#session = descriptor
                ? new Session(descriptor, { bot: this.bot, accountId: this.account?.id ?? null })
                : null;
        }
        return this.#session;
    }

    get id() {
        return this.raw.id;
    }

    get time() {
        return this.raw.time;
    }

    get type() {
        return this.raw.type;
    }

    get detailType() {
        return this.raw.detail_type;
    }

    get subType() {
        return this.raw.sub_type ?? '';
    }

    get self() {
        return this.raw.self ?? this.account?.self ?? null;
    }

    get userId() {
        return this.raw.user_id ?? null;
    }

    /**
     * 发送者是否为「收到这条消息的机器人账号」的主人
     *
     * 主人名单跟着账号走（`config/accounts.yaml` 的 `owner`）：A、B 两个账号
     * 各有各的名单，互不影响。判定口径与内核指令一致。
     *
     * `account` 两种形态：内核指令传真实 `Account`（带 `isOwner()`），插件线程
     * 传 `toJSON()` 快照（只有 `owners` 数组），因此两条路径都要判。
     *
     * @param {string | number | null} [userId] 缺省取本条事件的发送者
     * @returns {boolean}
     */
    isOwner(userId = this.userId) {
        if (userId === null || userId === undefined) return false;
        const account = this.account;
        if (typeof account?.isOwner === 'function') return account.isOwner(userId) === true;
        const owners = Array.isArray(account?.owners) ? account.owners : [];
        const id = String(userId);
        return id !== '' && owners.some((owner) => String(owner) === id);
    }

    /**
     * 本事件用户的私聊会话标识（`private-<平台>-<用户ID>`）
     *
     * 等价于 `Session.privateOf(e.self.platform, e.userId)`。
     * 「把这个人存成私聊会话键」时直接用，不必自己取平台再拼。
     * 平台或用户 ID 不合规范（缺字段、含分隔符等）时返回 `null`。
     * @returns {string|null}
     */
    get privateKey() {
        return Session.privateOf(this.self?.platform, this.userId);
    }

    get groupId() {
        return this.raw.group_id ?? null;
    }

    get channelId() {
        return this.raw.channel_id ?? null;
    }

    get guildId() {
        return this.raw.guild_id ?? null;
    }

    get messageId() {
        return this.raw.message_id ?? null;
    }

    /** 消息段数组 */
    get message() {
        return this.raw.message ?? [];
    }

    /**
     * 纯文本内容
     *
     * 取**全部** text 段拼起来，而不是只有第一段：
     * 一条消息可能因为 @、图片等被拆成多段文本，只取首段会让规则匹配失配。
     */
    get text() {
        return extractText(this.message);
    }

    /** 纯文本别名 */
    get msg() {
        return this.text;
    }

    /** 替代表示 */
    get alt() {
        return this.raw.alt_message ?? toAltMessage(this.message);
    }

    /**
     * 是否 @ 了机器人
     *
     * `mention_all` 也算：@全体确实会通知到机器人。插件若只想响应「点名」，
     * 需要自己看 `e.message` 里的段类型。
     *
     * 两端都转字符串再比：消息段来自适配器，`user_id` 可能是数字；
     * 类型不匹配会导致「@了机器人却没反应」，且没有任何报错。
     */
    get isMentioned() {
        const selfId = this.self?.user_id;
        if (!selfId) return false;
        const target = String(selfId);
        return this.message.some(
            (segment) =>
                (segment.type === 'mention' && String(segment.data?.user_id ?? '') === target) ||
                segment.type === 'mention_all'
        );
    }

    /**
     * 是否为私聊
     *
     * 判定基于「有没有群/频道 ID」而不是 `detail_type` ——
     * 通知类事件（如 `notice.group_member_increase`）的 `detail_type`
     * 不是 `group`，但它确实属于某个群，回复时也应回到群里。
     */
    get isPrivate() {
        return !this.groupId && !this.channelId;
    }

    /** 是否属于群聊（含群通知等事件） */
    get isGroup() {
        return Boolean(this.groupId);
    }

    /** 是否属于频道（含频道通知等事件） */
    get isChannel() {
        return Boolean(this.channelId);
    }

    /**
     * 回复目标：按实际存在的会话 ID 决定，而非事件类型
     *
     * 三者都没有时返回 `null`（这种事件无法回复）。
     * @returns {{ detail_type: string } | null}
     */
    get replyTarget() {
        if (this.groupId) return { detail_type: 'group', group_id: this.groupId };
        if (this.channelId) {
            return { detail_type: 'channel', guild_id: this.guildId, channel_id: this.channelId };
        }
        if (this.userId) return { detail_type: 'private', user_id: this.userId };
        return null;
    }

    /**
     * 回复到当前会话
     *
     * 不抛错（失败返回 `{status:'failed'}`），但会打一条 warn。
     * `silent` 为真时不写出站日志，供 `/log` 这类「输出就是日志」的回复使用。
     * @param {any} message
     * @param {{ quote?: boolean, silent?: boolean }} [options]
     */
    async reply(message, options = {}) {
        const target = this.replyTarget;
        if (!target) {
            logger.warn(`事件 ${this.id ?? '?'} 没有可回复的会话标识，已忽略`);
            return { status: 'failed', retcode: RetCode.BAD_REQUEST, data: null, message: '事件缺少可回复的会话标识' };
        }

        const payload =
            options.quote && this.messageId
                ? [{ type: 'reply', data: { message_id: this.messageId } }, ...toArray(message)]
                : message;
        const response = await this.bot.send(target, payload, { silent: options.silent });
        if (response?.status === 'failed') {
            logger.warn(`回复失败（${target.detail_type}）: ${response.message || response.retcode}`);
        }
        return response;
    }

    /**
     * 指定目标发送
     *
     * `options.silent` 为真时不写出站日志，与 `reply` 一致。
     * @param {{ detail_type: string, user_id?: string, group_id?: string, guild_id?: string, channel_id?: string }} target
     * @param {any} message
     * @param {{ silent?: boolean }} [options]
     */
    send(target, message, options = {}) {
        return this.bot.send(target, message, options);
    }

    /**
     * 私聊发送
     * @param {string|number} userId
     * @param {any} message
     * @param {{ silent?: boolean }} [options]
     */
    sendPrivate(userId, message, options = {}) {
        return this.bot.sendPrivate(userId, message, options);
    }

    /**
     * 群聊发送
     * @param {string|number} groupId
     * @param {any} message
     * @param {{ silent?: boolean }} [options]
     */
    sendGroup(groupId, message, options = {}) {
        return this.bot.sendGroup(groupId, message, options);
    }

    /** 撤回指定消息 */
    recall(messageId = this.messageId) {
        if (!messageId) return Promise.resolve(null);
        return this.bot.deleteMessage(messageId);
    }

    /** 获取用户信息 */
    getUser(userId) {
        return this.bot.getUserInfo(userId);
    }

    /** 获取群信息 */
    getGroup(groupId) {
        return this.bot.callOrThrow('get_group_info', { group_id: String(groupId) });
    }

    /** 获取群成员信息 */
    getGroupMember(groupId, userId) {
        return this.bot.callOrThrow('get_group_member_info', {
            group_id: String(groupId),
            user_id: String(userId),
        });
    }
}

/** 单条消息归一化为数组，供 reply 拼接引用段使用 */
function toArray(message) {
    if (Array.isArray(message)) return message;
    if (typeof message === 'string') return [{ type: 'text', data: { text: message } }];
    return [message];
}
