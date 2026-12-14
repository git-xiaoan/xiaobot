/**
 * 上线通知
 *
 * 启动成功后向每个在线账号的主人发一条私聊，确认服务已就绪并列出核心指令。
 * 更新重启已有自己的播报，是否发送由入口决定（见 `index.js`）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { announceOnline, welcomeText } from '../../src/shared/welcome.js';

/** 收集日志 */
function fakeLogger() {
    const lines = [];
    return {
        lines,
        info: (text) => lines.push({ level: 'info', text }),
        warn: (text) => lines.push({ level: 'warn', text }),
    };
}

/** 记录发送调用的 Bot 桩 */
function fakeBot(calls, { fail = false } = {}) {
    return {
        sendPrivate: async (id, text) => {
            if (fail) throw new Error('网络不可达');
            calls.push({ id, text });
        },
    };
}

/** 只填被测逻辑会读的字段 */
function accountOf({ id, userId, owners, online = true }) {
    return { id, self: { platform: 'mock', user_id: userId }, owners, online };
}

test('正文含账号、版本与核心指令', () => {
    const text = welcomeText({ userId: '10000', version: '2.0.0' });

    assert.match(text, /账号 10000 已上线/);
    assert.match(text, /xiaobot-v2\.0\.0/);
    for (const name of ['/status', '/plugin list', '/update', '/restart', '/log', '/help']) {
        assert.ok(text.includes(name), `缺少指令 ${name}`);
    }
});

test('每个在线账号给每个主人各发一条私聊', async () => {
    const calls = [];
    const accounts = [
        accountOf({ id: 'mock-10000', userId: '10000', owners: ['20001', '20002'] }),
        accountOf({ id: 'qq-111', userId: '111', owners: ['30001'] }),
    ];

    const sent = await announceOnline({
        logger: fakeLogger(),
        accounts,
        botOf: () => fakeBot(calls),
        version: '2.0.0',
    });

    assert.equal(sent, 3);
    assert.deepEqual(
        calls.map((item) => item.id),
        ['20001', '20002', '30001']
    );
    assert.match(calls[0].text, /账号 10000 已上线/);
    assert.match(calls[2].text, /账号 111 已上线/);
});

test('离线账号与没有主人的账号都跳过', async () => {
    const calls = [];
    const accounts = [
        accountOf({ id: 'a', userId: '1', owners: ['9'], online: false }),
        accountOf({ id: 'b', userId: '2', owners: [] }),
    ];

    const sent = await announceOnline({
        logger: fakeLogger(),
        accounts,
        botOf: () => fakeBot(calls),
        version: '2.0.0',
    });

    assert.equal(sent, 0);
    assert.deepEqual(calls, []);
});

test('取不到账号门面时跳过，不影响其它账号', async () => {
    const calls = [];
    const accounts = [
        accountOf({ id: 'gone', userId: '1', owners: ['9'] }),
        accountOf({ id: 'ok', userId: '2', owners: ['8'] }),
    ];

    const sent = await announceOnline({
        logger: fakeLogger(),
        accounts,
        botOf: (id) => (id === 'gone' ? null : fakeBot(calls)),
        version: '2.0.0',
    });

    assert.equal(sent, 1);
    assert.deepEqual(
        calls.map((item) => item.id),
        ['8']
    );
});

test('单个发送失败只记 warn，继续发其余账号', async () => {
    const calls = [];
    const log = fakeLogger();
    const accounts = [
        accountOf({ id: 'bad', userId: '1', owners: ['9'] }),
        accountOf({ id: 'ok', userId: '2', owners: ['8'] }),
    ];
    let index = 0;

    const sent = await announceOnline({
        logger: log,
        accounts,
        // 第一个账号的发送必失败
        botOf: () => {
            index += 1;
            return fakeBot(calls, { fail: index === 1 });
        },
        version: '2.0.0',
    });

    assert.equal(sent, 1, '失败的那条不计入');
    assert.equal(log.lines.filter((item) => item.level === 'warn').length, 1);
    assert.deepEqual(
        calls.map((item) => item.id),
        ['8']
    );
});
