import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { QqGuildAdapter, DEFAULT_INTENTS } from '../../src/adapters/qqguild/index.js';
import { RetCode } from '../../src/shared/retcode.js';
import { makeFakeContext, waitFor } from '../helpers/adapter-harness.js';
import { runAdapterContract } from '../helpers/adapter-contract.js';

const APP_ID = 'app-123';
const SECRET = 'secret-abc';
const SELF = { platform: 'qqguild', user_id: '888' };

/** 假 QQ 开放平台 REST 服务 */
async function startFakeApi() {
    const requests = [];

    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let body = null;
            try {
                body = raw ? JSON.parse(raw) : null;
            } catch {
                body = raw;
            }

            const url = new URL(req.url ?? '/', 'http://127.0.0.1');
            requests.push({
                method: req.method,
                path: url.pathname,
                search: url.search,
                body,
                headers: req.headers,
            });
            respond(req.method, url.pathname, res);
        });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    return {
        base: `http://127.0.0.1:${port}`,
        requests,
        async close() {
            server.closeAllConnections?.();
            await new Promise((resolve) => server.close(resolve));
        },
    };
}

function sendJson(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
}

function respond(method, path, res) {
    if (method === 'POST' && path === '/app/getAppAccessToken') {
        sendJson(res, 200, { access_token: 'access-token-test', expires_in: 7200 });
        return;
    }
    if (method === 'GET' && path === '/users/@me') {
        sendJson(res, 200, { id: '888', username: '频道机器人', bot: true });
        return;
    }
    if (method === 'GET' && path === '/users/@me/guilds') {
        sendJson(res, 200, [{ id: 'g1', name: '测试频道' }]);
        return;
    }
    if (method === 'GET' && path === '/guilds/g1') {
        sendJson(res, 200, { id: 'g1', name: '测试频道' });
        return;
    }
    if (method === 'GET' && path === '/guilds/g1/members/u1') {
        sendJson(res, 200, { user: { id: 'u1', username: '小明' }, nick: '小明' });
        return;
    }
    if (method === 'GET' && path === '/guilds/g1/members') {
        sendJson(res, 200, [{ user: { id: 'u1', username: '小明' }, nick: '小明' }]);
        return;
    }
    if (method === 'POST' && path === '/channels/c1/messages') {
        sendJson(res, 200, { id: 'm-sent-1', timestamp: '2026-01-01T00:00:00.000Z' });
        return;
    }
    if (method === 'POST' && path === '/v2/users/u1/messages') {
        sendJson(res, 200, { id: 'dm-sent-1', timestamp: '2026-01-01T00:00:00.000Z' });
        return;
    }
    if (method === 'DELETE' && path === '/channels/c1/messages/m-sent-1') {
        res.writeHead(204).end();
        return;
    }
    sendJson(res, 404, { code: 404, message: 'not found' });
}

/** 假 QQ 频道网关 */
async function startFakeGateway(options = {}) {
    const heartbeatInterval = options.heartbeatInterval ?? 45_000;
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;

    const identifies = [];
    const heartbeats = [];
    /** @type {import('ws').WebSocket | null} */
    let peer = null;

    server.on('connection', (socket) => {
        peer = socket;
        socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: heartbeatInterval } }));

        socket.on('message', (data) => {
            let payload;
            try {
                payload = JSON.parse(data.toString());
            } catch {
                return;
            }

            if (payload.op === 2) {
                identifies.push(payload);
                socket.send(JSON.stringify({ op: 11 }));
                socket.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { user: { id: '888', username: 'bot' } } }));
                return;
            }
            if (payload.op === 1) {
                heartbeats.push(payload);
                socket.send(JSON.stringify({ op: 11 }));
            }
        });
    });

    return {
        url: `ws://127.0.0.1:${port}`,
        identifies,
        heartbeats,
        push(t, d, s) {
            if (!peer) throw new Error('假网关还没有连接');
            peer.send(JSON.stringify({ op: 0, t, s, d }));
        },
        async close() {
            for (const client of server.clients) {
                client.terminate();
            }
            await new Promise((resolve) => server.close(resolve));
        },
    };
}

/** 组装「假开放平台 + 假网关 + 适配器」 */
async function createHarness(options = {}) {
    const api = await startFakeApi();
    const gateway = await startFakeGateway({ heartbeatInterval: options.heartbeatInterval });
    const { context, events, discovered, statuses } = makeFakeContext({ adapterId: 'qqg' });

    const adapter = new QqGuildAdapter({
        id: 'qqg',
        config: {
            app_id: APP_ID,
            secret: SECRET,
            api_base: api.base,
            token_url: `${api.base}/app/getAppAccessToken`,
            gateway_url: gateway.url,
            reconnect: { enabled: false },
        },
        context,
    });
    await adapter.start();

    return {
        adapter,
        api,
        gateway,
        events,
        discovered,
        statuses,
        /** 契约测试注入的是网关 dispatch，而不是已归一化事件 */
        injectEvent: async (dispatch) => gateway.push(dispatch.t, dispatch.d, dispatch.s ?? 2),
        answer: () => {},
        async dispose() {
            await adapter.stop();
            await gateway.close();
            await api.close();
        },
    };
}

// ── 通用契约 ────────────────────────────────────────────────

runAdapterContract({
    type: 'qqguild',
    create: createHarness,
    sampleEvent: {
        t: 'AT_MESSAGE_CREATE',
        s: 2,
        d: {
            id: 'contract-msg-1',
            guild_id: 'g1',
            channel_id: 'c1',
            author: { id: 'u1', username: '甲' },
            content: 'hello',
            timestamp: '2026-01-01T00:00:00.000Z',
        },
    },
    supportedAction: {
        action: 'send_message',
        params: {
            detail_type: 'channel',
            channel_id: 'c1',
            message: [{ type: 'text', data: { text: 'hi' } }],
        },
    },
});

// ── 凭证与账号发现 ──────────────────────────────────────────

test('[qqguild] 凭证请求包含 appId 与 clientSecret', async () => {
    const harness = await createHarness();
    try {
        const request = harness.api.requests.find((item) => item.path === '/app/getAppAccessToken');
        assert.ok(request, '应当请求凭证接口');
        assert.equal(request.method, 'POST');
        assert.equal(request.body.appId, APP_ID);
        assert.equal(request.body.clientSecret, SECRET);
    } finally {
        await harness.dispose();
    }
});

test('[qqguild] READY 后自动发现账号并发送正确的 identify', async () => {
    const harness = await createHarness();
    try {
        await waitFor(() => harness.discovered.length > 0, { message: '未发现账号' });
        assert.deepEqual(harness.discovered[0], SELF);

        const accounts = await harness.adapter.listAccounts();
        assert.equal(accounts.length, 1);
        assert.equal(accounts[0].online, true);
        assert.deepEqual(accounts[0].self, SELF);

        const identify = harness.gateway.identifies[0];
        assert.ok(identify, '应当发送 identify');
        assert.equal(identify.op, 2);
        assert.match(identify.d.token, /^QQBot /);
        assert.equal(identify.d.intents, DEFAULT_INTENTS);
        assert.deepEqual(identify.d.shard, [0, 1]);
    } finally {
        await harness.dispose();
    }
});

// ── 入站映射 ────────────────────────────────────────────────

test('[qqguild] AT_MESSAGE_CREATE 映射为频道消息并解析 mention', async () => {
    const harness = await createHarness();
    try {
        harness.gateway.push(
            'AT_MESSAGE_CREATE',
            {
                id: 'msg-1',
                guild_id: 'g1',
                channel_id: 'c1',
                author: { id: 'u9', username: '甲' },
                content: '<@!888> 你好 <@!123> <#456>',
                timestamp: '2026-01-01T00:00:00.000Z',
            },
            2
        );

        const record = await waitFor(() => harness.events.find((item) => item.event.message_id === 'msg-1'));
        const event = record.event;
        assert.equal(event.type, 'message');
        assert.equal(event.detail_type, 'channel');
        assert.equal(event.sub_type, '');
        assert.equal(event.guild_id, 'g1');
        assert.equal(event.channel_id, 'c1');
        assert.equal(event.user_id, 'u9');
        assert.equal(event.time, Date.parse('2026-01-01T00:00:00.000Z') / 1000);
        assert.deepEqual(event.message[0], { type: 'mention', data: { user_id: '888' } });
        assert.ok(event.message.some((seg) => seg.type === 'mention' && seg.data.user_id === '123'));
        assert.ok(event.message.some((seg) => seg.type === 'qqguild.channel_mention' && seg.data.channel_id === '456'));
        assert.match(event.alt_message, /@888/);
    } finally {
        await harness.dispose();
    }
});

test('[qqguild] 无私信 guild_id 的 MESSAGE_CREATE 映射为私信', async () => {
    const harness = await createHarness();
    try {
        harness.gateway.push(
            'MESSAGE_CREATE',
            {
                id: 'dm-1',
                channel_id: 'dm-c1',
                author: { id: 'u9', username: '乙' },
                content: '私信内容',
                timestamp: '2026-01-01T00:00:00.000Z',
            },
            3
        );

        const record = await waitFor(() => harness.events.find((item) => item.event.message_id === 'dm-1'));
        const event = record.event;
        assert.equal(event.detail_type, 'private');
        assert.equal(event.sub_type, 'qqguild.dm');
        assert.equal(event.user_id, 'u9');
        assert.equal(event.guild_id, undefined);
        assert.equal(event['qqguild.channel_id'], 'dm-c1');
        assert.equal(event.alt_message, '私信内容');
    } finally {
        await harness.dispose();
    }
});

test('[qqguild] 频道成员增减与消息删除映射为通知事件', async () => {
    const harness = await createHarness();
    try {
        harness.gateway.push('GUILD_MEMBER_ADD', { guild_id: 'g1', user: { id: 'u9' } }, 2);
        const joined = await waitFor(() =>
            harness.events.find(
                (item) => item.event.type === 'notice' && item.event.detail_type === 'group_member_increase'
            )
        );
        assert.equal(joined.event.sub_type, 'join');
        assert.equal(joined.event.group_id, 'g1');
        assert.equal(joined.event.user_id, 'u9');

        harness.gateway.push('GUILD_MEMBER_REMOVE', { guild_id: 'g1', user: { id: 'u9' } }, 3);
        const left = await waitFor(() =>
            harness.events.find(
                (item) => item.event.type === 'notice' && item.event.detail_type === 'group_member_decrease'
            )
        );
        assert.equal(left.event.sub_type, 'leave');
        assert.equal(left.event.group_id, 'g1');

        harness.gateway.push(
            'MESSAGE_DELETE',
            { guild_id: 'g1', channel_id: 'c1', message_id: 'msg-1', op_user_id: 'u9' },
            4
        );
        const removed = await waitFor(() =>
            harness.events.find((item) => item.event.detail_type === 'qqguild.message_delete')
        );
        assert.equal(removed.event.channel_id, 'c1');
        assert.equal(removed.event.message_id, 'msg-1');
        assert.equal(removed.event.user_id, 'u9');
    } finally {
        await harness.dispose();
    }
});

test('[qqguild] 未识别事件被忽略', async () => {
    const harness = await createHarness();
    try {
        const before = harness.events.length;
        harness.gateway.push('GUILD_CREATE', { id: 'g1' }, 2);
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.equal(harness.events.length, before);
    } finally {
        await harness.dispose();
    }
});

// ── 出站动作 ────────────────────────────────────────────────

test('[qqguild] send_message(channel) 拼接文本与 mention', async () => {
    const harness = await createHarness();
    try {
        const response = await harness.adapter.callAction({
            action: 'send_message',
            params: {
                detail_type: 'channel',
                channel_id: 'c1',
                message: [
                    { type: 'text', data: { text: 'hello' } },
                    { type: 'mention', data: { user_id: '123' } },
                    { type: 'mention_all', data: {} },
                ],
            },
            self: SELF,
        });

        assert.equal(response.status, 'ok');
        assert.equal(response.data.message_id, 'm-sent-1');

        const request = harness.api.requests.find(
            (item) => item.method === 'POST' && item.path === '/channels/c1/messages'
        );
        assert.ok(request, '应当调用频道消息接口');
        assert.equal(request.body.content, 'hello<@!123><@everyone>');
        assert.match(String(request.headers.authorization), /^Bot app-123\.access-token-test$/);
        assert.equal(request.headers['x-union-appid'], APP_ID);
    } finally {
        await harness.dispose();
    }
});

test('[qqguild] send_message(private) 调用 QQ 私信接口', async () => {
    const harness = await createHarness();
    try {
        const response = await harness.adapter.callAction({
            action: 'send_message',
            params: {
                detail_type: 'private',
                user_id: 'u1',
                message: 'hi',
            },
            self: SELF,
        });

        assert.equal(response.status, 'ok');
        assert.equal(response.data.message_id, 'dm-sent-1');

        const request = harness.api.requests.find(
            (item) => item.method === 'POST' && item.path === '/v2/users/u1/messages'
        );
        assert.ok(request, '应当调用私信接口');
        assert.equal(request.body.content, 'hi');
        assert.equal(request.body.msg_type, 0);
    } finally {
        await harness.dispose();
    }
});

test('[qqguild] 不支持群聊、未知 detail_type 与非 URL 媒体', async () => {
    const harness = await createHarness();
    try {
        const group = await harness.adapter.callAction({
            action: 'send_message',
            params: { detail_type: 'group', group_id: 'g1', message: 'hi' },
            self: SELF,
        });
        assert.equal(group.status, 'failed');
        assert.equal(group.retcode, RetCode.UNSUPPORTED_PARAM);

        const unknown = await harness.adapter.callAction({
            action: 'send_message',
            params: { detail_type: 'unknown', message: 'hi' },
            self: SELF,
        });
        assert.equal(unknown.retcode, RetCode.UNSUPPORTED_PARAM);

        const media = await harness.adapter.callAction({
            action: 'send_message',
            params: {
                detail_type: 'channel',
                channel_id: 'c1',
                message: [{ type: 'image', data: { file_id: 'not-a-url' } }],
            },
            self: SELF,
        });
        assert.equal(media.status, 'failed');
        assert.equal(media.retcode, RetCode.UNSUPPORTED_SEGMENT);
    } finally {
        await harness.dispose();
    }
});

test('[qqguild] delete_message 使用缓存中的 channel_id', async () => {
    const harness = await createHarness();
    try {
        const sent = await harness.adapter.callAction({
            action: 'send_message',
            params: {
                detail_type: 'channel',
                channel_id: 'c1',
                message: [{ type: 'text', data: { text: '待撤回' } }],
            },
            self: SELF,
        });
        assert.equal(sent.status, 'ok');

        const deleted = await harness.adapter.callAction({
            action: 'delete_message',
            params: { message_id: 'm-sent-1' },
            self: SELF,
        });
        assert.equal(deleted.status, 'ok');

        const request = harness.api.requests.find(
            (item) => item.method === 'DELETE' && item.path === '/channels/c1/messages/m-sent-1'
        );
        assert.ok(request, '应当调用撤回接口');

        const missing = await harness.adapter.callAction({
            action: 'delete_message',
            params: { message_id: 'unknown-message' },
            self: SELF,
        });
        assert.equal(missing.retcode, RetCode.BAD_PARAM);
    } finally {
        await harness.dispose();
    }
});

test('[qqguild] 查询类动作映射到开放平台接口', async () => {
    const harness = await createHarness();
    try {
        const selfInfo = await harness.adapter.callAction({ action: 'get_self_info', params: {}, self: SELF });
        assert.equal(selfInfo.status, 'ok');
        assert.deepEqual(selfInfo.data, { user_id: '888', name: '频道机器人' });

        const groupInfo = await harness.adapter.callAction({
            action: 'get_group_info',
            params: { group_id: 'g1' },
            self: SELF,
        });
        assert.deepEqual(groupInfo.data, { group_id: 'g1', group_name: '测试频道' });

        const groupList = await harness.adapter.callAction({ action: 'get_group_list', params: {}, self: SELF });
        assert.deepEqual(groupList.data, [{ group_id: 'g1', group_name: '测试频道' }]);

        const memberInfo = await harness.adapter.callAction({
            action: 'get_group_member_info',
            params: { group_id: 'g1', user_id: 'u1' },
            self: SELF,
        });
        assert.deepEqual(memberInfo.data, { group_id: 'g1', user_id: 'u1', nickname: '小明' });

        const memberList = await harness.adapter.callAction({
            action: 'get_group_member_list',
            params: { group_id: 'g1' },
            self: SELF,
        });
        assert.deepEqual(memberList.data, [{ group_id: 'g1', user_id: 'u1', nickname: '小明' }]);

        const membersRequest = harness.api.requests.find((item) => item.path === '/guilds/g1/members');
        assert.equal(membersRequest.search, '?limit=1000');
    } finally {
        await harness.dispose();
    }
});

// ── 心跳 ────────────────────────────────────────────────────

test('[qqguild] 按 heartbeat_interval 定时发送 op=1 心跳', async () => {
    const harness = await createHarness({ heartbeatInterval: 200 });
    try {
        const heartbeat = await waitFor(() => harness.gateway.heartbeats[0], {
            timeout: 2000,
            message: '未收到心跳',
        });
        assert.equal(heartbeat.op, 1);
        assert.ok(heartbeat.d === 1 || heartbeat.d === null, `心跳序号异常: ${heartbeat.d}`);
    } finally {
        await harness.dispose();
    }
});
