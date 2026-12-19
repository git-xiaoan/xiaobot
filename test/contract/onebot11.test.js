import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { OneBot11Adapter } from '../../src/adapters/onebot11/index.js';
import { makeFakeContext, waitFor } from '../helpers/adapter-harness.js';
import { runAdapterContract } from '../helpers/adapter-contract.js';

const SELF_ID = 10001;

/** v11 私聊消息 */
function v11Message(overrides = {}) {
    return {
        post_type: 'message',
        message_type: 'private',
        sub_type: 'friend',
        self_id: SELF_ID,
        time: 1700000000,
        message_id: 55,
        user_id: 20002,
        raw_message: 'hi',
        message: [{ type: 'text', data: { text: 'hi' } }],
        sender: { user_id: 20002, nickname: '用户' },
        ...overrides,
    };
}

/**
 * 假 v11 实现端（正向 WS 服务端）
 */
async function createHarness() {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;

    /** @type {import('ws').WebSocket | null} */
    let peer = null;
    const responders = new Map();
    /** @type {any[]} */
    const received = [];

    server.on('connection', (socket) => {
        peer = socket;
        socket.on('message', (data) => {
            const request = JSON.parse(data.toString());
            received.push(request);

            const preset = responders.get(request.action);
            if (preset !== undefined) {
                socket.send(JSON.stringify({ ...preset, echo: request.echo }));
                return;
            }
            // 默认行为：登录信息与发送消息
            if (request.action === 'get_login_info') {
                socket.send(
                    JSON.stringify({
                        status: 'ok',
                        retcode: 0,
                        data: { user_id: SELF_ID, nickname: 'bot' },
                        echo: request.echo,
                    })
                );
                return;
            }
            if (request.action === 'send_private_msg' || request.action === 'send_group_msg') {
                socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 66 }, echo: request.echo }));
                return;
            }
            socket.send(
                JSON.stringify({ status: 'failed', retcode: 1404, data: null, wording: '不支持', echo: request.echo })
            );
        });
    });

    const { context, events, discovered } = makeFakeContext();
    const adapter = new OneBot11Adapter({
        id: 'ob11',
        config: {
            transport: 'ws-client',
            url: `ws://127.0.0.1:${port}/`,
            reconnect: { enabled: false },
            platform: 'qq',
        },
        context,
    });
    await adapter.start();
    await waitFor(() => peer, { message: '适配器未连接' });

    return {
        adapter,
        events,
        discovered,
        received,
        injectEvent: (event) => peer.send(JSON.stringify(event)),
        answer(map) {
            responders.clear();
            for (const [action, response] of Object.entries(map)) {
                responders.set(action, response);
            }
        },
        async dispose() {
            await adapter.stop();
            for (const socket of server.clients) {
                socket.close();
            }
            await new Promise((resolve) => server.close(resolve));
        },
    };
}

runAdapterContract({
    type: 'onebot11',
    create: createHarness,
    sampleEvent: v11Message(),
    supportedAction: { action: 'send_message', params: { detail_type: 'private', user_id: '20002', message: 'hi' } },
});

test('[onebot11] 动作被翻译为 v11 接口名与参数', async (t) => {
    const harness = await createHarness();
    t.after(() => harness.dispose());

    harness.received.length = 0;
    const response = await harness.adapter.callAction({
        action: 'send_message',
        params: {
            detail_type: 'group',
            group_id: '30003',
            message: [
                { type: 'text', data: { text: '你好' } },
                { type: 'mention', data: { user_id: '20002' } },
            ],
        },
        self: { platform: 'qq', user_id: String(SELF_ID) },
    });

    assert.equal(response.status, 'ok');
    const request = harness.received.find((item) => item.action === 'send_group_msg');
    assert.ok(request, '应翻译为 send_group_msg');
    assert.equal(request.params.group_id, '30003');
    assert.deepEqual(request.params.message[0], { type: 'text', data: { text: '你好' } });
    assert.deepEqual(request.params.message[1], { type: 'at', data: { qq: '20002' } });
});

test('[onebot11] 群消息事件映射为 message.group', async (t) => {
    const harness = await createHarness();
    t.after(() => harness.dispose());

    const before = harness.events.length;
    harness.injectEvent(
        v11Message({
            message_type: 'group',
            group_id: 30003,
            message_id: 77,
            message: '[CQ:at,qq=10001] 你好',
            raw_message: '[CQ:at,qq=10001] 你好',
        })
    );

    const record = await waitFor(() => (harness.events.length > before ? harness.events[before] : null));
    const event = record.event;

    assert.equal(event.type, 'message');
    assert.equal(event.detail_type, 'group');
    assert.equal(event.group_id, '30003');
    assert.equal(event.self.user_id, String(SELF_ID));
    assert.deepEqual(event.message[0], { type: 'mention', data: { user_id: '10001' } });
    assert.equal(event.alt_message, '[CQ:at,qq=10001] 你好');
});

test('[onebot11] 通知事件映射为 v12 detail_type', async (t) => {
    const harness = await createHarness();
    t.after(() => harness.dispose());

    const cases = [
        [{ notice_type: 'friend_add', user_id: 20002 }, 'friend_increase', ''],
        [
            { notice_type: 'group_increase', sub_type: 'invite', group_id: 1, user_id: 2 },
            'group_member_increase',
            'invite',
        ],
        [{ notice_type: 'group_decrease', sub_type: 'kick', group_id: 1, user_id: 2 }, 'group_member_decrease', 'kick'],
        [{ notice_type: 'group_recall', group_id: 1, message_id: 9, user_id: 2 }, 'group_message_delete', 'recall'],
        [{ notice_type: 'poke', group_id: 1, user_id: 2 }, 'qq.poke', ''],
    ];

    for (const [payload, expectedType, expectedSub] of cases) {
        const before = harness.events.length;
        harness.injectEvent({ post_type: 'notice', self_id: SELF_ID, time: 1700000000, ...payload });
        const record = await waitFor(() => (harness.events.length > before ? harness.events[before] : null));
        assert.equal(record.event.detail_type, expectedType, JSON.stringify(payload));
        assert.equal(record.event.sub_type, expectedSub, JSON.stringify(payload));
    }
});

test('[onebot11] 自动发现账号', async (t) => {
    const harness = await createHarness();
    t.after(() => harness.dispose());

    await waitFor(() => harness.discovered.length > 0, { message: '应通过 get_login_info 发现账号' });
    assert.deepEqual(harness.discovered[0], { platform: 'qq', user_id: String(SELF_ID) });

    const accounts = await harness.adapter.listAccounts();
    assert.equal(accounts.length, 1);
});

test('[onebot11] 私聊文件：get_file 失败后按 file_id 换取下载地址', async (t) => {
    const harness = await createHarness();
    t.after(() => harness.dispose());

    const http = await import('node:http');
    const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"info":{}}');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const url = `http://127.0.0.1:${server.address().port}/uigf.json`;

    harness.answer({
        get_private_file_url: { status: 'ok', retcode: 0, data: { url } },
    });
    harness.received.length = 0;

    const buffer = await harness.adapter.downloadMedia(
        { type: 'file', data: { file_id: 'a1b2c3', name: 'uigf.json' } },
        { detail_type: 'private', user_id: '20002', group_id: undefined }
    );
    assert.equal(buffer?.toString(), '{"info":{}}');
    const call = harness.received.find((item) => item.action === 'get_private_file_url');
    assert.ok(call, '应调用 get_private_file_url');
    assert.equal(call.params.file_id, 'a1b2c3');
    assert.equal(call.params.user_id, '20002');
});
