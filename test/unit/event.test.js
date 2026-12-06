import test from 'node:test';
import assert from 'node:assert/strict';
import { Event } from '../../src/event/event.js';
import { seg } from '../../src/shared/message/segment.js';

/** 假 bot：记录 send 的目标与内容 */
function makeBot() {
    const sent = [];
    return {
        sent,
        send: async (target, message) => {
            sent.push({ target, message });
            return { status: 'ok' };
        },
        sendPrivate: async (userId, message) => sent.push({ target: { user_id: userId }, message }),
        sendGroup: async (groupId, message) => sent.push({ target: { group_id: groupId }, message }),
        deleteMessage: async () => ({ status: 'ok' }),
    };
}

const SELF = { platform: 'mock', user_id: '10000' };

test('群消息的 replyTarget 指向群', () => {
    const e = new Event({
        event: { type: 'message', detail_type: 'group', self: SELF, group_id: '10001', user_id: '20001' },
        bot: makeBot(),
    });
    assert.equal(e.isGroup, true);
    assert.equal(e.isPrivate, false);
    assert.deepEqual(e.replyTarget, { detail_type: 'group', group_id: '10001' });
});

test('私聊消息的 replyTarget 指向用户', () => {
    const e = new Event({
        event: { type: 'message', detail_type: 'private', self: SELF, user_id: '20001' },
        bot: makeBot(),
    });
    assert.equal(e.isPrivate, true);
    assert.equal(e.isGroup, false);
    assert.deepEqual(e.replyTarget, { detail_type: 'private', user_id: '20001' });
});

test('群通知事件仍回复到群里', () => {
    // 这是关键场景：detail_type 是 group_member_increase，
    // 但事件带 group_id，回复必须回到群，而不是私聊操作者
    const e = new Event({
        event: {
            type: 'notice',
            detail_type: 'group_member_increase',
            sub_type: 'join',
            self: SELF,
            group_id: '10001',
            user_id: '20099',
            operator_id: '20001',
        },
        bot: makeBot(),
    });

    assert.equal(e.isGroup, true);
    assert.deepEqual(e.replyTarget, { detail_type: 'group', group_id: '10001' });
});

test('频道事件按 channel 回复', () => {
    const e = new Event({
        event: {
            type: 'message',
            detail_type: 'channel',
            self: SELF,
            guild_id: '30001',
            channel_id: '30002',
            user_id: '20001',
        },
        bot: makeBot(),
    });
    assert.equal(e.isChannel, true);
    assert.deepEqual(e.replyTarget, { detail_type: 'channel', guild_id: '30001', channel_id: '30002' });
});

test('私聊通知（好友增加）回复到用户', () => {
    const e = new Event({
        event: { type: 'notice', detail_type: 'friend_increase', self: SELF, user_id: '20001' },
        bot: makeBot(),
    });
    assert.equal(e.isPrivate, true);
    assert.deepEqual(e.replyTarget, { detail_type: 'private', user_id: '20001' });
});

test('reply 会带上回复目标并调用 bot.send', async () => {
    const bot = makeBot();
    const e = new Event({
        event: { type: 'message', detail_type: 'group', self: SELF, group_id: '10001', user_id: '20001' },
        bot,
    });

    await e.reply('hi');
    assert.deepEqual(bot.sent[0], { target: { detail_type: 'group', group_id: '10001' }, message: 'hi' });
});

test('reply 带 quote 时前置 reply 段', async () => {
    const bot = makeBot();
    const e = new Event({
        event: {
            type: 'message',
            detail_type: 'group',
            self: SELF,
            group_id: '10001',
            user_id: '20001',
            message_id: 'msg-1',
        },
        bot,
    });

    await e.reply('hi', { quote: true });
    const message = bot.sent[0].message;
    assert.deepEqual(message[0], { type: 'reply', data: { message_id: 'msg-1' } });
    assert.deepEqual(message[1], seg.text('hi'));
});

// ── @ 机器人 ────────────────────────────────────────────────

/** 造一条带 message 的群消息 */
function groupEvent(message, self = SELF) {
    return new Event({
        event: { type: 'message', detail_type: 'group', self, group_id: '10001', user_id: '20001', message },
        bot: makeBot(),
    });
}

test('isMentioned 识别 mention 段', () => {
    const e = groupEvent([{ type: 'mention', data: { user_id: '10000' } }, seg.text(' hi')]);
    assert.equal(e.isMentioned, true);
});

test('isMentioned 对数字型 user_id 也成立', () => {
    // 适配器把 user_id 写成数字是常见疏漏；不转字符串会导致「@了机器人却没反应」
    const e = groupEvent([{ type: 'mention', data: { user_id: 10000 } }, seg.text(' hi')]);
    assert.equal(e.isMentioned, true);
});

test('isMentioned 认 mention_all，且不误判 @ 别人', () => {
    assert.equal(groupEvent([{ type: 'mention_all', data: {} }]).isMentioned, true);
    assert.equal(groupEvent([{ type: 'mention', data: { user_id: '20002' } }]).isMentioned, false);
    assert.equal(groupEvent([seg.text('hi')]).isMentioned, false);
});

test('msg 与 text 等价', () => {
    const e = groupEvent([seg.text('a'), seg.text('b')]);
    assert.equal(e.text, 'ab');
    assert.equal(e.msg, 'ab');
});

test('reply 失败时返回失败响应（不抛错）', async () => {
    const e = new Event({
        event: { type: 'message', detail_type: 'private', self: SELF, user_id: '20001' },
        bot: { send: async () => ({ status: 'failed', retcode: 34000, message: '账号不可用' }) },
    });

    const response = await e.reply('hi');
    assert.equal(response.status, 'failed');
    assert.equal(response.retcode, 34000);
});

test('没有会话标识的事件 replyTarget 为 null，reply 不调 bot', async () => {
    let called = false;
    const e = new Event({
        event: { id: 'm-1', type: 'meta', detail_type: 'heartbeat' },
        bot: {
            send: async () => {
                called = true;
            },
        },
    });

    assert.equal(e.replyTarget, null, '三者都没有时不编一个 user_id: null');
    const response = await e.reply('hi');
    assert.equal(called, false, '不应调用 bot.send');
    assert.equal(response.status, 'failed');
    assert.equal(response.retcode, 10001);
});

// ── 主人判定 ────────────────────────────────────────────────

test('isOwner：缺省判定当前发送者', () => {
    const e = new Event({
        event: { type: 'message', detail_type: 'group', self: SELF, group_id: '1', user_id: '20001' },
        bot: makeBot(),
        account: { id: 'a', owners: ['20001'] },
    });
    assert.equal(e.isOwner(), true);
});

test('isOwner：可判定指定用户，按字符串比较', () => {
    const e = new Event({
        event: { type: 'message', detail_type: 'group', self: SELF, group_id: '1', user_id: '20001' },
        bot: makeBot(),
        account: { id: 'a', owners: [20002] },
    });
    assert.equal(e.isOwner(20002), true);
    assert.equal(e.isOwner('20001'), false);
});

test('isOwner：名单为空或没有账号时判否', () => {
    const empty = new Event({
        event: { type: 'message', self: SELF, user_id: '20001' },
        bot: makeBot(),
        account: { id: 'a', owners: [] },
    });
    assert.equal(empty.isOwner(), false);

    const none = new Event({ event: { type: 'message', self: SELF, user_id: '20001' }, bot: makeBot() });
    assert.equal(none.isOwner(), false);
});

test('isOwner：用户 ID 为空或空串 owner 不会误判', () => {
    const e = new Event({
        event: { type: 'message', self: SELF },
        bot: makeBot(),
        account: { id: 'a', owners: [''] },
    });
    assert.equal(e.isOwner(), false, '没有 userId 时判否');
    assert.equal(e.isOwner(''), false, '空串不匹空串 owner');
    assert.equal(e.isOwner(null), false);
});

test('isOwner：account 带 isOwner() 时以它为准（主进程 Account）', () => {
    const e = new Event({
        event: { type: 'message', self: SELF, user_id: '20001' },
        bot: makeBot(),
        account: { id: 'a', owners: [], isOwner: (id) => id === '20001' },
    });
    assert.equal(e.isOwner(), true);
});
