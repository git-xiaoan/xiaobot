/**
 * 会话标识
 *
 * 一条事件属于哪个会话，由 `平台 + 会话类型 + 原生 ID` 共同决定：
 * 不同平台的同号群、同平台的群与好友都可能重名，只有三者合起来才唯一。
 *
 * key 形如（字符集只有字母数字 `-` `_`，可直接当文件名）：
 *   group-<platform>-<group_id>
 *   channel-<platform>-<guild_id>_<channel_id>
 *   private-<platform>-<user_id>
 *
 * key 不含机器人身份：同一个群里有两个机器人时算同一个会话，
 * 避免同一条消息被两套上下文各回一次。
 */

/**
 * 平台名：小写字母开头，只含小写字母与数字
 *
 * 比 `isValidPlatform` 更严：`-` 是 key 的分隔符，平台名含 `-` 就无法无歧义解析。
 * 因此这类平台名不会产出会话（`null`），而不是换一种拼法。
 */
const PLATFORM_PATTERN = /^[a-z][a-z0-9]*$/;

/** 原生 ID：要能直接当文件名（不含路径分隔符、Windows 保留字符、空白，且不以 `.` 打头） */
const NATIVE_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;

/** 频道两段：用 `_` 分隔，因此各自不许含 `_`，也不许以 `.` 打头 */
const CHANNEL_PART_PATTERN = /^[A-Za-z0-9-][A-Za-z0-9.-]*$/;

/** key 拆解：scope + platform + 原生标识 */
const KEY_PATTERN = /^(group|channel|private)-([a-z][a-z0-9]*)-(.+)$/;

/**
 * 会话
 *
 * 一次会话调用的门面：带上定位信息与发送账号。
 * `bot` 为 null 表示没有匹配的账号 —— 不做任何回退，调用方自己决定跳过还是报错。
 *
 * 标识的推导/解析/构造是 `Session` 的静态方法：它们只关心格式，与实例无关。
 */
export class Session {
    /**
     * @param {{ key: string, scope: string, platform: string, id: string, guildId: string|null }} descriptor
     * @param {{ bot?: any, accountId?: string|null }} [binding]
     */
    constructor(descriptor, { bot = null, accountId = null } = {}) {
        this.key = descriptor.key;
        this.scope = descriptor.scope;
        this.platform = descriptor.platform;
        this.id = descriptor.id;
        this.guildId = descriptor.guildId;
        /** 发送账号 ID；没有匹配账号时为 null */
        this.accountId = accountId;
        /** 绑定到该账号的 Bot；没有匹配账号时为 null */
        this.bot = bot;
    }

    // ── 标识 ────────────────────────────────────────────────

    /**
     * 从 OneBot v12 事件推导会话标识
     *
     * 只看原生字段；平台名或原生 ID 不合规范时返回 null，不做静默改写。
     * @param {any} event
     * @returns {string|null}
     */
    static keyOf(event) {
        const platform = String(event?.self?.platform ?? '');
        if (!PLATFORM_PATTERN.test(platform)) return null;

        if (event?.group_id) {
            const id = String(event.group_id);
            return NATIVE_PATTERN.test(id) ? `group-${platform}-${id}` : null;
        }

        if (event?.channel_id) {
            // guild 与 channel 都要：频道号不保证跨服务器唯一，且缺 guild 时格式无法闭合
            const guild = String(event.guild_id ?? '');
            const channel = String(event.channel_id);
            if (!CHANNEL_PART_PATTERN.test(guild) || !CHANNEL_PART_PATTERN.test(channel)) return null;
            return `channel-${platform}-${guild}_${channel}`;
        }

        if (event?.user_id) {
            const id = String(event.user_id);
            return NATIVE_PATTERN.test(id) ? `private-${platform}-${id}` : null;
        }
        return null;
    }

    /**
     * 解析会话标识
     *
     * 频道固定拆两段；缺任一段或多出 `_` 都说明不是本系统产出的。
     * @param {any} key
     * @returns {{ key: string, scope: 'group'|'channel'|'private', platform: string,
     *   id: string, guildId: string|null } | null} 无法解析时返回 null
     */
    static parse(key) {
        const text = String(key ?? '').trim();
        const matched = KEY_PATTERN.exec(text);
        if (!matched) return null;

        const [, scope, platform, native] = matched;

        if (scope === 'channel') {
            const at = native.indexOf('_');
            if (at <= 0 || at !== native.lastIndexOf('_') || at === native.length - 1) return null;
            const guildId = native.slice(0, at);
            const id = native.slice(at + 1);
            if (!CHANNEL_PART_PATTERN.test(guildId) || !CHANNEL_PART_PATTERN.test(id)) return null;
            return { key: text, scope, platform, id, guildId };
        }

        if (!NATIVE_PATTERN.test(native)) return null;
        return { key: text, scope, platform, id: native, guildId: null };
    }

    /**
     * 由结构化字段构造会话标识（`parse` 的逆运算）
     *
     * 非事件路径（定时提醒、主动发言）用它把已存的字段拼回 key。
     * @param {{ scope: 'group'|'channel'|'private', platform: string, id: any, guildId?: any }} spec
     * @returns {string|null} 参数不合法时返回 null
     */
    static build({ scope, platform, id, guildId = null }) {
        const plat = String(platform ?? '');
        const native = String(id ?? '').trim();
        if (!PLATFORM_PATTERN.test(plat) || !native) return null;

        if (scope === 'group') return NATIVE_PATTERN.test(native) ? `group-${plat}-${native}` : null;
        if (scope === 'private') return NATIVE_PATTERN.test(native) ? `private-${plat}-${native}` : null;
        if (scope === 'channel') {
            const guild = String(guildId ?? '').trim();
            if (!CHANNEL_PART_PATTERN.test(guild) || !CHANNEL_PART_PATTERN.test(native)) return null;
            return `channel-${plat}-${guild}_${native}`;
        }
        return null;
    }

    /**
     * 某人私聊会话的标识（`private-<平台>-<用户ID>`）
     *
     * 「把这个人存成私聊会话键」的统一写法：平台或用户 ID 不合规范时返回 `null`，
     * 不做静默改写。没有事件对象时（定时推送、从账号快照里的 owner 构造）用它。
     * @param {string} platform
     * @param {any} userId
     * @returns {string|null}
     */
    static privateOf(platform, userId) {
        return Session.build({ scope: 'private', platform, id: userId });
    }

    // ── 实例 ────────────────────────────────────────────────

    /** 是否有可用的发送账号 */
    get available() {
        return Boolean(this.bot);
    }

    /**
     * 发送消息到本会话
     *
     * 账号不可用时拒绝，不静默换号。
     * @param {any} message
     * @param {{ silent?: boolean }} [options]
     */
    async send(message, options = {}) {
        if (!this.bot) throw new Error(`会话 ${this.key} 没有可用账号（不会自动换到其它账号）`);
        if (this.scope === 'group') return this.bot.sendGroup(this.id, message, options);
        if (this.scope === 'private') return this.bot.sendPrivate(this.id, message, options);
        return this.bot.sendChannel(this.guildId, this.id, message, options);
    }
}
