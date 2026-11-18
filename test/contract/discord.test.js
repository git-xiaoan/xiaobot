import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { DiscordAdapter } from '../../src/adapters/discord/index.js';
import { validateEvent } from '../../src/event/validate.js';
import { RetCode } from '../../src/shared/retcode.js';
import { makeFakeContext, waitFor } from '../helpers/adapter-harness.js';
import { runAdapterContract } from '../helpers/adapter-contract.js';

const API_PREFIX = '/api/v10';
const SELF = { platform: 'discord', user_id: '999' };

const SAMPLE_EVENT = {
    t: 'MESSAGE_CREATE',
    d: {
        id: 'contract-msg',
        channel_id: '555',
        guild_id: 'g1',
        content: 'hi',
        author: { id: '123', username: 'alice' },
    },
};

// ── 假 Discord REST 服务 ───────────────────────────────────

/**
 * 根据请求返回固定响应，模拟 Discord API 的最小集合
 * @param {string} method
 * @param {string} pathname
 * @param {any} body
 */
function respondApi(method, pathname, body) {
    if (method === 'POST' && pathname === `${API_PREFIX}/channels/555/messages`) {
        return { status: 200, payload: { id: 'm-555', timestamp: '2024-01-01T00:00:00.000Z' } };
    }
    if (method === 'POST' && pathname === `${API_PREFIX}/users/@me/channels`) {
        return { status: 200, payload: { id: 'dm-chan' } };
    }
    if (method === 'POST' && pathname === `${API_PREFIX}/channels/dm-chan/messages`) {
        return { status: 200, payload: { id: 'm-dm', timestamp: '2024-01-01T00:00:00.000Z' } };
    }
    if (method === 'GET' && pathname === `${API_PREFIX}/users/@me`) {
        return { status: 200, payload: { id: '999', username: 'xiaobot', global_name: '小机器人' } };
    }
    if (method === 'GET' && pathname === `${API_PREFIX}/users/123`) {
        return { status: 200, payload: { id: '123', username: 'alice' } };
    }
    if (method === 'GET' && pathname === `${API_PREFIX}/users/@me/guilds`) {
        return { status: 200, payload: [{ id: 'g1', name: 'Guild One' }] };
    }
    if (method === 'GET' && pathname === `${API_PREFIX}/guilds/g1`) {
        return { status: 200, payload: { id: 'g1', name: 'Guild One' } };
    }
    if (method === 'GET' && pathname === `${API_PREFIX}/guilds/g1/members`) {
        return { status: 200, payload: [{ nick: 'Alice', user: { id: '123', username: 'alice' } }] };
    }
    if (method === 'GET' && pathname === `${API_PREFIX}/guilds/g1/members/123`) {
        return { status: 200, payload: { nick: 'Alice', user: { id: '123', username: 'alice' } } };
    }
    if (method === 'PATCH' && pathname === `${API_PREFIX}/guilds/g1`) {
        return { status: 200, payload: { id: 'g1', name: body?.name ?? '' } };
    }
    if (method === 'DELETE' && pathname.startsWith(`${API_PREFIX}/channels/`)) {
        return { status: 204, payload: null };
    }
    if (method === 'DELETE' && pathname === `${API_PREFIX}/users/@me/guilds/g1`) {
        return { status: 204, payload: null };
    }
    return { status: 404, payload: { message: 'Unknown endpoint', code: 0 } };
}

/** 启动假 REST 服务，记录收到的请求 */
async function startFakeRest() {
    /** @type {Array<{ method: string, path: string, body: any }>} */
    const requests = [];

    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let body = null;
            if (raw.trim()) {
                try {
                    body = JSON.parse(raw);
                } catch {
                    body = raw;
                }
            }

            const url = new URL(req.url ?? '/', 'http://localhost');
            requests.push({ method: req.method, path: url.pathname, query: url.search, body });

            const { status, payload } = respondApi(req.method, url.pathname, body);
            if (status === 204 || payload === null) {
                res.writeHead(status).end();
                return;
            }
            const text = JSON.stringify(payload);
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(text);
        });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}${API_PREFIX}`;

    return {
        base,
        requests,
        async close() {
            await new Promise((resolve) => server.close(resolve));
        },
    };
}

// ── 假 Discord Gateway ─────────────────────────────────────

/** 启动假 Gateway：hello → 收 identify → READY */
async function startFakeGateway() {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise((resolve) => server.once('listening', resolve));

    /** @type {WebSocket | null} */
    let peer = null;
    /** @type {any} */
    let identify = null;

    server.on('connection', (socket) => {
        peer = socket;

        socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 45000 } }));

        socket.on('message', (data) => {
            const packet = JSON.parse(data.toString());
            if (packet.op === 1) return;

            if (packet.op === 2) {
                identify = packet.d;
                socket.send(JSON.stringify({ op: 11 }));
                socket.send(
                    JSON.stringify({
                        op: 0,
                        s: 1,
                        t: 'READY',
                        d: { user: { id: '999', username: 'bot' } },
                    })
                );
            }
        });

        socket.on('error', () => {});
    });

    return {
        port: server.address().port,
        get identify() {
            return identify;
        },
        async waitForPeer() {
            await waitFor(() => peer, { message: '假 Gateway 未收到连接' });
        },
        /** 推送一条 dispatch 事件 */
        send(t, d) {
            if (!peer || peer.readyState !== WebSocket.OPEN) throw new Error('假 Gateway 尚未连接');
            peer.send(JSON.stringify({ op: 0, s: 2, t, d }));
        },
        async close() {
            for (const client of server.clients) {
                client.terminate();
            }
            await new Promise((resolve) => server.close(resolve));
        },
    };
}

// ── 脚手架 ─────────────────────────────────────────────────

/** gateway 模式的完整脚手架 */
async function createGatewayHarness() {
    const rest = await startFakeRest();
    const gateway = await startFakeGateway();
    const { context, events, discovered, statuses } = makeFakeContext();

    const adapter = new DiscordAdapter({
        id: 'discord',
        config: {
            token: 'test-token',
            transport: 'gateway',
            api_base: rest.base,
            gateway_url: `ws://127.0.0.1:${gateway.port}/?v=10&encoding=json`,
            reconnect: { enabled: false },
        },
        context,
    });

    await adapter.start();
    await gateway.waitForPeer();
    await waitFor(() => discovered.length > 0, { message: 'Discord 账号未被自动发现' });

    return {
        adapter,
        events,
        discovered,
        statuses,
        rest,
        gateway,
        injectEvent(input, data) {
            if (typeof input === 'string') {
                gateway.send(input, data);
                return;
            }
            gateway.send(input.t, input.d);
        },
        answer() {},
        async dispose() {
            await adapter.stop();
            await gateway.close();
            await rest.close();
        },
    };
}

// ── 通用契约 ───────────────────────────────────────────────

runAdapterContract({
    type: 'discord',
    create: createGatewayHarness,
    sampleEvent: SAMPLE_EVENT,
    supportedAction: { action: 'send_message', params: { detail_type: 'channel', channel_id: '555', message: 'hi' } },
});

// ── 入站映射 ───────────────────────────────────────────────

test('[discord] READY 后自动发现账号并发送 identify', async () => {
    const harness = await createGatewayHarness();
    try {
        assert.deepEqual(harness.discovered[0], SELF);

        const accounts = await harness.adapter.listAccounts();
        assert.equal(accounts.length, 1);
        assert.deepEqual(accounts[0].self, SELF);
        assert.equal(accounts[0].online, true);

        assert.equal(harness.gateway.identify.token, 'test-token');
        assert.equal(harness.gateway.identify.intents, 37379);
        assert.equal(harness.gateway.identify.properties.browser, 'xiaobot');
    } finally {
        await harness.dispose();
    }
});

test('[discord] MESSAGE_CREATE（频道）映射为 message.channel', async () => {
    const harness = await createGatewayHarness();
    try {
        harness.injectEvent('MESSAGE_CREATE', {
            id: 'msg-1',
            guild_id: 'g1',
            channel_id: 'c1',
            content: 'hi <@123> <@&456> <#789> <a:dance:222>',
            author: { id: '123', username: 'alice' },
            referenced_message: { id: 'orig-1', author: { id: '999' } },
            attachments: [
                {
                    id: 'att-1',
                    url: 'https://cdn.example/a.png',
                    content_type: 'image/png',
                    filename: 'a.png',
                },
                {
                    id: 'att-2',
                    url: 'https://cdn.example/b.pdf',
                    content_type: 'application/pdf',
                    filename: 'b.pdf',
                },
            ],
        });

        const record = await waitFor(() => harness.events.find((item) => item.event.message_id === 'msg-1'));
        const event = record.event;

        assert.equal(validateEvent(event).ok, true);
        assert.equal(event.type, 'message');
        assert.equal(event.detail_type, 'channel');
        assert.equal(event.sub_type, '');
        assert.equal(event.guild_id, 'g1');
        assert.equal(event.channel_id, 'c1');
        assert.equal(event.user_id, '123');
        assert.equal(event.alt_message.length > 0, true);

        assert.deepEqual(
            event.message.map((segment) => segment.type),
            [
                'reply',
                'text',
                'mention',
                'text',
                'discord.role_mention',
                'text',
                'discord.channel_mention',
                'text',
                'discord.emoji',
                'image',
                'file',
            ]
        );
        assert.deepEqual(event.message[0].data, { message_id: 'orig-1', user_id: '999' });
        assert.deepEqual(event.message[2].data, { user_id: '123' });
        assert.deepEqual(event.message[4].data, { role_id: '456' });
        assert.deepEqual(event.message[6].data, { channel_id: '789' });
        assert.equal(event.message[8].data.emoji_id, '222');
        assert.equal(event.message[8].data.animated, true);
        assert.equal(event.message[9].data.file_id, 'https://cdn.example/a.png');
        assert.equal(event.message[10].data.file_id, 'https://cdn.example/b.pdf');
        assert.equal(event.message[10].data.name, 'b.pdf');
    } finally {
        await harness.dispose();
    }
});

test('[discord] MESSAGE_CREATE（私信）映射为 message.private', async () => {
    const harness = await createGatewayHarness();
    try {
        harness.injectEvent('MESSAGE_CREATE', {
            id: 'dm-1',
            channel_id: 'dm-chan',
            content: 'hello',
            author: { id: '123', username: 'alice' },
        });

        const record = await waitFor(() => harness.events.find((item) => item.event.message_id === 'dm-1'));
        const event = record.event;

        assert.equal(validateEvent(event).ok, true);
        assert.equal(event.detail_type, 'private');
        assert.equal(event.user_id, '123');
        assert.equal(event.guild_id, undefined);
        assert.equal(event['discord.channel_id'], 'dm-chan');
        assert.deepEqual(event.message, [{ type: 'text', data: { text: 'hello' } }]);
    } finally {
        await harness.dispose();
    }
});

test('[discord] GUILD_MEMBER_ADD 映射为 group_member_increase', async () => {
    const harness = await createGatewayHarness();
    try {
        harness.injectEvent('GUILD_MEMBER_ADD', {
            guild_id: 'g1',
            user: { id: '123', username: 'alice' },
        });

        const record = await waitFor(() =>
            harness.events.find((item) => item.event.detail_type === 'group_member_increase')
        );
        const event = record.event;

        assert.equal(validateEvent(event).ok, true);
        assert.equal(event.type, 'notice');
        assert.equal(event.sub_type, 'join');
        assert.equal(event.group_id, 'g1');
        assert.equal(event.user_id, '123');
    } finally {
        await harness.dispose();
    }
});

test('[discord] GUILD_MEMBER_REMOVE 映射为 group_member_decrease', async () => {
    const harness = await createGatewayHarness();
    try {
        harness.injectEvent('GUILD_MEMBER_REMOVE', {
            guild_id: 'g1',
            user: { id: '123', username: 'alice' },
        });

        const record = await waitFor(() =>
            harness.events.find((item) => item.event.detail_type === 'group_member_decrease')
        );
        const event = record.event;

        assert.equal(validateEvent(event).ok, true);
        assert.equal(event.type, 'notice');
        assert.equal(event.sub_type, 'leave');
        assert.equal(event.group_id, 'g1');
        assert.equal(event.user_id, '123');
    } finally {
        await harness.dispose();
    }
});

test('[discord] MESSAGE_DELETE 映射为扩展 notice', async () => {
    const harness = await createGatewayHarness();
    try {
        harness.injectEvent('MESSAGE_DELETE', { id: 'msg-9', channel_id: 'c1', guild_id: 'g1' });

        const record = await waitFor(() =>
            harness.events.find((item) => item.event.detail_type === 'discord.message_delete')
        );
        const event = record.event;

        assert.equal(validateEvent(event).ok, true);
        assert.equal(event.type, 'notice');
        assert.equal(event.channel_id, 'c1');
        assert.equal(event.message_id, 'msg-9');
    } finally {
        await harness.dispose();
    }
});

// ── 出站动作 ───────────────────────────────────────────────

test('[discord] send_message(channel) 调用正确的 REST 路径', async () => {
    const harness = await createGatewayHarness();
    try {
        harness.rest.requests.length = 0;

        const response = await harness.adapter.callAction({
            action: 'send_message',
            params: { detail_type: 'channel', channel_id: '555', message: 'hello' },
            self: SELF,
        });

        assert.equal(response.status, 'ok');
        assert.equal(response.data.message_id, 'm-555');

        const request = harness.rest.requests.at(-1);
        assert.equal(request.method, 'POST');
        assert.equal(request.path, `${API_PREFIX}/channels/555/messages`);
        assert.deepEqual(request.body, { content: 'hello' });
    } finally {
        await harness.dispose();
    }
});

test('[discord] send_message(private) 先创建 DM 再发消息，并复用缓存', async () => {
    const harness = await createGatewayHarness();
    try {
        harness.rest.requests.length = 0;

        const first = await harness.adapter.callAction({
            action: 'send_message',
            params: { detail_type: 'private', user_id: '123', message: 'hi' },
            self: SELF,
        });
        assert.equal(first.status, 'ok');
        assert.equal(first.data.message_id, 'm-dm');

        assert.deepEqual(
            harness.rest.requests.map((item) => item.path),
            [`${API_PREFIX}/users/@me/channels`, `${API_PREFIX}/channels/dm-chan/messages`]
        );
        assert.deepEqual(harness.rest.requests[0].body, { recipient_id: '123' });

        // 第二次应命中 context.storage 中的 DM 缓存
        harness.rest.requests.length = 0;
        const second = await harness.adapter.callAction({
            action: 'send_message',
            params: { detail_type: 'private', user_id: '123', message: 'again' },
            self: SELF,
        });
        assert.equal(second.status, 'ok');
        assert.deepEqual(
            harness.rest.requests.map((item) => item.path),
            [`${API_PREFIX}/channels/dm-chan/messages`]
        );
    } finally {
        await harness.dispose();
    }
});

test('[discord] send_message 拒绝 group 与超长内容截断', async () => {
    const harness = await createGatewayHarness();
    try {
        const group = await harness.adapter.callAction({
            action: 'send_message',
            params: { detail_type: 'group', group_id: 'g1', message: 'hi' },
            self: SELF,
        });
        assert.equal(group.status, 'failed');
        assert.equal(group.retcode, RetCode.UNSUPPORTED_PARAM);

        harness.rest.requests.length = 0;
        const long = await harness.adapter.callAction({
            action: 'send_message',
            params: { detail_type: 'channel', channel_id: '555', message: 'a'.repeat(2500) },
            self: SELF,
        });
        assert.equal(long.status, 'ok');

        const request = harness.rest.requests.at(-1);
        assert.equal(request.body.content.length, 2000);
    } finally {
        await harness.dispose();
    }
});

test('[discord] delete_message 使用 message_id → channel_id 缓存', async () => {
    const harness = await createGatewayHarness();
    try {
        await harness.adapter.callAction({
            action: 'send_message',
            params: { detail_type: 'channel', channel_id: '555', message: 'to delete' },
            self: SELF,
        });

        harness.rest.requests.length = 0;
        const response = await harness.adapter.callAction({
            action: 'delete_message',
            params: { message_id: 'm-555' },
            self: SELF,
        });

        assert.equal(response.status, 'ok');
        assert.equal(harness.rest.requests.at(-1).method, 'DELETE');
        assert.equal(harness.rest.requests.at(-1).path, `${API_PREFIX}/channels/555/messages/m-555`);

        const missing = await harness.adapter.callAction({
            action: 'delete_message',
            params: { message_id: 'unknown' },
            self: SELF,
        });
        assert.equal(missing.status, 'failed');
        assert.equal(missing.retcode, RetCode.BAD_PARAM);
    } finally {
        await harness.dispose();
    }
});

test('[discord] get_self_info 与 get_group_list 返回映射后的数据', async () => {
    const harness = await createGatewayHarness();
    try {
        const self = await harness.adapter.callAction({ action: 'get_self_info', params: {}, self: SELF });
        assert.equal(self.status, 'ok');
        assert.deepEqual(self.data, { user_id: '999', name: '小机器人' });

        const groups = await harness.adapter.callAction({ action: 'get_group_list', params: {}, self: SELF });
        assert.equal(groups.status, 'ok');
        assert.deepEqual(groups.data, [{ group_id: 'g1', group_name: 'Guild One' }]);
    } finally {
        await harness.dispose();
    }
});
