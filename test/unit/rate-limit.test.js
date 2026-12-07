import test from 'node:test';
import assert from 'node:assert/strict';
import { RateLimiter, targetOf } from '../../src/core/account/rate-limit.js';
import { Account } from '../../src/core/account/account.js';

test('未配置 limits 时限流完全不生效', async () => {
    const limiter = new RateLimiter({});
    assert.equal(limiter.enabled, false);

    const started = Date.now();
    await Promise.all(Array.from({ length: 50 }, () => limiter.acquire('group:1')));
    // 没有配置就不该有任何等待
    assert.ok(Date.now() - started < 50, '未配置限流时不应产生延迟');
});

test('minInterval 限制同一目标的最小发送间隔', async () => {
    const limiter = new RateLimiter({ minInterval: 60 });
    const started = Date.now();
    await limiter.acquire('group:1');
    await limiter.acquire('group:1');
    assert.ok(Date.now() - started >= 55, '第二次同目标发送应被延迟');
});

test('minInterval 不影响不同目标', async () => {
    const limiter = new RateLimiter({ minInterval: 80 });
    const started = Date.now();
    await limiter.acquire('group:1');
    await limiter.acquire('group:2');
    assert.ok(Date.now() - started < 40, '不同目标之间不应互相等待');
});

test('多个目标并发时不会互相排队', async () => {
    // 排队粒度是目标：3 个目标各发 2 次，总耗时约等于单个目标的 1 个间隔
    const limiter = new RateLimiter({ minInterval: 120 });
    const started = Date.now();
    await Promise.all([
        limiter.acquire('group:A'),
        limiter.acquire('group:A'),
        limiter.acquire('group:B'),
        limiter.acquire('group:B'),
        limiter.acquire('group:C'),
        limiter.acquire('group:C'),
    ]);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 300, `跨目标不应串行排队，实际 ${elapsed}ms`);
    assert.ok(elapsed >= 110, '同目标仍要遵守间隔');
});

test('同一目标的请求按调用顺序放行', async () => {
    const limiter = new RateLimiter({ minInterval: 20 });
    const order = [];
    await Promise.all(
        ['a', 'b', 'c'].map((tag, index) =>
            limiter.acquire('same').then(() => {
                order.push(`${index}:${tag}`);
            })
        )
    );
    assert.deepEqual(order, ['0:a', '1:b', '2:c']);
});

test('配置里的 min_interval（下划线）同样生效', async () => {
    const limiter = new RateLimiter({ min_interval: 60 });
    assert.equal(limiter.enabled, true);
    const started = Date.now();
    await limiter.acquire('g');
    await limiter.acquire('g');
    assert.ok(Date.now() - started >= 50);
});

test('qps 令牌桶限制整体速率', async () => {
    // 每秒 10 次 → 每次约 100ms；容量 10 允许初始突发
    const limiter = new RateLimiter({ qps: 10 });
    assert.equal(limiter.enabled, true);

    const started = Date.now();
    for (let index = 0; index < 14; index += 1) {
        await limiter.acquire('x');
    }
    // 前 10 次走突发容量，后 4 次各等约 100ms
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 250, `14 次应至少耗时 250ms，实际 ${elapsed}ms`);
});

test('并发请求会被串行排队，不会同时判定有令牌', async () => {
    const limiter = new RateLimiter({ qps: 20 });
    const started = Date.now();
    // 25 个并发请求，容量 20，剩下的要排队补令牌
    await Promise.all(Array.from({ length: 25 }, () => limiter.acquire('y')));
    assert.ok(Date.now() - started >= 150, '并发调用也应遵守总量限制');
});

test('prune 清理久未使用的目标', async () => {
    const limiter = new RateLimiter({ minInterval: 10 });
    await limiter.acquire('old');
    await new Promise((resolve) => setTimeout(resolve, 20));
    limiter.prune(10);
    // 清理后再发同一目标不应被旧记录拖慢
    const started = Date.now();
    await limiter.acquire('old');
    assert.ok(Date.now() - started < 10);
});

test('prune 默认窗口不会短于 min_interval，避免间隔未走完就放行', async () => {
    const realNow = Date.now;
    let fakeNow = 1_000_000;
    Date.now = () => fakeNow;

    try {
        const TEN_MINUTES = 10 * 60_000;
        // 间隔比默认清理窗口长 1 秒，剩余等待只有 500ms，测试不会挂住进程
        const limiter = new RateLimiter({ minInterval: TEN_MINUTES + 1000 });
        await limiter.acquire('long');

        // 快进到「已超过 10 分钟、但间隔还差 500ms」
        fakeNow += TEN_MINUTES + 500;
        limiter.prune();

        let resolved = false;
        const pending = limiter.acquire('long').then(() => {
            resolved = true;
        });
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(resolved, false, '间隔未走完不应放行');

        // 让剩余等待跑完，避免留下悬挂定时器
        Date.now = realNow;
        await pending;
    } finally {
        Date.now = realNow;
    }
});

test('targetOf 按会话维度生成限流键', () => {
    assert.equal(targetOf('send_message', { detail_type: 'group', group_id: '10001' }), 'group:10001');
    assert.equal(targetOf('send_message', { detail_type: 'private', user_id: '20001' }), 'private:20001');
    assert.equal(targetOf('delete_message', { group_id: '10001' }), 'group:10001');
    assert.equal(targetOf('get_group_list', {}), 'get_group_list');
});

test('Account 暴露 throttle 且未配置时零等待', async () => {
    const account = new Account({
        id: 'a',
        adapterId: 'x',
        self: { platform: 'mock', user_id: '1' },
    });
    const started = Date.now();
    await account.throttle('group:1');
    assert.ok(Date.now() - started < 20);
});
