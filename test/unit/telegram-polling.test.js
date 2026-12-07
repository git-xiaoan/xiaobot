import test from 'node:test';
import assert from 'node:assert/strict';
import { PollingTransport } from '../../src/adapters/telegram/transports/polling.js';
import { logger } from '../../src/shared/logger/logger.js';

test.before(() => logger.use({ write: () => {} }));

/** 立即返回空结果的假 REST */
function emptyRest() {
    return { call: async () => ({ ok: true, data: [] }) };
}

test('空结果按 interval 退避，offset 随 update_id 推进', async () => {
    let round = 0;
    const rest = {
        call: async (_method, params) => {
            round += 1;
            if (round === 1) return { ok: true, data: [{ update_id: 10 }, { update_id: 12 }] };
            assert.equal(params.offset, 13, '下一次轮询应确认已消费到 12');
            return { ok: true, data: [] };
        },
    };
    const transport = new PollingTransport({ rest, interval: 10, timeout: 1 });
    const seen = [];
    await transport.start({ onUpdate: (update) => seen.push(update.update_id) });

    await waitFor(() => round >= 2);
    await transport.stop();

    assert.deepEqual(seen, [10, 12]);
    assert.equal(transport.offset, 13);
});

test('stop 立即打断退避等待，不等 interval 走完', async () => {
    // interval 配成 5 秒：若 stop 等退避，就要等 5 秒
    const transport = new PollingTransport({ rest: emptyRest(), interval: 5000, timeout: 1 });
    await transport.start({ onUpdate: () => {} });
    await delay(80);

    const begin = Date.now();
    await transport.stop();
    const elapsed = Date.now() - begin;

    assert.ok(elapsed < 500, `stop 应立即返回，实际 ${elapsed}ms`);
});

test('stop 会打断在途长轮询请求', async () => {
    /** 模拟挂起的长轮询：只在 signal 被 abort 时结束 */
    const rest = {
        call: (_method, _params, { signal }) =>
            new Promise((resolve) => {
                signal.addEventListener('abort', () => resolve({ ok: false, message: '已停止' }), { once: true });
            }),
    };
    const transport = new PollingTransport({ rest, interval: 10, timeout: 1 });
    await transport.start({ onUpdate: () => {} });
    await delay(50);

    const begin = Date.now();
    await transport.stop();
    const elapsed = Date.now() - begin;

    assert.ok(elapsed < 500, `stop 应中断在途请求，实际 ${elapsed}ms`);
});

test('getUpdates 失败时按 interval 退避后重试', async () => {
    let calls = 0;
    const rest = {
        call: async () => {
            calls += 1;
            return calls === 1 ? { ok: false, message: '网络错误' } : { ok: true, data: [] };
        },
    };
    const transport = new PollingTransport({ rest, interval: 20, timeout: 1 });
    await transport.start({ onUpdate: () => {} });

    await waitFor(() => calls >= 2);
    await transport.stop();
    assert.ok(calls >= 2, '失败后应继续轮询');
});

test('stop 后不再发起新的轮询', async () => {
    let calls = 0;
    const rest = {
        call: async () => {
            calls += 1;
            return { ok: true, data: [] };
        },
    };
    const transport = new PollingTransport({ rest, interval: 10, timeout: 1 });
    await transport.start({ onUpdate: () => {} });
    await waitFor(() => calls >= 1);
    await transport.stop();

    const after = calls;
    await delay(120);
    assert.equal(calls, after, 'stop 之后不应再有请求');
});

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await delay(10);
    }
    throw new Error('等待条件超时');
}
