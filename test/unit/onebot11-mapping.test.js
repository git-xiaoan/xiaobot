import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCqString, toId } from '../../src/adapters/onebot11/mapping/common.js';
import { segmentsFromV11, toV12Event } from '../../src/adapters/onebot11/mapping/inbound.js';
import {
    mapRetcode,
    messageToV11,
    toCqString,
    toV11Action,
    toV12Response,
} from '../../src/adapters/onebot11/mapping/outbound.js';
import { RetCode } from '../../src/shared/retcode.js';

test('parseCqString 解析文本、CQ 码与转义', () => {
    const segments = parseCqString('前[CQ:at,qq=123]中[CQ:face,id=1]后');
    assert.deepEqual(segments[0], { type: 'text', data: { text: '前' } });
    assert.deepEqual(segments[1], { type: 'at', data: { qq: '123' } });
    assert.deepEqual(segments[2], { type: 'text', data: { text: '中' } });
    assert.deepEqual(segments[3], { type: 'face', data: { id: '1' } });
    assert.deepEqual(segments[4], { type: 'text', data: { text: '后' } });

    const escaped = parseCqString('a&#91;b&#93;&#44;c&amp;d');
    assert.deepEqual(escaped[0], { type: 'text', data: { text: 'a[b],c&d' } });
});

test('segmentsFromV11 映射标准段', () => {
    const message = [
        { type: 'text', data: { text: 'hi' } },
        { type: 'at', data: { qq: 'all' } },
        { type: 'at', data: { qq: 123 } },
        { type: 'image', data: { file: 'f1', url: 'http://x' } },
        { type: 'record', data: { file: 'r1' } },
        { type: 'video', data: { file: 'v1' } },
        { type: 'reply', data: { id: 88 } },
        { type: 'face', data: { id: '21' } },
        { type: 'mface', data: { file: 'm1', summary: '[表情]' } },
    ];
    const mapped = segmentsFromV11(message);

    assert.deepEqual(mapped[0], { type: 'text', data: { text: 'hi' } });
    assert.deepEqual(mapped[1], { type: 'mention_all', data: {} });
    assert.deepEqual(mapped[2], { type: 'mention', data: { user_id: '123' } });
    assert.equal(mapped[3].type, 'image');
    assert.equal(mapped[3].data.file_id, 'f1');
    assert.equal(mapped[3].data['qq.url'], 'http://x');
    assert.deepEqual(mapped[4], { type: 'voice', data: { file_id: 'r1' } });
    assert.deepEqual(mapped[5], { type: 'video', data: { file_id: 'v1' } });
    assert.deepEqual(mapped[6], { type: 'reply', data: { message_id: '88' } });
    assert.equal(mapped[7].type, 'qq.face');
    assert.equal(mapped[8].data['qq.mface'], true);
});

test('segmentsFromV11 保留文件段的 file_id、名称与体积', () => {
    const mapped = segmentsFromV11([
        {
            type: 'file',
            data: {
                file: '/napcat/data/x/uigf.json',
                file_id: 'a1b2c3',
                file_name: 'uigf.json',
                file_size: 752289,
                busid: 102,
            },
        },
    ]);

    assert.deepEqual(mapped[0], {
        type: 'file',
        data: {
            file_id: 'a1b2c3',
            name: 'uigf.json',
            'qq.file_size': '752289',
            busid: '102',
        },
    });
});

test('segmentsFromV11 字符串输入同样完成类型映射', () => {
    const mapped = segmentsFromV11('[CQ:at,qq=10001] 你好');
    assert.deepEqual(mapped[0], { type: 'mention', data: { user_id: '10001' } });
    assert.deepEqual(mapped[1], { type: 'text', data: { text: ' 你好' } });
});

test('messageToV11 反向映射并拒绝未知段', () => {
    const mapped = messageToV11([
        { type: 'text', data: { text: 'hi' } },
        { type: 'mention', data: { user_id: '9' } },
        { type: 'mention_all', data: {} },
        { type: 'image', data: { file_id: 'f' } },
        { type: 'qq.face', data: { id: '1', 'qq.url': 'x' } },
    ]);

    assert.deepEqual(mapped[0], { type: 'text', data: { text: 'hi' } });
    assert.deepEqual(mapped[1], { type: 'at', data: { qq: '9' } });
    assert.deepEqual(mapped[2], { type: 'at', data: { qq: 'all' } });
    assert.deepEqual(mapped[3], { type: 'image', data: { file: 'f' } });
    assert.deepEqual(mapped[4], { type: 'face', data: { id: '1' } });

    assert.throws(
        () => messageToV11([{ type: 'unknown.segment', data: {} }]),
        (error) => error.retcode === RetCode.UNSUPPORTED_SEGMENT
    );
});

test('toCqString 生成 CQ 码', () => {
    const text = toCqString([
        { type: 'text', data: { text: 'a[b]' } },
        { type: 'mention', data: { user_id: '1' } },
    ]);
    assert.equal(text, 'a&#91;b&#93;[CQ:at,qq=1]');
});

test('toV12Event 映射私聊消息', () => {
    const event = toV12Event({
        post_type: 'message',
        message_type: 'private',
        sub_type: 'friend',
        self_id: 10001,
        time: 1700000000,
        message_id: 55,
        user_id: 20002,
        message: [{ type: 'text', data: { text: 'hi' } }],
        sender: { nickname: '小明' },
    });

    assert.equal(event.type, 'message');
    assert.equal(event.detail_type, 'private');
    assert.equal(event.self.user_id, '10001');
    assert.equal(event.message_id, '55');
    assert.equal(event.user_id, '20002');
    assert.equal(event['qq.nickname'], '小明');
    assert.ok(event.id);
});

test('toV12Event 映射频道消息与发送消息', () => {
    const channel = toV12Event({
        post_type: 'message',
        message_type: 'guild',
        self_id: 1,
        guild_id: 'g',
        channel_id: 'c',
        message_id: 2,
        user_id: 3,
        message: [],
    });
    assert.equal(channel.detail_type, 'channel');
    assert.equal(channel.guild_id, 'g');
    assert.equal(channel.channel_id, 'c');

    const sent = toV12Event({
        post_type: 'message_sent',
        message_type: 'private',
        self_id: 1,
        user_id: 2,
        message: [],
    });
    assert.equal(sent, null, '自己发出消息的回执不上抛');
});

test('toV12Event 映射群通知', () => {
    const increase = toV12Event({
        post_type: 'notice',
        notice_type: 'group_increase',
        sub_type: 'approve',
        self_id: 1,
        group_id: 2,
        user_id: 3,
        operator_id: 4,
    });
    assert.equal(increase.detail_type, 'group_member_increase');
    assert.equal(increase.sub_type, 'join');
    assert.equal(increase.operator_id, '4');

    const decrease = toV12Event({
        post_type: 'notice',
        notice_type: 'group_decrease',
        sub_type: 'kick_me',
        self_id: 1,
        group_id: 2,
        user_id: 3,
    });
    assert.equal(decrease.sub_type, 'kick');

    const promoted = toV12Event({
        post_type: 'notice',
        notice_type: 'group_admin',
        sub_type: 'set',
        self_id: 1,
        group_id: 2,
        user_id: 3,
    });
    assert.equal(promoted.detail_type, 'qq.group_admin');
    assert.equal(promoted.sub_type, 'set');
});

test('toV12Event 映射请求与元事件', () => {
    const request = toV12Event({
        post_type: 'request',
        request_type: 'group',
        self_id: 1,
        group_id: 2,
        user_id: 3,
        comment: 'a',
        flag: 'f',
    });
    assert.equal(request.type, 'request');
    assert.equal(request.detail_type, 'group');
    assert.equal(request.flag, 'f');

    const heartbeat = toV12Event({
        post_type: 'meta_event',
        meta_event_type: 'heartbeat',
        self_id: 1,
        interval: 30000,
    });
    assert.equal(heartbeat.detail_type, 'heartbeat');
    assert.equal(heartbeat.interval, 30000);

    const connect = toV12Event({
        post_type: 'meta_event',
        meta_event_type: 'lifecycle',
        sub_type: 'connect',
        self_id: 1,
    });
    assert.equal(connect.detail_type, 'connect');
    assert.equal(connect.self, undefined, '元事件不应带 self');

    const disable = toV12Event({
        post_type: 'meta_event',
        meta_event_type: 'lifecycle',
        sub_type: 'disable',
        self_id: 1,
    });
    assert.equal(disable, null);
});

test('toV12Event 对未知 post_type 返回 null', () => {
    assert.equal(toV12Event({ post_type: 'unknown' }), null);
    assert.equal(toV12Event({}), null);
});

test('toV11Action 翻译标准动作', () => {
    assert.deepEqual(toV11Action('send_message', { detail_type: 'private', user_id: '1', message: 'hi' }), {
        action: 'send_private_msg',
        params: { user_id: '1', message: [{ type: 'text', data: { text: 'hi' } }] },
    });
    assert.deepEqual(toV11Action('delete_message', { message_id: 9 }), {
        action: 'delete_msg',
        params: { message_id: 9 },
    });
    assert.deepEqual(toV11Action('get_self_info', {}), { action: 'get_login_info', params: {} });
    assert.deepEqual(toV11Action('get_user_info', { user_id: 1 }), {
        action: 'get_stranger_info',
        params: { user_id: '1' },
    });
    assert.deepEqual(toV11Action('leave_group', { group_id: 1 }), {
        action: 'set_group_leave',
        params: { group_id: '1' },
    });
    assert.deepEqual(toV11Action('qq.set_group_card', { group_id: 1 }), {
        action: 'set_group_card',
        params: { group_id: 1 },
    });
    assert.throws(
        () => toV11Action('unknown_action', {}),
        (error) => error.retcode === RetCode.UNSUPPORTED_ACTION
    );
});

test('toV11Action 频道消息走 send_guild_channel_msg', () => {
    const translated = toV11Action('send_message', {
        detail_type: 'channel',
        guild_id: 'g',
        channel_id: 'c',
        message: 'hi',
    });
    assert.equal(translated.action, 'send_guild_channel_msg');
    assert.equal(translated.params.guild_id, 'g');
    assert.equal(translated.params.channel_id, 'c');
});

test('toV12Response 映射状态与返回码', () => {
    assert.deepEqual(toV12Response({ status: 'ok', retcode: 0, data: { a: 1 } }, 'e1'), {
        status: 'ok',
        retcode: 0,
        data: { a: 1 },
        message: '',
        echo: 'e1',
    });

    const async = toV12Response({ status: 'async', retcode: 1, data: null });
    assert.equal(async.status, 'ok');
    assert.equal(async['qq.async'], true);

    const failed = toV12Response({ status: 'failed', retcode: 100, data: null, wording: '参数错误' });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.retcode, RetCode.BAD_PARAM);
    assert.equal(failed.message, '参数错误');

    const platform = toV12Response({ status: 'failed', retcode: 200, data: null });
    assert.equal(platform.retcode, RetCode.PLATFORM_ERROR);
});

test('mapRetcode 覆盖已知码与兜底', () => {
    assert.equal(mapRetcode(0), 0);
    assert.equal(mapRetcode(102), RetCode.UNSUPPORTED_ACTION);
    assert.equal(mapRetcode(103), RetCode.UNSUPPORTED_PARAM);
    assert.equal(mapRetcode(104), RetCode.UNSUPPORTED_SEGMENT);
    assert.equal(mapRetcode(999), RetCode.PLATFORM_ERROR);
    assert.equal(mapRetcode(undefined), RetCode.PLATFORM_ERROR);
});

test('toId 保留大整数精度', () => {
    assert.equal(toId(9007199254740993n), '9007199254740993');
    assert.equal(toId(123), '123');
    assert.equal(toId(undefined), '');
});
