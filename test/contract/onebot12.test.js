import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { OneBot12Adapter } from '../../src/adapters/onebot12/index.js';
import { makeFakeContext, waitFor } from '../helpers/adapter-harness.js';
import { runAdapterContract } from '../helpers/adapter-contract.js';

const SELF = { platform: 'qq', user_id: '10001' };

function v12Message(overrides = {}) {
    return {
        id: `evt-${Math.random().toString(36).slice(2, 8)}`,
        time: 1700000000,
        type: 'message',
        detail_type: 'private',
        sub_type: '',
        self: { ...SELF },
        message_id: 'm-1',
        message: [{ type: 'text', data: { text: 'hi' } }],
        alt_message: 'hi',
        user_id: '20002',
        ...overrides,
    };
}

/** 假实现端：应答动作，可主动推送事件 */
function attachFakeImplementation(socket) {
    const responders = new Map();
    socket.on('message', (data) => {
        const request = JSON.parse(data.toString());
        // 适配器用 get_status 发现自身账号（规范强制实现，bots 含全部账号）
        if (request.action === 'get_status') {
            socket.send(
                JSON.stringify({
                    status: 'ok',
                    retcode: 0,
                    data: { good: true, bots: [{ self: { ...SELF }, online: true }] },
                    message: '',
                    echo: request.echo,
                })
            );
            return;
        }
        const response = responders.get(request.action) ?? {
            status: 'failed',
            retcode: 10002,
            data: null,
            message: 'unsupported',
        };
        socket.send(JSON.stringify({ ...response, echo: request.echo }));
    });
    return {
        answer(map) {
            responders.clear();
            for (const [action, response] of Object.entries(map)) {
                responders.set(action, response);
            }
        },
    };
}

/** 反向 WS：适配器作为服务端 */
async function createWsServerHarness() {
    const { context, events } = makeFakeContext();
    const adapter = new OneBot12Adapter({
        id: 'ob12',
        config: { transport: 'ws-server', host: '127.0.0.1', port: 0 },
        context,
    });
    await adapter.start();

    const socket = new WebSocket(`ws://127.0.0.1:${adapter.listeningPort}/`);
    await new Promise((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
    });
    const fake = attachFakeImplementation(socket);

    return {
        adapter,
        events,
        injectEvent: (event) => socket.send(JSON.stringify(event)),
        answer: fake.answer,
        async dispose() {
            await adapter.stop();
            socket.close();
        },
    };
}

runAdapterContract({
    type: 'onebot12',
    create: createWsServerHarness,
    sampleEvent: v12Message(),
    supportedAction: { action: 'send_message', params: { detail_type: 'private', user_id: '2', message: 'hi' } },
});

// ── 正向 WS：适配器作为客户端 ─────────────────────────────

test('[onebot12] ws-client 可接收事件并调用动作', async (t) => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;

    /** @type {WebSocket | null} */
    let peer = null;
    let received = null;

    server.on('connection', (socket) => {
        peer = socket;
        socket.on('message', (data) => {
            const request = JSON.parse(data.toString());
            received = request;
            socket.send(
                JSON.stringify({
                    status: 'ok',
                    retcode: 0,
                    data: { message_id: 'm-9' },
                    message: '',
                    echo: request.echo,
                })
            );
        });
    });

    const { context, events } = makeFakeContext();
    const adapter = new OneBot12Adapter({
        id: 'ob12',
        config: { transport: 'ws-client', url: `ws://127.0.0.1:${port}/`, reconnect: { enabled: false } },
        context,
    });
    t.after(async () => {
        await adapter.stop();
        server.close();
    });

    await adapter.start();
    await waitFor(() => peer, { message: '实现端未连接' });

    peer.send(JSON.stringify(v12Message({ id: 'from-impl' })));
    const record = await waitFor(() => events.find((item) => item.event.id === 'from-impl'));
    assert.equal(record.event.type, 'message');

    const response = await adapter.callAction({
        action: 'send_message',
        params: { detail_type: 'private', user_id: '2', message: 'hi' },
        self: SELF,
    });
    assert.equal(response.status, 'ok');
    assert.equal(response.data.message_id, 'm-9');
    assert.equal(received.action, 'send_message');
});

// ── HTTP：适配器作为客户端调用并轮询 ──────────────────────

test('[onebot12] http 传输可调用动作并轮询事件', async (t) => {
    const pending = [v12Message({ id: 'polled-1' })];
    const actions = [];

    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
            const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            actions.push(request.action);

            if (request.action === 'get_latest_events') {
                const data = pending.splice(0, pending.length);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ status: 'ok', retcode: 0, data, message: '' }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 'http-1' }, message: '' }));
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const { context, events } = makeFakeContext();
    const adapter = new OneBot12Adapter({
        id: 'ob12',
        config: {
            transport: 'http',
            url: `http://127.0.0.1:${port}/`,
            event_enabled: true,
            event_interval: 20,
        },
        context,
    });
    t.after(async () => {
        await adapter.stop();
        await new Promise((resolve) => server.close(resolve));
    });

    await adapter.start();
    const record = await waitFor(() => events.find((item) => item.event.id === 'polled-1'), { timeout: 3000 });
    assert.equal(record.event.detail_type, 'private');

    const response = await adapter.callAction({
        action: 'send_message',
        params: { detail_type: 'private', user_id: '2', message: 'hi' },
        self: SELF,
    });
    assert.equal(response.status, 'ok');
    assert.equal(response.data.message_id, 'http-1');
    assert.ok(actions.includes('get_latest_events'));
    assert.ok(actions.includes('send_message'));
});

// ── Webhook：适配器作为服务端接收事件 ────────────────────

test('[onebot12] webhook 传输可接收事件并回传动作', async (t) => {
    const { context, events } = makeFakeContext();
    const adapter = new OneBot12Adapter({
        id: 'ob12',
        config: { transport: 'webhook', host: '127.0.0.1', port: 0 },
        context,
    });
    await adapter.start();
    t.after(() => adapter.stop());

    const url = `http://127.0.0.1:${adapter.listeningPort}/`;

    // 先投递一个动作，进入队列
    const queued = await adapter.callAction({
        action: 'delete_message',
        params: { message_id: 'm-1' },
        self: SELF,
    });
    assert.equal(queued.status, 'ok');
    assert.equal(queued.data.queued, true);

    // 推送事件，响应体应带回排队的动作
    const push = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(v12Message({ id: 'hook-1' })),
    });
    assert.equal(push.status, 200);
    const actions = await push.json();
    assert.equal(actions.length, 1);
    assert.equal(actions[0].action, 'delete_message');

    const record = await waitFor(() => events.find((item) => item.event.id === 'hook-1'));
    assert.equal(record.event.user_id, '20002');

    // 无排队动作时返回 204
    const empty = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(v12Message({ id: 'hook-2' })),
    });
    assert.equal(empty.status, 204);
});

// ── 鉴权与事件归一化 ─────────────────────────────────────

test('[onebot12] 鉴权失败时拒绝连接', async (t) => {
    const { context } = makeFakeContext();
    const adapter = new OneBot12Adapter({
        id: 'ob12',
        config: { transport: 'ws-server', host: '127.0.0.1', port: 0, access_token: 'secret' },
        context,
    });
    await adapter.start();
    t.after(() => adapter.stop());

    const socket = new WebSocket(`ws://127.0.0.1:${adapter.listeningPort}/`);
    const error = await new Promise((resolve) => {
        socket.once('error', resolve);
        socket.once('open', () => resolve(null));
    });
    assert.ok(error, '未携带 token 应当连接失败');
    assert.match(String(error.message), /401/);
});

test('[onebot12] 补齐缺失的 id / time / alt_message', async (t) => {
    const { context, events } = makeFakeContext();
    const adapter = new OneBot12Adapter({
        id: 'ob12',
        config: { transport: 'ws-server', host: '127.0.0.1', port: 0 },
        context,
    });
    await adapter.start();
    const socket = new WebSocket(`ws://127.0.0.1:${adapter.listeningPort}/`);
    await new Promise((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
    });
    t.after(async () => {
        await adapter.stop();
        socket.close();
    });

    socket.send(
        JSON.stringify({
            type: 'message',
            detail_type: 'group',
            self: { ...SELF },
            group_id: '30003',
            user_id: '20002',
            message: [
                { type: 'text', data: { text: '看图' } },
                { type: 'image', data: { file_id: 'f' } },
            ],
        })
    );

    const record = await waitFor(() => events.at(-1));
    assert.ok(record.event.id, '应补齐 id');
    assert.equal(typeof record.event.time, 'number');
    assert.equal(record.event.sub_type, '');
    assert.equal(record.event.alt_message, '看图[图片]');
});

test('[onebot12] 自动发现账号并通知内核', async (t) => {
    const { context, discovered } = makeFakeContext();
    const adapter = new OneBot12Adapter({
        id: 'ob12',
        config: { transport: 'ws-server', host: '127.0.0.1', port: 0, platform: 'qq' },
        context,
    });
    await adapter.start();
    const socket = new WebSocket(`ws://127.0.0.1:${adapter.listeningPort}/`);
    await new Promise((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
    });
    t.after(async () => {
        await adapter.stop();
        socket.close();
    });

    socket.send(JSON.stringify(v12Message({ id: 'discover-1' })));
    await waitFor(() => discovered.length > 0);
    assert.deepEqual(discovered[0], SELF);

    const accounts = await adapter.listAccounts();
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0].online, true);
});
