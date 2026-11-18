import { DEFAULT_FRIENDS, DEFAULT_GROUPS } from './constants.js';

/**
 * Mock 世界状态
 *
 * 模拟一个 QQ 账号能看到的数据：好友、群、群成员、历史消息、待处理请求。
 * 所有 mutation 都会反映到后续的查询动作里。
 */
export class MockWorld {
    /** @type {Map<string, { user_id: string, nickname: string, remark: string }>} */
    #friends = new Map();
    /** @type {Map<string, { group_id: string, group_name: string, members: Map<string, any> }>} */
    #groups = new Map();
    /** @type {Map<string, any>} */
    #messages = new Map();
    /** @type {Map<string, any>} 待处理请求：flag → request */
    #requests = new Map();
    /** @type {Map<string, { user_id: string, times: number }>} */
    #likes = new Map();
    /** @type {Map<string, Array<{ notice_id: string, content: string, sender_id: string, time: number, image: string }>>} */
    #notices = new Map();
    #seq = 0;

    constructor() {
        this.reset();
    }

    /** 重置为默认数据 */
    reset() {
        this.#friends.clear();
        this.#groups.clear();
        this.#messages.clear();
        this.#requests.clear();
        this.#likes.clear();
        this.#notices.clear();
        this.#bans.clear();
        this.#seq = 0;

        for (const friend of DEFAULT_FRIENDS) {
            this.#friends.set(friend.user_id, { ...friend });
        }
        for (const group of DEFAULT_GROUPS) {
            const members = new Map();
            for (const member of group.members) {
                members.set(member.user_id, { ...member });
            }
            this.#groups.set(group.group_id, {
                group_id: group.group_id,
                group_name: group.group_name,
                members,
            });
            // 每个默认群预置一条公告，便于验证「查询公告」链路
            this.#notices.set(group.group_id, [
                {
                    notice_id: `notice-${group.group_id}-1`,
                    content: `欢迎加入${group.group_name}，请阅读置顶说明。`,
                    sender_id: '20003',
                    time: Math.floor(Date.now() / 1000),
                    image: '',
                },
            ]);
        }
    }

    /** 生成唯一 ID */
    nextId(prefix = 'mock') {
        this.#seq += 1;
        return `${prefix}-${Date.now().toString(36)}-${this.#seq}`;
    }

    // ── 好友 ────────────────────────────────────────────────

    /** 加好友；已存在则回 false */
    addFriend(userId, nickname = '', remark = '') {
        const id = String(userId);
        if (this.#friends.has(id)) return false;
        this.#friends.set(id, { user_id: id, nickname: nickname || `用户${id}`, remark });
        return true;
    }

    /** 删好友 */
    removeFriend(userId) {
        return this.#friends.delete(String(userId));
    }

    /** 是否好友 */
    hasFriend(userId) {
        return this.#friends.has(String(userId));
    }

    /** 好友信息；不存在时返回一个临时对象，便于「查陌生人」也能有响应 */
    getFriend(userId) {
        const id = String(userId);
        return this.#friends.get(id) ?? { user_id: id, nickname: `用户${id}`, remark: '' };
    }

    /** 好友列表 */
    listFriends() {
        return [...this.#friends.values()].map((friend) => ({ ...friend }));
    }

    // ── 群 ─────────────────────────────────────────────────

    /** 建群 */
    addGroup(groupId, groupName = '') {
        const id = String(groupId);
        if (this.#groups.has(id)) return false;
        this.#groups.set(id, {
            group_id: id,
            group_name: groupName || `群${id}`,
            members: new Map(),
        });
        return true;
    }

    /** 解散/移除群 */
    removeGroup(groupId) {
        return this.#groups.delete(String(groupId));
    }

    /** 群信息；不存在返回 null */
    getGroup(groupId) {
        return this.#groups.get(String(groupId)) ?? null;
    }

    /** 群列表 */
    listGroups() {
        return [...this.#groups.values()].map((group) => ({
            group_id: group.group_id,
            group_name: group.group_name,
            member_count: group.members.size,
        }));
    }

    /** 改名 */
    setGroupName(groupId, name) {
        const group = this.getGroup(groupId);
        if (!group) return false;
        group.group_name = String(name);
        return true;
    }

    // ── 群成员 ──────────────────────────────────────────────

    /** 加群成员 */
    addMember(groupId, userId, extra = {}) {
        const group = this.getGroup(groupId);
        if (!group) return false;
        const id = String(userId);
        if (group.members.has(id)) return false;
        group.members.set(id, {
            user_id: id,
            nickname: extra.nickname || `成员${id}`,
            card: extra.card ?? '',
            role: extra.role ?? 'member',
        });
        return true;
    }

    /** 移除群成员 */
    removeMember(groupId, userId) {
        const group = this.getGroup(groupId);
        if (!group) return false;
        return group.members.delete(String(userId));
    }

    /** 群成员信息 */
    getMember(groupId, userId) {
        const group = this.getGroup(groupId);
        if (!group) return null;
        const id = String(userId);
        return group.members.get(id) ?? { user_id: id, nickname: `成员${id}`, card: '', role: 'member' };
    }

    /** 群成员列表 */
    listMembers(groupId) {
        const group = this.getGroup(groupId);
        if (!group) return [];
        return [...group.members.values()].map((member) => ({ ...member }));
    }

    /** 设置群名片 */
    setMemberCard(groupId, userId, card) {
        const group = this.getGroup(groupId);
        if (!group) return false;
        const member = group.members.get(String(userId));
        if (!member) return false;
        member.card = String(card ?? '');
        return true;
    }

    /** 设置群角色（admin / owner / member） */
    setMemberRole(groupId, userId, role) {
        const group = this.getGroup(groupId);
        if (!group) return false;
        const member = group.members.get(String(userId));
        if (!member) return false;
        member.role = role;
        return true;
    }

    /** 群禁言状态：user_id → 到期时间戳（0 表示未禁言） */
    #bans = new Map();

    /** 设置禁言 */
    setBan(groupId, userId, durationSeconds) {
        const key = `${groupId}:${userId}`;
        if (!durationSeconds) {
            this.#bans.delete(key);
            return false;
        }
        this.#bans.set(key, Date.now() + durationSeconds * 1000);
        return true;
    }

    /** 查询禁言剩余秒数 */
    banRemain(groupId, userId) {
        const until = this.#bans.get(`${groupId}:${userId}`) ?? 0;
        const remain = Math.ceil((until - Date.now()) / 1000);
        return remain > 0 ? remain : 0;
    }

    // ── 消息 ────────────────────────────────────────────────

    /**
     * 记录一条消息
     * @param {{ detail_type: string, group_id?: string, user_id: string, sender: any, message: any[] }} input
     */
    recordMessage(input) {
        const messageId = this.nextId('msg');
        this.#messages.set(messageId, {
            message_id: messageId,
            time: Date.now() / 1000,
            detail_type: input.detail_type,
            group_id: input.group_id ? String(input.group_id) : undefined,
            user_id: String(input.user_id),
            sender: input.sender ?? null,
            message: input.message ?? [],
        });
        return messageId;
    }

    /** 取消息 */
    getMessage(messageId) {
        return this.#messages.get(String(messageId)) ?? null;
    }

    /** 删消息；返回被删的消息或 null */
    deleteMessage(messageId) {
        const id = String(messageId);
        const found = this.#messages.get(id) ?? null;
        this.#messages.delete(id);
        return found;
    }

    /** 消息总数（调试用） */
    get messageCount() {
        return this.#messages.size;
    }

    // ── 请求 ────────────────────────────────────────────────

    /** 登记一个待处理请求，返回 flag */
    addRequest(request) {
        const flag = this.nextId('req');
        this.#requests.set(flag, { ...request, flag });
        return flag;
    }

    /** 取请求 */
    getRequest(flag) {
        return this.#requests.get(String(flag)) ?? null;
    }

    /** 处理并移除请求 */
    resolveRequest(flag) {
        const key = String(flag);
        const found = this.#requests.get(key) ?? null;
        this.#requests.delete(key);
        return found;
    }

    /** 待处理请求列表 */
    listRequests() {
        return [...this.#requests.values()].map((request) => ({ ...request }));
    }

    // ── 点赞 ────────────────────────────────────────────────

    /** 记录点赞次数 */
    addLike(userId, times) {
        const id = String(userId);
        const current = this.#likes.get(id)?.times ?? 0;
        this.#likes.set(id, { user_id: id, times: current + times });
        return current + times;
    }

    /** 已点赞次数 */
    likeCount(userId) {
        return this.#likes.get(String(userId))?.times ?? 0;
    }

    // ── 群公告 ──────────────────────────────────────────────

    /** 群公告列表 */
    listNotices(groupId) {
        return [...(this.#notices.get(String(groupId)) ?? [])].map((notice) => ({ ...notice }));
    }

    /** 新增公告，返回公告对象 */
    addNotice(groupId, { content, senderId = '', image = '' }) {
        const key = String(groupId);
        const list = this.#notices.get(key) ?? [];
        const notice = {
            notice_id: this.nextId('notice'),
            content: String(content ?? ''),
            sender_id: String(senderId),
            time: Math.floor(Date.now() / 1000),
            image: String(image ?? ''),
        };
        list.push(notice);
        this.#notices.set(key, list);
        return notice;
    }

    /** 删除公告 */
    removeNotice(groupId, noticeId) {
        const key = String(groupId);
        const list = this.#notices.get(key) ?? [];
        const index = list.findIndex((notice) => notice.notice_id === String(noticeId));
        if (index < 0) return false;
        list.splice(index, 1);
        this.#notices.set(key, list);
        return true;
    }

    // ── 序列化（供持久化） ──────────────────────────────────

    /**
     * 导出**可持久化**部分
     *
     * 只包含「控制台指令维护的场景数据」：好友、群与成员、公告、禁言、序号。
     * 消息、待处理请求、点赞属于运行时产物（每条消息、每次动作都会变），
     * 存了也没意义，重开后自然重建。
     *
     * `Map` 与内嵌 `Map`（群成员）都要摊平成可 JSON 化的数组。
     * @returns {any}
     */
    toJSON() {
        return {
            seq: this.#seq,
            friends: [...this.#friends.values()],
            groups: [...this.#groups.values()].map((group) => ({
                group_id: group.group_id,
                group_name: group.group_name,
                members: [...group.members.values()],
            })),
            notices: [...this.#notices.entries()],
            bans: [...this.#bans.entries()],
        };
    }

    /**
     * 从持久化数据恢复
     *
     * 结构不合法时退回默认数据，不让坏文件拖垮启动；多余字段直接忽略。
     * @param {any} data
     * @returns {boolean} 是否成功恢复
     */
    load(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            this.reset();
            this.#seq = Number(data.seq) || 0;

            for (const friend of Array.isArray(data.friends) ? data.friends : []) {
                if (friend?.user_id) this.#friends.set(String(friend.user_id), { ...friend });
            }
            for (const group of Array.isArray(data.groups) ? data.groups : []) {
                if (!group?.group_id) continue;
                const members = new Map();
                for (const member of Array.isArray(group.members) ? group.members : []) {
                    if (member?.user_id) members.set(String(member.user_id), { ...member });
                }
                this.#groups.set(String(group.group_id), {
                    group_id: String(group.group_id),
                    group_name: String(group.group_name ?? ''),
                    members,
                });
            }
            for (const entry of Array.isArray(data.notices) ? data.notices : []) {
                if (Array.isArray(entry) && entry[0]) this.#notices.set(String(entry[0]), [...entry[1]]);
            }
            for (const entry of Array.isArray(data.bans) ? data.bans : []) {
                if (Array.isArray(entry) && entry[0]) this.#bans.set(String(entry[0]), Number(entry[1]) || 0);
            }
            return true;
        } catch {
            this.reset();
            return false;
        }
    }
}
