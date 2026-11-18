import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import { MockAdapter } from '../../src/adapters/mock/index.js';
import { MockWorld } from '../../src/adapters/mock/state.js';
import { executeCommand, parseCommand } from '../../src/adapters/mock/console/dispatch.js';
import { makeFakeContext, waitFor } from '../helpers/adapter-harness.js';
import { makePluginTempDir } from '../helpers/temp-dir.js';
import { DATA_DIR, ROOT } from '../../src/shared/paths.js';

const ACCOUNT = { id: 'mock-bot', self: { platform: 'mock', user_id: '10000' }, online: true };

/** 构造一个已启动的适配器，并收集事件 */
async function setup(config = {}) {
    const { context, events } = makeFakeContext({ adapterId: 'mock' });
    context.accounts = () => [ACCOUNT];

    // 测试不做持久化：否则用例之间会经由 data/mock/<id>.json 互相污染
    const adapter = new MockAdapter({ id: 'mock', config: { demo: false, persist: false, ...config }, context });
    adapter.accounts = context.accounts;
    // 不启动真实控制台（测试环境无 TTY），只复用 host
    await adapter.start();
    adapter.console?.stop();
    adapter.console = null;

    return { adapter, events, host: adapter.consoleHostForTest() };
}

// ── parseCommand ──────────────────────────────────────────

test('parseCommand：不以 / 开头视为消息', () => {
    const parsed = parseCommand('你好');
    assert.equal(parsed.command, 'say');
    assert.equal(parsed.text, '你好');
    assert.equal(parsed.isCommand, false);

    const spaced = parseCommand('  hi there  ');
    assert.equal(spaced.text, 'hi there');
    assert.equal(spaced.isCommand, false);
});

test('parseCommand：/ 开头拆出指令、args 与剩余文本', () => {
    const parsed = parseCommand('/at 20001 你好呀');
    assert.equal(parsed.command, 'at');
    assert.deepEqual(parsed.args, ['20001', '你好呀']);
    assert.equal(parsed.text, '20001 你好呀');
    assert.equal(parsed.isCommand, true);
});

test('parseCommand：空行返回空指令', () => {
    const parsed = parseCommand('   ');
    assert.equal(parsed.command, '');
    assert.equal(parsed.isCommand, false);
});

// ── 会话切换 ──────────────────────────────────────────────

test('cd 可在私聊与群聊之间切换', async (t) => {
    const { adapter, host } = await setup();
    t.after(() => adapter.stop());

    await executeCommand(host, '/cd group 10001');
    assert.equal(adapter.contextInfo.detailType, 'group');
    assert.equal(adapter.contextInfo.groupId, '10001');

    await executeCommand(host, '/cd private 20002');
    assert.equal(adapter.contextInfo.detailType, 'private');
    assert.equal(adapter.contextInfo.userId, '20002');
});

test('cd channel 需要两个参数', async (t) => {
    const { adapter, host } = await setup();
    t.after(() => adapter.stop());

    const feedback = await executeCommand(host, '/cd channel 20001');
    assert.match(feedback, /用法/);

    await executeCommand(host, '/cd channel 30001 30002');
    assert.equal(adapter.contextInfo.detailType, 'channel');
    assert.equal(adapter.contextInfo.guildId, '30001');
    assert.equal(adapter.contextInfo.channelId, '30002');
});

test('as 切换发送者身份', async (t) => {
    const { adapter, host } = await setup();
    t.after(() => adapter.stop());

    await executeCommand(host, '/as 20003');
    assert.equal(adapter.sender, '20003');
});

// ── 消息 ──────────────────────────────────────────────────

test('直接输入文本会上抛 message 事件', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    await executeCommand(host, 'hello');
    const record = events.at(-1);

    assert.equal(record.event.type, 'message');
    assert.equal(record.event.detail_type, 'private');
    assert.equal(record.event.alt_message, 'hello');
    assert.equal(record.event.user_id, '20001');
    assert.equal(record.event.self.user_id, '10000');
});

test('at 指令生成 mention 段', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    await executeCommand(host, '/at 20002 你好');
    const message = events.at(-1).event.message;

    assert.deepEqual(message[0], { type: 'mention', data: { user_id: '20002' } });
    assert.equal(message[1].data.text, ' 你好');
});

test('at all 生成 mention_all 段', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    await executeCommand(host, '/at all 集合');
    assert.deepEqual(events.at(-1).event.message[0], { type: 'mention_all', data: {} });
});

test('reply 指令生成 reply 段', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    await executeCommand(host, '/reply msg-1 收到');
    const message = events.at(-1).event.message;

    assert.deepEqual(message[0], { type: 'reply', data: { message_id: 'msg-1' } });
    assert.equal(message[1].data.text, '收到');
});

test('群聊下的消息带 group_id', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    await executeCommand(host, '/cd group 10001');
    await executeCommand(host, 'hello');

    const event = events.at(-1).event;
    assert.equal(event.detail_type, 'group');
    assert.equal(event.group_id, '10001');
});

// ── 通知 ──────────────────────────────────────────────────

test('group_increase 通知同步世界并上抛事件', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    await executeCommand(host, '/cd group 10001');
    await executeCommand(host, '/ev notice group_increase 20099');

    const event = events.at(-1).event;
    assert.equal(event.type, 'notice');
    assert.equal(event.detail_type, 'group_member_increase');
    assert.equal(event.sub_type, 'join');
    assert.equal(event.user_id, '20099');

    assert.ok(adapter.world.listMembers('10001').some((member) => member.user_id === '20099'));
});

test('group_increase 带 operator_id 时 sub_type 为 invite', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    await executeCommand(host, '/cd group 10001');
    await executeCommand(host, '/ev notice group_increase 20099 20001');

    const event = events.at(-1).event;
    assert.equal(event.sub_type, 'invite');
    assert.equal(event.operator_id, '20001');
});

test('group_decrease 通知移除成员', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    await executeCommand(host, '/cd group 10001');
    await executeCommand(host, '/ev notice group_decrease 20002');

    const event = events.at(-1).event;
    assert.equal(event.detail_type, 'group_member_decrease');
    assert.equal(event.sub_type, 'leave');

    assert.equal(
        adapter.world.listMembers('10001').some((member) => member.user_id === '20002'),
        false
    );
});

test('friend_add 通知新增好友', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    await executeCommand(host, '/ev notice friend_add 20100');
    const event = events.at(-1).event;

    assert.equal(event.detail_type, 'friend_increase');
    assert.equal(event.user_id, '20100');
    assert.equal(adapter.world.hasFriend('20100'), true);
});

test('group_recall 上抛 group_message_delete', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    await executeCommand(host, '/cd group 10001');
    await executeCommand(host, 'hello');

    const messageId = events.at(-1).event.message_id;
    await executeCommand(host, `/ev notice group_recall ${messageId}`);

    const event = events.at(-1).event;
    assert.equal(event.detail_type, 'group_message_delete');
    assert.equal(event.message_id, messageId);
});

// ── 请求 ──────────────────────────────────────────────────

test('friend 请求生成 flag 并可被动作处理', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    const feedback = await executeCommand(host, '/ev request friend 20101 想加好友');
    const event = events.at(-1).event;

    assert.equal(event.type, 'request');
    assert.equal(event.detail_type, 'friend');
    assert.equal(event.user_id, '20101');
    assert.ok(event.flag);

    const flag = event.flag;
    assert.match(feedback, new RegExp(flag));

    const response = await adapter.callAction({
        action: 'qq.set_friend_add_request',
        params: { flag, approve: true },
    });
    assert.equal(response.status, 'ok');
});

test('group 请求需要先进入群会话', async (t) => {
    const { adapter, host } = await setup();
    t.after(() => adapter.stop());

    const before = await executeCommand(host, '/ev request group 20101');
    assert.match(before, /请先 :cd group/);

    await executeCommand(host, '/cd group 10001');
    const after = await executeCommand(host, '/ev request group 20101');
    assert.match(after, /已上抛加群请求/);
});

// ── 元事件 ────────────────────────────────────────────────

test('meta heartbeat 不含 self', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    await executeCommand(host, '/ev meta heartbeat 15000');
    const event = events.at(-1).event;

    assert.equal(event.type, 'meta');
    assert.equal(event.detail_type, 'heartbeat');
    assert.equal(event.interval, 15000);
    assert.equal(event.self, undefined);
});

// ── 好友 / 群管理 ─────────────────────────────────────────

test('friend add/del/list 同步世界并上抛通知', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    await executeCommand(host, '/friend add 20200 小王');
    assert.equal(events.at(-1).event.detail_type, 'friend_increase');
    assert.equal(adapter.world.hasFriend('20200'), true);

    const list = await executeCommand(host, '/friend list');
    assert.match(list, /20200/);

    await executeCommand(host, '/friend del 20200');
    assert.equal(events.at(-1).event.detail_type, 'friend_decrease');
    assert.equal(adapter.world.hasFriend('20200'), false);
});

test('group join/leave/kick 同步成员并上抛通知', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    await executeCommand(host, '/group join 10001 20300');
    assert.equal(events.at(-1).event.detail_type, 'group_member_increase');
    assert.ok(adapter.world.listMembers('10001').some((m) => m.user_id === '20300'));

    await executeCommand(host, '/group kick 10001 20300');
    assert.equal(events.at(-1).event.sub_type, 'kick');
    assert.equal(
        adapter.world.listMembers('10001').some((m) => m.user_id === '20300'),
        false
    );
});

// ── 群公告 ────────────────────────────────────────────────

test('群公告可查看、新增、删除', async (t) => {
    const { adapter, host } = await setup();
    t.after(() => adapter.stop());

    // 默认群有 1 条预置公告
    const list = await executeCommand(host, '/group notice 10001');
    assert.match(list, /欢迎加入/);

    const added = await executeCommand(host, '/group notice add 10001 明天维护');
    assert.match(added, /已新增公告/);
    assert.equal(adapter.world.listNotices('10001').length, 2);

    const noticeId = adapter.world.listNotices('10001')[1].notice_id;
    await executeCommand(host, `/group notice del 10001 ${noticeId}`);
    assert.equal(adapter.world.listNotices('10001').length, 1);
});

// ── 动作：读 vs 写 ────────────────────────────────────────

test('读动作返回模拟数据', async (t) => {
    const { adapter } = await setup();
    t.after(() => adapter.stop());

    const friends = await adapter.callAction({ action: 'get_friend_list', params: {} });
    assert.equal(friends.status, 'ok');
    assert.ok(friends.data.length >= 2);
    assert.ok(friends.data.some((friend) => friend.user_id === '20001'));

    const groups = await adapter.callAction({ action: 'get_group_list', params: {} });
    assert.ok(groups.data.some((group) => group.group_id === '10001'));

    const members = await adapter.callAction({
        action: 'get_group_member_list',
        params: { group_id: '10001' },
    });
    assert.equal(members.status, 'ok');
    assert.ok(members.data.some((member) => member.user_id === '20002'));
});

test('写动作只返回成功，不改变状态', async (t) => {
    const { adapter } = await setup();
    t.after(() => adapter.stop());

    const before = adapter.world.getGroup('10001').group_name;

    const banned = await adapter.callAction({
        action: 'qq.set_group_ban',
        params: { group_id: '10001', user_id: '20002', duration: 600 },
    });
    assert.equal(banned.status, 'ok');
    assert.equal(banned.data, null);
    assert.equal(adapter.world.banRemain('10001', '20002'), 0, '禁言不应真的生效');

    const renamed = await adapter.callAction({
        action: 'set_group_name',
        params: { group_id: '10001', group_name: '新名字' },
    });
    assert.equal(renamed.status, 'ok');
    assert.equal(adapter.world.getGroup('10001').group_name, before, '改名不应真的生效');

    assert.ok(
        adapter.outputs.some((line) => line.includes('仅返回成功')),
        `应有写操作回显，实际：${JSON.stringify(adapter.outputs)}`
    );
});

test('写动作仍校验必填参数', async (t) => {
    const { adapter } = await setup();
    t.after(() => adapter.stop());

    const response = await adapter.callAction({ action: 'qq.set_group_ban', params: { group_id: '10001' } });
    assert.equal(response.status, 'failed');
    assert.equal(response.retcode, 10003);
});

test('未声明动作返回 10002', async (t) => {
    const { adapter } = await setup();
    t.after(() => adapter.stop());

    const response = await adapter.callAction({ action: 'not_exists', params: {} });
    assert.equal(response.status, 'failed');
    assert.equal(response.retcode, 10002);
});

test('未知群查询返回 10101 段之外的错误码', async (t) => {
    const { adapter } = await setup();
    t.after(() => adapter.stop());

    const response = await adapter.callAction({ action: 'get_group_info', params: { group_id: '99999' } });
    assert.equal(response.status, 'failed');
    assert.equal(response.retcode, 35000, '逻辑错误应落在 35xxx');
});

// ── 消息记录与撤回 ────────────────────────────────────────

test('机器人发送的消息可被 get_msg 与 recall 引用', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    await executeCommand(host, '/cd group 10001');

    const sent = await adapter.callAction({
        action: 'send_message',
        params: { detail_type: 'group', group_id: '10001', message: '你好' },
    });
    assert.equal(sent.status, 'ok');

    const got = await adapter.callAction({ action: 'qq.get_msg', params: { message_id: sent.data.message_id } });
    assert.equal(got.status, 'ok');
    assert.equal(got.data.raw_message, '你好');

    await executeCommand(host, `/recall ${sent.data.message_id}`);
    assert.equal(events.at(-1).event.detail_type, 'group_message_delete');
    assert.equal(events.at(-1).event.message_id, sent.data.message_id);
});

test('recall 不带参数时撤回上一条', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    await executeCommand(host, '/cd group 10001');
    await executeCommand(host, 'hello');

    const messageId = events.at(-1).event.message_id;
    const feedback = await executeCommand(host, '/recall');
    assert.match(feedback, new RegExp(messageId));
    assert.equal(events.at(-1).event.detail_type, 'group_message_delete');
});

// ── 正文里的 [路径] 标记 ──────────────────────────────────

/** 造一个临时文件，返回路径 */
async function makeFile(t, name, content) {
    const dir = await makePluginTempDir('mock-media-');
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, name);
    writeFileSync(file, content);
    return file;
}

test('正文里的 [路径] 按顺序拆成文本与媒体段', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    const a = await makeFile(t, 'a.png', 'content');
    const b = await makeFile(t, 'b.png', 'content');

    await executeCommand(host, `你好，[${a}]，这是我的照片，希望你喜欢[${b}]`);
    const event = await waitFor(() => events.at(-1)?.event);

    assert.equal(event.message.length, 4, '文本 / 图片 / 文本 / 图片 四段');
    assert.deepEqual(
        event.message.map((segment) => segment.type),
        ['text', 'image', 'text', 'image']
    );
    assert.equal(event.message[0].data.text, '你好，');
    assert.equal(event.message[2].data.text, '，这是我的照片，希望你喜欢');
});

test('标记按扩展名识别图片 / 语音 / 音频 / 视频 / 普通文件', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    const cases = [
        ['a.png', 'image'],
        ['a.amr', 'voice'],
        ['a.mp3', 'audio'],
        ['a.mp4', 'video'],
        ['a.txt', 'file'],
    ];
    for (const [name, type] of cases) {
        const file = await makeFile(t, name, 'content');
        events.length = 0;
        await executeCommand(host, `看 [${file}]`);
        const event = await waitFor(() => events.at(-1)?.event);
        assert.equal(event.message[1].type, type, `${name} 应识别为 ${type}`);
        assert.match(event.message[1].data.file_id, /^base64:\/\//, '媒体以 base64 上抛');
    }
});

test('标记看不清扩展名时用内容嗅探', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    const file = await makeFile(t, 'blob', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    await executeCommand(host, `[${file}]`);
    const event = await waitFor(() => events.at(-1)?.event);
    assert.equal(event.message[0].type, 'image', '魔数应识别为图片');
});

test('标记的媒体会经入站缓存落到本地', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64'
    );
    const file = await makeFile(t, 'a.png', png);
    await executeCommand(host, `[${file}]`);

    const event = await waitFor(() => events.at(-1)?.event);
    const segment = event.message[0];
    assert.equal(segment.type, 'image');
    assert.ok(segment.data.file_path, '入站缓存应回填 file_path');
    assert.equal(existsSync(segment.data.file_path), true, '缓存文件应存在');
});

test('标记的媒体段带文件名', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    const file = await makeFile(t, 'a.png', 'content');
    await executeCommand(host, `[${file}]`);
    const event = await waitFor(() => events.at(-1)?.event);
    assert.equal(event.message[0].data.name, 'a.png');
});

test('标记支持相对项目根的路径', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    const file = await makeFile(t, 'a.png', 'content');
    const relative = path.relative(ROOT, file).split(path.sep).join('/');
    await executeCommand(host, `[${relative}]`);

    const event = await waitFor(() => events.at(-1)?.event);
    assert.equal(event.message[0].type, 'image');
});

test('解析不出来的方括号原样留在正文里', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    const text = '这条消息没有附件 [不存在的文件]';
    await executeCommand(host, text);
    const event = await waitFor(() => events.at(-1)?.event);

    assert.equal(event.message.length, 1);
    assert.equal(event.message[0].type, 'text');
    assert.equal(event.message[0].data.text, text, '不认的方括号不应被吃掉');
});

test('at / reply 的正文同样解析标记', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    const file = await makeFile(t, 'a.png', 'content');

    await executeCommand(host, `/at 20001 看 [${file}]`);
    const at = events.at(-1).event.message;
    assert.deepEqual(
        at.map((segment) => segment.type),
        ['mention', 'text', 'image']
    );

    await executeCommand(host, `/reply msg-1 [${file}] 收到`);
    const reply = events.at(-1).event.message;
    assert.deepEqual(
        reply.map((segment) => segment.type),
        ['reply', 'image', 'text']
    );
});

test('reset 重置模拟数据', async (t) => {
    const { adapter, host } = await setup();
    t.after(() => adapter.stop());

    await executeCommand(host, '/friend add 20999');
    assert.equal(adapter.world.hasFriend('20999'), true);

    await executeCommand(host, '/reset');
    assert.equal(adapter.world.hasFriend('20999'), false);
    assert.equal(adapter.world.listFriends().length, 2);
});

test('help 返回指令说明', async (t) => {
    const { adapter, host } = await setup();
    t.after(() => adapter.stop());

    const text = await executeCommand(host, '/help');
    assert.match(text, /\/cd group/);
    assert.match(text, /\/ev notice/);
    assert.match(text, /\/group notice/);
});

test('未知指令退化为消息，交给插件处理', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    // `/nope` 不是控制台指令，应原样作为消息上抛，而不是报错
    const feedback = await executeCommand(host, '/nope');
    // 入站日志由事件总线统一记录，控制台不再自己回显
    assert.equal(feedback, '', '控制台不重复回显入站消息');

    const event = events.at(-1).event;
    assert.equal(event.type, 'message');
    assert.equal(event.alt_message, '/nope');
});

test('/echo 这类插件命令不被控制台拦截', async (t) => {
    const { adapter, events, host } = await setup();
    t.after(() => adapter.stop());

    await executeCommand(host, '/echo hello');

    const event = events.at(-1).event;
    assert.equal(event.type, 'message');
    assert.equal(event.alt_message, '/echo hello', '应原样传给插件，而不是被解析为控制台指令');
});

// ── MockWorld 单元 ────────────────────────────────────────

test('MockWorld 默认数据与增删改', () => {
    const world = new MockWorld();

    assert.equal(world.listFriends().length, 2);
    assert.equal(world.listGroups().length, 2);
    assert.equal(world.listMembers('10001').length, 3);
    assert.equal(world.listNotices('10001').length, 1);

    assert.equal(world.addFriend('30001'), true);
    assert.equal(world.addFriend('30001'), false, '重复添加应返回 false');
    assert.equal(world.hasFriend('30001'), true);

    assert.equal(world.setGroupName('10001', '改名'), true);
    assert.equal(world.getGroup('10001').group_name, '改名');

    assert.equal(world.setMemberCard('10001', '20001', '片哥'), true);
    assert.equal(world.getMember('10001', '20001').card, '片哥');

    const notice = world.addNotice('10001', { content: '公告' });
    assert.ok(notice.notice_id);
    assert.equal(world.listNotices('10001').length, 2);
    assert.equal(world.removeNotice('10001', notice.notice_id), true);

    world.reset();
    assert.equal(world.listFriends().length, 2);
    assert.equal(world.listNotices('10001').length, 1);
});

// ── 世界状态序列化（供持久化） ──────────────────────────────

test('toJSON 只导出场景数据，不含运行时产物', () => {
    const world = new MockWorld();
    world.addFriend('30001', '新朋友', '备注');
    world.setGroupName('10001', '改名群');
    world.addMember('10001', '30002', { nickname: '新成员' });
    world.setMemberCard('10001', '20001', '片哥');
    world.setBan('10001', '20002', 60);
    const notice = world.addNotice('10001', { content: '临时公告' });
    world.recordMessage({
        detail_type: 'group',
        group_id: '10001',
        user_id: '20001',
        sender: { user_id: '20001' },
        message: [{ type: 'text', data: { text: 'hi' } }],
    });
    world.addLike('20001', 3);

    const snapshot = world.toJSON();
    assert.equal(snapshot.messages, undefined, '消息不落盘');
    assert.equal(snapshot.likes, undefined, '点赞不落盘');
    assert.equal(snapshot.requests, undefined, '请求不落盘');

    const restored = new MockWorld();
    assert.equal(restored.load(snapshot), true);

    assert.equal(restored.hasFriend('30001'), true);
    assert.equal(restored.getFriend('30001').nickname, '新朋友');
    assert.equal(restored.getGroup('10001').group_name, '改名群');
    assert.ok(restored.listMembers('10001').some((m) => m.user_id === '30002'));
    assert.equal(restored.getMember('10001', '20001').card, '片哥');
    assert.ok(restored.banRemain('10001', '20002') > 0, '禁言状态应保留');
    assert.ok(restored.listNotices('10001').some((n) => n.notice_id === notice.notice_id));
});

test('load 收到坏数据时退回默认世界，不抛错', () => {
    const world = new MockWorld();
    assert.equal(world.load(null), false);
    assert.equal(world.load({ friends: 'not-an-array' }), true, '结构宽松时仍可恢复');
    assert.equal(world.listFriends().length, 2, '坏字段被忽略，默认数据保留');
});

// ── 适配器持久化 ──────────────────────────────────────────

/** 启动一个持久化的适配器，返回它与控制台 host */
async function setupPersist(id) {
    const { context } = makeFakeContext({ adapterId: id });
    context.accounts = () => [{ ...ACCOUNT, id }];
    const adapter = new MockAdapter({ id, config: { demo: false, persist: true }, context });
    adapter.accounts = context.accounts;
    await adapter.start();
    adapter.console?.stop();
    adapter.console = null;
    return { adapter, host: adapter.consoleHostForTest() };
}

test('指令执行后立即落盘，重启后恢复场景', async (t) => {
    const id = 'persist-probe';
    const file = path.join(DATA_DIR, 'mock', `${id}.json`);
    t.after(async () => {
        await rm(path.dirname(file), { recursive: true, force: true });
    });
    await rm(file, { force: true });

    const first = await setupPersist(id);
    await executeCommand(first.host, '/friend add 40001 持久好友');
    await executeCommand(first.host, '/group create 40002 持久群');
    // 不调 stop，写完就应已落盘
    assert.equal(existsSync(file), true, '指令跑完即落盘');
    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(saved.world.messages, undefined, '插件侧消息不进盘');
    await first.adapter.stop();

    const second = await setupPersist(id);
    assert.equal(second.adapter.world.hasFriend('40001'), true, '好友应从盘恢复');
    assert.ok(
        second.adapter.world.listGroups().some((g) => String(g.group_id) === '40002'),
        '群应从盘恢复'
    );
    await second.adapter.stop();
});

test('会话状态落盘：切换到群聊后重启仍是群聊', async (t) => {
    const id = 'persist-context';
    const file = path.join(DATA_DIR, 'mock', `${id}.json`);
    t.after(async () => {
        await rm(path.dirname(file), { recursive: true, force: true });
    });
    await rm(file, { force: true });

    const first = await setupPersist(id);
    await executeCommand(first.host, '/cd group 10001');
    await executeCommand(first.host, '/as 20002');
    await first.adapter.stop();

    const second = await setupPersist(id);
    assert.equal(second.host.getContext().detailType, 'group');
    assert.equal(second.host.getContext().groupId, '10001');
    assert.equal(second.host.getSender(), '20002');
    await second.adapter.stop();
});

test('persist 关闭时不写盘', async (t) => {
    const file = path.join(DATA_DIR, 'mock', 'no-persist.json');
    await rm(file, { force: true });
    const adapter = new MockAdapter({
        id: 'no-persist',
        config: { demo: false, persist: false },
        context: makeFakeContext({ adapterId: 'no-persist' }).context,
    });
    await adapter.start();
    adapter.world.addFriend('40002');
    await adapter.stop();
    assert.equal(existsSync(file), false, '不应产生文件');
});
