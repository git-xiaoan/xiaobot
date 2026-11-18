import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { TelegramAdapter } from '../../src/adapters/telegram/index.js';
import { buildOutgoing, escapeHtml, segmentsFromMessage } from '../../src/adapters/telegram/mapping.js';
import { RetCode } from '../../src/shared/retcode.js';
import { makeFakeContext, waitFor } from '../helpers/adapter-harness.js';
import { runAdapterContract } from '../helpers/adapter-contract.js';

const TOKEN = '123:test-token';
const SELF_ID = 111;

/** 一条私聊 update */
function privateUpdate(overrides = {}) {
    return {
        update_id: 1,
        message: {
            message_id: 55,
            date: 1700000000,
            from: { id: 20002, is_bot: false, first_name: '用户', username: 'user02' },
            chat: { id: 20002, type: 'private', first_name: '用户' },
            text: 'hi',
            ...overrides,
        },
    };
}

/**
 * 本地假 Telegram Bot API
 *
 * 记录所有调用，按 `handlers` 覆盖默认行为，测试完全离线。
 */
function createFakeApi() {
    /** @type {Array<{ method: string, body: any }>} */
    const calls = [];
    /** @type {Map<string, (body: any) => any>} */
    const handlers = new Map();

    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
            const url = new URL(req.url ?? '/', 'http://localhost');
            const method = url.pathname.split('/').pop() ?? '';
            let body = {};
            const text = Buffer.concat(chunks).toString('utf8');
            if (text) {
                try {
                    body = JSON.parse(text);
                } catch {
                    body = {};
                }
            }
            calls.push({ method, body });

            const custom = handlers.get(method);
            const result = custom ? custom(body) : defaultResult(method, body);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result }));
        });
    });

    function defaultResult(method, body) {
        if (method === 'getMe') return { id: SELF_ID, is_bot: true, username: 'testbot', first_name: 'Test' };
        if (method === 'getUpdates') return [];
        if (method === 'getChat') {
            return body.chat_id && String(body.chat_id).startsWith('-')
                ? { id: Number(body.chat_id), type: 'supergroup', title: '示例群' }
                : { id: Number(body.chat_id), type: 'private', username: 'user02', first_name: '用户' };
        }
        if (method === 'getChatMember') return { user: { id: Number(body.user_id), first_name: '成员' } };
        return { message_id: 900 };
    }

    return {
        calls,
        handlers,
        start: () =>
            new Promise((resolve) => {
                server.listen(0, '127.0.0.1', () => {
                    const info = server.address();
                    resolve(`http://127.0.0.1:${info.port}`);
                });
            }),
        stop: () => new Promise((resolve) => server.close(() => resolve())),
        /** 清空调用记录，便于断言「这次只发生了某一次调用」 */
        reset() {
            calls.length = 0;
        },
        methods() {
            return calls.map((call) => call.method);
        },
    };
}

/** Webhook 模式的测试脚手架 */
async function createHarness() {
    const api = createFakeApi();
    const apiBase = await api.start();

    const { context, events, discovered } = makeFakeContext({ adapterId: 'tg' });
    const adapter = new TelegramAdapter({
        id: 'tg',
        config: {
            token: TOKEN,
            transport: 'webhook',
            api_base: apiBase,
            webhook: { host: '127.0.0.1', port: 0 },
        },
        context,
    });
    await adapter.start();

    // 等待 getMe 完成，确保 self 已就绪
    await waitFor(() => discovered.length > 0, { timeout: 3000, message: '未完成 getMe 账号发现' });

    const webhookUrl = `http://127.0.0.1:${adapter.listeningPort}/`;

    return {
        adapter,
        api,
        events,
        discovered,
        webhookUrl,
        async injectEvent(update) {
            const response = await fetch(webhookUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(update),
            });
            assert.equal(response.status, 200);
        },
        /** 假 API 的默认应答已足够；该方法保留给契约套件调用 */
        answer() {},
        async dispose() {
            await adapter.stop();
            await api.stop();
        },
    };
}

runAdapterContract({
    type: 'telegram',
    create: createHarness,
    sampleEvent: privateUpdate(),
    supportedAction: { action: 'send_message', params: { detail_type: 'private', user_id: '20002', message: 'hi' } },
});

// ── 入站映射 ─────────────────────────────────────────────

test('[telegram] 私聊文本消息映射为 message.private', async (t) => {
    const harness = await createHarness();
    t.after(() => harness.dispose());

    const before = harness.events.length;
    await harness.injectEvent(privateUpdate());
    const record = await waitFor(() => (harness.events.length > before ? harness.events[before] : null));

    const event = record.event;
    assert.equal(event.type, 'message');
    assert.equal(event.detail_type, 'private');
    assert.equal(event.self.user_id, String(SELF_ID));
    assert.equal(event.self.platform, 'telegram');
    assert.equal(event.message_id, '55');
    assert.equal(event.user_id, '20002');
    assert.deepEqual(event.message[0], { type: 'text', data: { text: 'hi' } });
    assert.equal(event.alt_message, 'hi');
});

test('[telegram] 群消息解析 text_mention 与 reply', async (t) => {
    const harness = await createHarness();
    t.after(() => harness.dispose());

    const before = harness.events.length;
    await harness.injectEvent({
        update_id: 2,
        message: {
            message_id: 66,
            date: 1700000001,
            from: { id: 20002, first_name: '用户' },
            chat: { id: -100123, type: 'supergroup', title: '示例群' },
            text: '你好 世界',
            entities: [{ type: 'text_mention', offset: 0, length: 2, user: { id: 777 } }],
            reply_to_message: { message_id: 65 },
        },
    });

    const record = await waitFor(() => (harness.events.length > before ? harness.events[before] : null));
    const event = record.event;

    assert.equal(event.detail_type, 'group');
    assert.equal(event.group_id, '-100123');
    assert.deepEqual(event.message[0], { type: 'reply', data: { message_id: '65' } });
    assert.deepEqual(event.message[1], { type: 'mention', data: { user_id: '777' } });
    assert.deepEqual(event.message[2], { type: 'text', data: { text: ' 世界' } });
});

test('[telegram] channel_post 映射为 message.channel', async (t) => {
    const harness = await createHarness();
    t.after(() => harness.dispose());

    const before = harness.events.length;
    await harness.injectEvent({
        update_id: 3,
        channel_post: {
            message_id: 77,
            date: 1700000002,
            chat: { id: -100999, type: 'channel', title: '公告频道' },
            text: '公告',
        },
    });

    const record = await waitFor(() => (harness.events.length > before ? harness.events[before] : null));
    const event = record.event;

    assert.equal(event.detail_type, 'channel');
    assert.equal(event.guild_id, '-100999');
    assert.equal(event.channel_id, '-100999');
    // 频道帖子没有 from，回退到 chat.id
    assert.equal(event.user_id, '-100999');
});

test('[telegram] 媒体与编辑标记', async (t) => {
    const harness = await createHarness();
    t.after(() => harness.dispose());

    const before = harness.events.length;
    await harness.injectEvent({
        update_id: 4,
        edited_message: {
            message_id: 88,
            date: 1700000003,
            from: { id: 20002, first_name: '用户' },
            chat: { id: 20002, type: 'private' },
            caption: '看图',
            photo: [
                { file_id: 'small', width: 90, height: 90 },
                { file_id: 'large', width: 800, height: 600 },
            ],
        },
    });

    const record = await waitFor(() => (harness.events.length > before ? harness.events[before] : null));
    const event = record.event;

    assert.equal(event['telegram.edited'], true);
    const image = event.message.find((segment) => segment.type === 'image');
    assert.equal(image.data.file_id, 'large', '应取像素面积最大的图片');
    assert.equal(event.message[0].data.text, '看图');
});

// ── 出站动作 ─────────────────────────────────────────────

test('[telegram] send_message 私聊文本调用 sendMessage', async (t) => {
    const harness = await createHarness();
    t.after(() => harness.dispose());

    harness.api.reset();
    const response = await harness.adapter.callAction({
        action: 'send_message',
        params: { detail_type: 'private', user_id: '20002', message: [{ type: 'text', data: { text: '你好' } }] },
        self: { platform: 'telegram', user_id: String(SELF_ID) },
    });

    assert.equal(response.status, 'ok');
    assert.equal(response.data.message_id, '900');

    const call = harness.api.calls.find((item) => item.method === 'sendMessage');
    assert.ok(call, '应调用 sendMessage');
    assert.equal(call.body.chat_id, '20002');
    assert.equal(call.body.text, '你好');
    assert.equal(call.body.parse_mode, 'HTML');
});

test('[telegram] 单图消息调用 sendPhoto', async (t) => {
    const harness = await createHarness();
    t.after(() => harness.dispose());

    harness.api.reset();
    const response = await harness.adapter.callAction({
        action: 'send_message',
        params: { detail_type: 'group', group_id: '-100123', message: [{ type: 'image', data: { file_id: 'f1' } }] },
        self: { platform: 'telegram', user_id: String(SELF_ID) },
    });

    assert.equal(response.status, 'ok');
    const call = harness.api.calls.find((item) => item.method === 'sendPhoto');
    assert.ok(call, '应调用 sendPhoto');
    assert.equal(call.body.chat_id, '-100123');
    assert.equal(call.body.photo, 'f1');
    assert.equal(
        harness.api.calls.some((item) => item.method === 'sendMessage'),
        false,
        '纯媒体时不应额外发一条文本'
    );
});

test('[telegram] 文本与媒体混排时先发文本再发媒体', async (t) => {
    const harness = await createHarness();
    t.after(() => harness.dispose());

    harness.api.reset();
    await harness.adapter.callAction({
        action: 'send_message',
        params: {
            detail_type: 'private',
            user_id: '20002',
            message: [
                { type: 'text', data: { text: '图来了' } },
                { type: 'image', data: { file_id: 'f1' } },
            ],
        },
        self: { platform: 'telegram', user_id: String(SELF_ID) },
    });

    assert.deepEqual(harness.api.methods(), ['sendMessage', 'sendPhoto']);
});

test('[telegram] mention 渲染为 tg:// 链接，mention_all 渲染为 @all', async (t) => {
    const harness = await createHarness();
    t.after(() => harness.dispose());

    harness.api.reset();
    await harness.adapter.callAction({
        action: 'send_message',
        params: {
            detail_type: 'private',
            user_id: '20002',
            message: [
                { type: 'mention', data: { user_id: '777' } },
                { type: 'text', data: { text: ' 你好' } },
                { type: 'mention_all', data: {} },
            ],
        },
        self: { platform: 'telegram', user_id: String(SELF_ID) },
    });

    const call = harness.api.calls.find((item) => item.method === 'sendMessage');
    assert.equal(call.body.text, '<a href="tg://user?id=777">@777</a> 你好@all');
});

// ── 撤回与缓存 ───────────────────────────────────────────

test('[telegram] delete_message 依赖 chat_id 缓存', async (t) => {
    const harness = await createHarness();
    t.after(() => harness.dispose());

    // 无缓存 → 10003
    const missing = await harness.adapter.callAction({
        action: 'delete_message',
        params: { message_id: '404404' },
        self: { platform: 'telegram', user_id: String(SELF_ID) },
    });
    assert.equal(missing.status, 'failed');
    assert.equal(missing.retcode, RetCode.BAD_PARAM);

    // 收消息后自动写入缓存 → 可撤回
    const before = harness.events.length;
    await harness.injectEvent(privateUpdate());
    await waitFor(() => harness.events.length > before);

    harness.api.reset();
    const deleted = await harness.adapter.callAction({
        action: 'delete_message',
        params: { message_id: '55' },
        self: { platform: 'telegram', user_id: String(SELF_ID) },
    });
    assert.equal(deleted.status, 'ok');
    const call = harness.api.calls.find((item) => item.method === 'deleteMessage');
    assert.equal(call.body.chat_id, '20002');
    assert.equal(call.body.message_id, 55);
});

// ── 查询动作 ─────────────────────────────────────────────

test('[telegram] 查询类动作字段映射', async (t) => {
    const harness = await createHarness();
    t.after(() => harness.dispose());

    const self = await harness.adapter.callAction({
        action: 'get_self_info',
        params: {},
        self: { platform: 'telegram', user_id: String(SELF_ID) },
    });
    assert.deepEqual(self.data, { user_id: String(SELF_ID), name: 'testbot' });

    const user = await harness.adapter.callAction({
        action: 'get_user_info',
        params: { user_id: '20002' },
        self: { platform: 'telegram', user_id: String(SELF_ID) },
    });
    assert.deepEqual(user.data, { user_id: '20002', name: 'user02' });

    const group = await harness.adapter.callAction({
        action: 'get_group_info',
        params: { group_id: '-100123' },
        self: { platform: 'telegram', user_id: String(SELF_ID) },
    });
    assert.deepEqual(group.data, { group_id: '-100123', group_name: '示例群' });

    const member = await harness.adapter.callAction({
        action: 'get_group_member_info',
        params: { group_id: '-100123', user_id: '20002' },
        self: { platform: 'telegram', user_id: String(SELF_ID) },
    });
    assert.deepEqual(member.data, { group_id: '-100123', user_id: '20002', nickname: '成员' });
});

test('[telegram] 未声明动作返回 10002，group 列表类动作不支持', async (t) => {
    const harness = await createHarness();
    t.after(() => harness.dispose());

    const response = await harness.adapter.callAction({
        action: 'get_friend_list',
        params: {},
        self: { platform: 'telegram', user_id: String(SELF_ID) },
    });
    assert.equal(response.retcode, RetCode.UNSUPPORTED_ACTION);
});

// ── Webhook 安全 ─────────────────────────────────────────

test('[telegram] secret_token 校验失败返回 401', async (t) => {
    const api = createFakeApi();
    const apiBase = await api.start();
    const { context } = makeFakeContext({ adapterId: 'tg-secret' });
    const adapter = new TelegramAdapter({
        id: 'tg-secret',
        config: {
            token: TOKEN,
            transport: 'webhook',
            api_base: apiBase,
            webhook: { host: '127.0.0.1', port: 0, secret_token: 's3cret' },
        },
        context,
    });
    await adapter.start();
    t.after(async () => {
        await adapter.stop();
        await api.stop();
    });

    const url = `http://127.0.0.1:${adapter.listeningPort}/`;

    const wrong = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 'nope' },
        body: JSON.stringify(privateUpdate()),
    });
    assert.equal(wrong.status, 401);

    const right = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': 's3cret' },
        body: JSON.stringify(privateUpdate()),
    });
    assert.equal(right.status, 200);
});

test('[telegram] 非 POST 请求返回 405', async (t) => {
    const harness = await createHarness();
    t.after(() => harness.dispose());

    const response = await fetch(harness.webhookUrl, { method: 'GET' });
    assert.equal(response.status, 405);
});

// ── 纯函数单测 ───────────────────────────────────────────

test('[telegram] escapeHtml 转义特殊字符', () => {
    assert.equal(escapeHtml('<a href="x">&'), '&lt;a href="x"&gt;&amp;');
});

test('[telegram] buildOutgoing 收集 reply 与媒体', () => {
    const result = buildOutgoing([
        { type: 'reply', data: { message_id: '9' } },
        { type: 'text', data: { text: 'hi' } },
        { type: 'voice', data: { file_id: 'v1' } },
    ]);
    assert.equal(result.replyTo, '9');
    assert.equal(result.text, 'hi');
    assert.deepEqual(result.media, [{ kind: 'voice', data: { voice: 'v1' } }]);
});

test('[telegram] buildOutgoing 拒绝未知消息段', () => {
    assert.throws(
        () => buildOutgoing([{ type: 'unknown.seg', data: {} }]),
        (error) => error.retcode === RetCode.UNSUPPORTED_SEGMENT
    );
});

test('[telegram] segmentsFromMessage 处理贴纸与位置', () => {
    const segments = segmentsFromMessage({
        sticker: { file_id: 'st', emoji: '😀' },
        location: { latitude: 1.5, longitude: 2.5, address: '某地' },
    });

    const sticker = segments.find((segment) => segment.type === 'telegram.sticker');
    assert.equal(sticker.data.file_id, 'st');
    assert.equal(sticker.data.emoji, '😀');

    const location = segments.find((segment) => segment.type === 'location');
    assert.deepEqual(location.data, { latitude: 1.5, longitude: 2.5, title: '', content: '某地' });
});
