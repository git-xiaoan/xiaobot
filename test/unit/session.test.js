import test from 'node:test';
import assert from 'node:assert/strict';
import { Session } from '../../src/event/session.js';
import { Event } from '../../src/event/event.js';

const base = {
    id: 'e1',
    time: 1700000000,
    type: 'message',
    detail_type: 'group',
    sub_type: 'normal',
    self: { platform: 'qq', user_id: '10000' },
    message_id: 'm1',
    message: [{ type: 'text', data: { text: 'hi' } }],
    user_id: '20001',
};

test('从事件推导会话 key：群 / 频道 / 私聊', () => {
    assert.equal(Session.keyOf({ ...base, group_id: '123' }), 'group-qq-123');
    assert.equal(
        Session.keyOf({ ...base, detail_type: 'channel', guild_id: 'g1', channel_id: 'c1' }),
        'channel-qq-g1_c1'
    );
    // 缺 guild 时格式无法闭合（无法区分是两段还是一段），不产出会话
    assert.equal(Session.keyOf({ ...base, detail_type: 'channel', channel_id: 'c1' }), null);
    assert.equal(Session.keyOf({ ...base, detail_type: 'private' }), 'private-qq-20001');
});

test('原生 ID 含路径片段时返回 null（会话标识要能直接做文件名）', () => {
    assert.equal(Session.keyOf({ ...base, group_id: '../etc' }), null);
    assert.equal(Session.keyOf({ ...base, group_id: 'a b' }), null);
    assert.equal(Session.keyOf({ ...base, detail_type: 'private', user_id: 'a\\b' }), null);
    assert.equal(Session.keyOf({ ...base, group_id: 'a_b.c-d' }), 'group-qq-a_b.c-d');
});

test('原生 ID 不许以点号打头（`..` 这类不是合法文件名）', () => {
    for (const id of ['..', '.', '.hidden']) {
        assert.equal(Session.keyOf({ ...base, group_id: id }), null, `${id} 应被拒绝`);
        assert.equal(Session.build({ scope: 'group', platform: 'qq', id }), null, `${id} 应被拒绝`);
    }
    // 中间的点号合法：`a..b` 是普通字符，不构成路径片段
    assert.equal(Session.keyOf({ ...base, group_id: 'a..b' }), 'group-qq-a..b');
});

test('频道必须是两段：缺 guild、多出下划线都无法解析', () => {
    assert.equal(Session.build({ scope: 'channel', platform: 'qq', id: 'c1', guildId: null }), null);
    for (const bad of ['channel-qq-c1', 'channel-qq-g_1_2', 'channel-qq-_c1', 'channel-qq-g1_']) {
        assert.equal(Session.parse(bad), null, `${bad} 应被拒绝`);
    }
});

test('平台非法或没有任何会话标识时返回 null', () => {
    assert.equal(Session.keyOf({ ...base, group_id: '1', self: { platform: 'QQ' } }), null);
    assert.equal(Session.keyOf({ ...base, self: undefined }), null);
    assert.equal(Session.keyOf({ ...base, user_id: undefined }), null);
});

test('key 只含可用作文件名的字符', () => {
    const keys = [
        Session.keyOf({ ...base, group_id: '123' }),
        Session.keyOf({ ...base, detail_type: 'channel', guild_id: 'g1', channel_id: 'c1' }),
        Session.keyOf({ ...base, detail_type: 'private' }),
    ];
    for (const key of keys) {
        assert.match(key, /^[\w-]+$/, `${key} 必须可作文件名`);
    }
});

test('解析 key：三段与频道两段', () => {
    assert.deepEqual(Session.parse('group-qq-123'), {
        key: 'group-qq-123',
        scope: 'group',
        platform: 'qq',
        id: '123',
        guildId: null,
    });
    assert.deepEqual(Session.parse('channel-qq-g1_c1'), {
        key: 'channel-qq-g1_c1',
        scope: 'channel',
        platform: 'qq',
        id: 'c1',
        guildId: 'g1',
    });
    assert.deepEqual(Session.parse('private-qq-20001'), {
        key: 'private-qq-20001',
        scope: 'private',
        platform: 'qq',
        id: '20001',
        guildId: null,
    });
});

test('解析非法 key 返回 null', () => {
    for (const bad of [
        '',
        'group-qq',
        'group-QQ-1',
        'foo-qq-1',
        'private-shared',
        'group-qq-../etc',
        'group-qq-a b',
        null,
        undefined,
        1,
    ]) {
        assert.equal(Session.parse(bad), null, `${String(bad)} 应被拒绝`);
    }
});

test('由字段构造 key 与从事件推导一致', () => {
    assert.equal(Session.build({ scope: 'group', platform: 'qq', id: '123' }), 'group-qq-123');
    assert.equal(
        Session.build({ scope: 'channel', platform: 'qq', id: 'c1', guildId: 'g1' }),
        'channel-qq-g1_c1'
    );
    assert.equal(Session.build({ scope: 'private', platform: 'qq', id: 20001 }), 'private-qq-20001');
    // 平台必须是小写字母开头的规范名，不做静默归一
    assert.equal(Session.build({ scope: 'group', platform: 'QQ', id: '1' }), null);
    assert.equal(Session.build({ scope: 'group', platform: 'qq', id: '' }), null);
    assert.equal(Session.build({ scope: 'group', platform: 'QQ群', id: '1' }), null);
});

test('构造与解析互为逆运算', () => {
    for (const spec of [
        { scope: 'group', platform: 'qq', id: '123' },
        { scope: 'private', platform: 'telegram', id: '456' },
        { scope: 'channel', platform: 'discord', id: 'c1', guildId: 'g1' },
    ]) {
        const key = Session.build(spec);
        const parsed = Session.parse(key);
        assert.equal(parsed.scope, spec.scope);
        assert.equal(parsed.platform, spec.platform);
        assert.equal(parsed.id, spec.id);
        assert.equal(parsed.guildId, spec.guildId ?? null);
    }
});

test('e.session 带上本次事件的发送账号', () => {
    const sent = [];
    const bot = {
        send: async (target, message) => {
            sent.push({ target, message });
            return { status: 'ok' };
        },
    };
    const event = new Event({
        event: { ...base, group_id: '123' },
        bot,
        account: { id: 'qq-10000', self: { platform: 'qq', user_id: '10000' }, online: true },
    });

    assert.equal(event.session.key, 'group-qq-123');
    assert.equal(event.session.scope, 'group');
    assert.equal(event.session.id, '123');
    assert.equal(event.session.platform, 'qq');
    assert.equal(event.session.accountId, 'qq-10000');
    assert.equal(event.session.available, true);
});

test('Event.session 元事件为 null', () => {
    const event = new Event({
        event: { id: 'm', time: 1, type: 'meta', detail_type: 'heartbeat', sub_type: '' },
        bot: null,
        account: null,
    });
    assert.equal(event.session, null);
});

test('Session.send 按 scope 路由到对应目标', async () => {
    const sent = [];
    const options = [];
    const bot = {
        send: async (target, message, opts) => (sent.push({ target, message }), options.push(opts), { status: 'ok' }),
        sendGroup: (id, message, opts) => bot.send({ detail_type: 'group', group_id: String(id) }, message, opts),
        sendPrivate: (id, message, opts) => bot.send({ detail_type: 'private', user_id: String(id) }, message, opts),
        sendChannel: (guild, channel, message, opts) =>
            bot.send(
                { detail_type: 'channel', ...(guild ? { guild_id: String(guild) } : {}), channel_id: String(channel) },
                message,
                opts
            ),
    };

    const group = new Session(Session.parse('group-qq-123'), { bot, accountId: 'qq-1' });
    await group.send('hi', { silent: true });
    assert.deepEqual(sent.at(-1).target, { detail_type: 'group', group_id: '123' });
    assert.deepEqual(options.at(-1), { silent: true }, 'options 必须透传到动作调用');

    const priv = new Session(Session.parse('private-qq-456'), { bot, accountId: 'qq-1' });
    await priv.send('hi');
    assert.deepEqual(sent.at(-1).target, { detail_type: 'private', user_id: '456' });

    const chan = new Session(Session.parse('channel-qq-g1_c1'), { bot, accountId: 'qq-1' });
    await chan.send('hi');
    assert.deepEqual(sent.at(-1).target, { detail_type: 'channel', guild_id: 'g1', channel_id: 'c1' });
});

test('没有可用账号时 Session.send 抛错，不静默换号', async () => {
    const session = new Session(Session.parse('group-qq-123'), { bot: null, accountId: null });
    assert.equal(session.available, false);
    await assert.rejects(() => session.send('hi'), /没有可用账号/);
});
