/**
 * 更新重启播报
 *
 * 记录文件是助手（`scripts/update.js`）与新进程之间的唯一交接：
 * 助手重启前写，新进程启动成功后读出并在**原处回复**（群里敲的回群里，私聊敲的回私聊）。
 * 这里覆盖读取侧的路由分支与发送失败的降级——写入侧是脱离进程的助手，
 * 由 `update-helper.test.js` 覆盖。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import {
    BOOT_FILE,
    announceBootResult,
    bootMessageOf,
    clearBootRecord,
    readBootRecord,
    writeBootRecord,
} from '../../src/shared/updateboot.js';

/** 收集日志，供断言用 */
function fakeLogger() {
    const lines = [];
    return {
        lines,
        info: (text) => lines.push({ level: 'info', text }),
        warn: (text) => lines.push({ level: 'warn', text }),
    };
}

/** 记录所有发送调用，验证路由目标 */
function fakeBot(calls) {
    return {
        sendGroup: async (id, text) => calls.push({ to: 'group', id, text }),
        sendPrivate: async (id, text) => calls.push({ to: 'private', id, text }),
        sendChannel: async (guildId, channelId, text) => calls.push({ to: 'channel', guildId, channelId, text }),
    };
}

/**
 * 备份并恢复真实记录文件，避免污染开发环境
 *
 * 必须 await fn()：不加 await 时 finally 会在 fn 返回 Promise 的瞬间执行，
 * 备份被提前写回，后续断言看到的就不是被测逻辑留下的状态。
 */
async function withCleanBootFile(fn) {
    const existed = existsSync(BOOT_FILE);
    const backup = existed ? readFileSync(BOOT_FILE, 'utf8') : null;
    try {
        rmSync(BOOT_FILE, { force: true });
        return await fn();
    } finally {
        if (backup !== null) writeFileSync(BOOT_FILE, backup);
        else rmSync(BOOT_FILE, { force: true });
    }
}

test('没有记录时不播报', async () => {
    await withCleanBootFile(async () => {
        const log = fakeLogger();
        const sent = await announceBootResult({ logger: log, botOf: () => null });
        assert.equal(sent, null);
        assert.equal(log.lines.length, 0);
    });
});

test('群里触发的，重启后回群里', async () => {
    await withCleanBootFile(async () => {
        writeBootRecord({
            restartAt: Date.now() - 20_000,
            commits: 2,
            notify: { accountId: 'qq-10000', sessionKey: 'group-mock-10001' },
        });
        const calls = [];
        await announceBootResult({ logger: fakeLogger(), botOf: () => fakeBot(calls) });

        assert.equal(calls.length, 1);
        assert.equal(calls[0].to, 'group', '群里触发就回群里，不是私聊');
        assert.equal(calls[0].id, '10001');
        assert.match(calls[0].text, /更新成功，本次重启耗时 20 秒/);
    });
});

test('私聊触发的，重启后回私聊', async () => {
    await withCleanBootFile(async () => {
        writeBootRecord({
            restartAt: Date.now() - 8_000,
            commits: 1,
            notify: { accountId: 'qq-10000', sessionKey: 'private-mock-20001' },
        });
        const calls = [];
        await announceBootResult({ logger: fakeLogger(), botOf: () => fakeBot(calls) });

        assert.equal(calls[0].to, 'private');
        assert.equal(calls[0].id, '20001');
    });
});

test('频道触发的，重启后回频道（带 guildId）', async () => {
    await withCleanBootFile(async () => {
        writeBootRecord({
            restartAt: Date.now(),
            commits: 1,
            notify: { accountId: 'qq-10000', sessionKey: 'channel-mock-g1_chan1' },
        });
        const calls = [];
        await announceBootResult({ logger: fakeLogger(), botOf: () => fakeBot(calls) });

        assert.equal(calls[0].to, 'channel');
        assert.equal(calls[0].guildId, 'g1');
        assert.equal(calls[0].channelId, 'chan1');
    });
});

test('会话键无法解析时记 warn，不发送', async () => {
    await withCleanBootFile(async () => {
        writeBootRecord({
            restartAt: Date.now(),
            commits: 1,
            notify: { accountId: 'qq-10000', sessionKey: 'bogus-key' },
        });
        const calls = [];
        const log = fakeLogger();
        const sent = await announceBootResult({ logger: log, botOf: () => fakeBot(calls) });

        assert.equal(calls.length, 0, '解析不出位置就不发');
        assert.equal(sent, null);
        assert.equal(log.lines[0].level, 'warn');
        assert.match(log.lines[0].text, /无法解析会话键 bogus-key/);
    });
});

test('回滚时正文是警告而非更新成功', async () => {
    await withCleanBootFile(async () => {
        writeBootRecord({
            restartAt: Date.now() - 35_000,
            commits: 0,
            rolledBack: true,
            notify: { accountId: 'qq-10000', sessionKey: 'group-mock-10001' },
        });
        const calls = [];
        await announceBootResult({ logger: fakeLogger(), botOf: () => fakeBot(calls) });

        assert.match(calls[0].text, /已回滚/);
        assert.match(calls[0].text, /35 秒/);
    });
});

test('纯重启（无提交）时说重启完成', async () => {
    await withCleanBootFile(async () => {
        writeBootRecord({
            restartAt: Date.now() - 5_000,
            commits: 0,
            notify: { accountId: 'qq-10000', sessionKey: 'private-mock-20001' },
        });
        const calls = [];
        await announceBootResult({ logger: fakeLogger(), botOf: () => fakeBot(calls) });

        assert.equal(calls[0].text, '✅ 重启完成，本次重启耗时 5 秒');
    });
});

test('缺 notify 时只写日志，不发消息', async () => {
    await withCleanBootFile(async () => {
        writeBootRecord({ restartAt: Date.now() - 8_000, commits: 1 });
        const log = fakeLogger();
        let called = false;

        const sent = await announceBootResult({
            logger: log,
            botOf: () => {
                called = true;
                return null;
            },
        });

        assert.equal(called, false, '没有位置时不该去取账号');
        assert.equal(sent, null);
        assert.equal(log.lines.length, 1);
        assert.match(log.lines[0].text, /更新成功/);
    });
});

test('账号不可用时记 warn，不抛错', async () => {
    await withCleanBootFile(async () => {
        writeBootRecord({
            restartAt: Date.now(),
            commits: 1,
            notify: { accountId: 'qq-10000', sessionKey: 'group-mock-10001' },
        });
        const log = fakeLogger();

        const sent = await announceBootResult({ logger: log, botOf: () => null });

        assert.equal(sent, null);
        assert.equal(log.lines[0].level, 'warn');
        assert.match(log.lines[0].text, /账号 qq-10000 不可用/);
    });
});

test('发送抛错时记 warn，不抛到调用方', async () => {
    await withCleanBootFile(async () => {
        writeBootRecord({
            restartAt: Date.now(),
            commits: 1,
            notify: { accountId: 'qq-10000', sessionKey: 'group-mock-10001' },
        });
        const log = fakeLogger();

        const sent = await announceBootResult({
            logger: log,
            botOf: () => ({
                sendGroup: async () => {
                    throw new Error('网络不可达');
                },
            }),
        });

        assert.equal(sent, null);
        assert.equal(log.lines[0].level, 'warn');
        assert.match(log.lines[0].text, /网络不可达/);
    });
});

test('播报后记录被删除，不会重复播报', async () => {
    await withCleanBootFile(async () => {
        writeBootRecord({
            restartAt: Date.now(),
            commits: 1,
            notify: { accountId: 'qq-10000', sessionKey: 'group-mock-10001' },
        });
        const calls = [];
        const botOf = () => fakeBot(calls);

        await announceBootResult({ logger: fakeLogger(), botOf });
        assert.equal(existsSync(BOOT_FILE), false, '记录应被删除');

        await announceBootResult({ logger: fakeLogger(), botOf });
        assert.equal(calls.length, 1, '第二次启动不应再发');
    });
});

test('记录损坏或缺 restartAt 时当作没有', async () => {
    await withCleanBootFile(async () => {
        writeFileSync(BOOT_FILE, '{ 这不是 JSON');
        assert.equal(readBootRecord(), null);

        writeFileSync(BOOT_FILE, JSON.stringify({ commits: 3 }));
        assert.equal(readBootRecord(), null);

        const log = fakeLogger();
        await announceBootResult({ logger: log, botOf: () => null });
        assert.equal(log.lines.length, 0);
    });
});

test('clearBootRecord 对不存在的文件安全', async () => {
    await withCleanBootFile(() => {
        clearBootRecord();
        clearBootRecord();
        assert.equal(existsSync(BOOT_FILE), false);
    });
});

test('bootMessageOf 三条分支的耗时换算', () => {
    const now = 1_000_000;
    assert.equal(bootMessageOf({ restartAt: now - 12_000, commits: 1 }, now), '✅ 更新成功，本次重启耗时 12 秒');
    assert.equal(bootMessageOf({ restartAt: now - 3_000, commits: 0 }, now), '✅ 重启完成，本次重启耗时 3 秒');
    assert.match(
        bootMessageOf({ restartAt: now - 1_000, rolledBack: true }, now),
        /已回滚到上一版本，本次重启耗时 1 秒/
    );
});
