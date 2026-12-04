import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { makeTempDir } from '../helpers/temp-dir.js';
import { Timers } from '../../sdk/runtime/timers/index.js';
import { logger } from '../../src/shared/logger/logger.js';

/**
 * 定时器的持久化与还原
 *
 * 核心约束：回调靠方法名重建，业务数据靠 data 还原，
 * 一次性任务按绝对时刻计算剩余时间，过期就丢弃。
 */

/** 静默日志，避免测试输出污染 */
test.before(() => logger.use({ write: () => {} }));

/** 建一个记录宿主方法的 resolve */
function hostOf(host) {
    return (name) => (typeof host[name] === 'function' ? host[name].bind(host) : null);
}

test('data 随任务落盘，触发时作为回调入参', async () => {
    const file = path.join(await makeTempDir('timers-data-'), 'timers.json');
    /** @type {any[]} */
    const received = [];
    const host = {
        fire(data) {
            received.push(data);
        },
    };

    // 落盘与触发分开验证：先用长延时确认磁盘内容，再用短延时确认回调入参
    const first = new Timers({ file, resolve: hostOf(host) });
    first.timeout('remind-a', 60_000, 'fire', { label: '提醒A', data: { text: '开会', session: 'group-qq-1' } });

    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(saved.tasks[0].data, { text: '开会', session: 'group-qq-1' });
    first.dispose();

    const second = new Timers({ file, resolve: hostOf(host) });
    second.timeout('remind-b', 10, 'fire', { data: { text: '开会', session: 'group-qq-1' } });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(received, [{ text: '开会', session: 'group-qq-1' }]);
    second.dispose();
});

test('at() 接受 Date 与时间戳，落盘为绝对时刻', async () => {
    const file = path.join(await makeTempDir('timers-at-'), 'timers.json');
    const host = { fire() {} };
    const when = new Date(Date.now() + 60_000);

    const timers = new Timers({ file, resolve: hostOf(host) });
    timers.at('by-date', when, 'fire');
    timers.at('by-stamp', when.getTime(), 'fire');

    const saved = JSON.parse(await readFile(file, 'utf8'));
    const ats = saved.tasks.map((task) => task.at);
    assert.deepEqual(ats, [when.getTime(), when.getTime()]);

    // 非法时刻直接报错
    assert.throws(() => timers.at('bad', 'not-a-date', 'fire'), /Date 或正时间戳/);
    assert.throws(() => timers.at('bad', 0, 'fire'), /Date 或正时间戳/);
    timers.dispose();
});

test('一次性任务按绝对时刻恢复：重启后剩余时间不变', async () => {
    const file = path.join(await makeTempDir('timers-at-'), 'timers.json');
    const host = { fire() {} };

    // 登记 400ms 后触发
    const first = new Timers({ file, resolve: hostOf(host) });
    first.at('once', Date.now() + 400, 'fire', { label: '一次性' });
    const savedAt = JSON.parse(await readFile(file, 'utf8')).tasks[0].at;
    first.dispose();

    // 模拟重启：等 250ms 后新实例读回，剩余应约 150ms 而不是重新开始 400ms
    await new Promise((resolve) => setTimeout(resolve, 250));
    const second = new Timers({ file, resolve: hostOf(host) });
    second.load();
    assert.equal(second.defined, 1);
    // 定义里的 at 是原始绝对时刻，不因重启而平移
    assert.equal(second.get('once').nextRun, savedAt);
    second.resume();
    assert.equal(second.size, 1, '未到期应重建出句柄');
    second.dispose();
});

test('过期的一次性任务在恢复时丢弃并从磁盘移除', async () => {
    const file = path.join(await makeTempDir('timers-exp-'), 'timers.json');
    const host = { fire() {} };

    // 直接写一份已过期的记录
    await writeFile(
        file,
        JSON.stringify({
            tasks: [
                {
                    key: 'stale',
                    handler: 'fire',
                    label: '过期任务',
                    kind: 'at',
                    at: Date.now() - 60_000,
                    persist: true,
                },
                {
                    key: 'fresh',
                    handler: 'fire',
                    label: '未到期',
                    kind: 'at',
                    at: Date.now() + 60_000,
                    persist: true,
                },
            ],
        })
    );

    const timers = new Timers({ file, resolve: hostOf(host) });
    timers.load();
    assert.equal(timers.defined, 2, '两个定义都应读回');

    timers.resume();
    assert.equal(timers.defined, 1, '过期的应从定义中移除');
    assert.equal(timers.size, 1, '只有未到期的建了句柄');
    assert.equal(timers.has('stale'), false);

    // 磁盘也同步清掉，避免每次启动重复判定
    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(
        saved.tasks.map((task) => task.key),
        ['fresh']
    );
    timers.dispose();
});

test('同一个方法可以挂多个任务，靠 key 区分', async () => {
    const file = path.join(await makeTempDir('timers-multi-'), 'timers.json');
    /** @type {any[]} */
    const received = [];
    const host = {
        remind(data) {
            received.push(data.text);
        },
    };

    // 登记阶段用长延时，不依赖触发时序
    const timers = new Timers({ file, resolve: hostOf(host) });
    timers.timeout('remind-a', 60_000, 'remind', { data: { text: '开会' } });
    timers.timeout('remind-b', 60_000, 'remind', { data: { text: '交作业' } });

    assert.equal(timers.defined, 2, '两条定义并存');
    assert.equal(timers.size, 2);

    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(saved.tasks.map((task) => task.key).sort(), ['remind-a', 'remind-b']);
    assert.deepEqual(saved.tasks.map((task) => task.data.text).sort(), ['交作业', '开会']);
    timers.dispose();
});

test('同一个 handler 服务多个任务，各自带自己的 data', async () => {
    const file = path.join(await makeTempDir('timers-multi-'), 'timers.json');
    /** @type {any[]} */
    const received = [];
    const host = {
        remind(data) {
            received.push(data.text);
        },
    };

    const timers = new Timers({ file, resolve: hostOf(host) });
    timers.timeout('remind-a', 10, 'remind', { data: { text: '开会' } });
    timers.timeout('remind-b', 25, 'remind', { data: { text: '交作业' } });

    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(received.sort(), ['交作业', '开会']);
    assert.equal(timers.defined, 0, '都被触发后应清空');
    timers.dispose();
});

test('at() 传入已过去的时刻会告警，不静默丢弃', async () => {
    const file = path.join(await makeTempDir('timers-past-'), 'timers.json');
    /** @type {string[]} */
    const warnings = [];
    logger.use({ write: (level, message) => warnings.push(`${level}:${message}`) });

    const timers = new Timers({ file, resolve: hostOf({ fire() {} }) });
    timers.at('past', Date.now() - 60_000, 'fire', { label: '过期任务' });

    assert.equal(timers.defined, 0, '未创建');
    assert.ok(
        warnings.some((line) => line.includes('时刻已过')),
        `调用方必须能知道任务没建成，实际：${warnings.join(' | ')}`
    );
    timers.dispose();
});

test('闸门关闭时到点的一次性任务不删定义，留给下次启动判定', async () => {
    const file = path.join(await makeTempDir('timers-gate-'), 'timers.json');
    const host = { fire() {} };
    let gate = true;

    const timers = new Timers({ file, resolve: hostOf(host), shouldRun: () => gate });

    // 闸门先关掉，再登记一个即将到点的任务
    gate = false;
    timers.at('keep', Date.now() + 5, 'fire', { label: '待保留' });
    assert.equal(timers.defined, 1);

    // 到点时闸门仍关：不能执行，也不能把定义删掉
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(timers.defined, 1, '闸门关闭期间不能丢定义');

    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(
        saved.tasks.map((task) => task.key),
        ['keep']
    );
    timers.dispose();
});

test('list 与 get 默认不带业务数据，第二参为 true 时带出', async () => {
    const file = path.join(await makeTempDir('timers-list-'), 'timers.json');
    const host = { fire() {} };
    const timers = new Timers({ file, resolve: hostOf(host) });

    timers.interval('hb', 60_000, 'fire', { label: '心跳', data: { secret: '只在显式要求时出现' } });

    const item = timers.get('hb');
    assert.deepEqual(Object.keys(item).sort(), ['handler', 'key', 'kind', 'label', 'nextRun', 'orphan']);
    assert.equal(item.label, '心跳');
    assert.equal(item.orphan, false);
    assert.equal(JSON.stringify(timers.list()).includes('secret'), false, '默认不能带出业务数据');

    // 显式要求时才返回
    assert.deepEqual(timers.get('hb', true).data, { secret: '只在显式要求时出现' });
    assert.deepEqual(timers.list(true)[0].data, { secret: '只在显式要求时出现' });

    assert.equal(timers.get('missing'), null);
    assert.equal(timers.has('hb'), true);
    timers.dispose();
});

test('handler 省略时用 key 作方法名', async () => {
    const file = path.join(await makeTempDir('timers-default-'), 'timers.json');
    /** @type {string[]} */
    const fired = [];
    const host = {
        heartbeat() {
            fired.push('hb');
        },
    };

    const timers = new Timers({ file, resolve: hostOf(host) });
    // 第三参给 options，回调用 key
    timers.interval('heartbeat', 10, { label: '心跳' });
    assert.equal(timers.get('heartbeat').handler, 'heartbeat');

    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.ok(fired.length >= 1, '应按 key 找到 heartbeat 方法并执行');
    timers.dispose();
});

test('cron 任务不因重启丢失，且表达式失效时丢弃', async () => {
    const file = path.join(await makeTempDir('timers-cron-'), 'timers.json');
    const host = { fire() {} };

    await writeFile(
        file,
        JSON.stringify({
            tasks: [
                {
                    key: 'good',
                    handler: 'fire',
                    label: '正常',
                    kind: 'cron',
                    expression: '0 0 8 * * *',
                    persist: true,
                },
                {
                    key: 'bad',
                    handler: 'fire',
                    label: '表达式失效',
                    kind: 'cron',
                    expression: '不是表达式',
                    persist: true,
                },
            ],
        })
    );

    const timers = new Timers({ file, resolve: hostOf(host) });
    timers.load();
    assert.equal(timers.defined, 2);

    timers.resume();
    assert.equal(timers.size, 1, '只有合法表达式的建了句柄');
    assert.equal(timers.has('good'), true);
    assert.equal(timers.has('bad'), false, '表达式失效的应丢弃');
    assert.ok(timers.get('good').nextRun > Date.now(), 'cron 应给出下次触发时刻');
    timers.dispose();
});

test('暂停中 reload 只重建定义，不会恢复计时', async () => {
    const file = path.join(await makeTempDir('timers-reload-'), 'timers.json');
    const host = { fire() {} };

    const first = new Timers({ file, resolve: hostOf(host) });
    first.interval('hb', 60_000, 'fire', { label: '心跳' });
    first.dispose();

    const timers = new Timers({ file, resolve: hostOf(host) });
    timers.load();
    timers.pause();
    assert.equal(timers.size, 0);

    assert.deepEqual(timers.reload(), { restored: 1, dropped: 0 });
    assert.equal(timers.defined, 1, '定义应重建回来');
    assert.equal(timers.size, 0, '暂停状态不能被 reload 打开');

    timers.resume();
    assert.equal(timers.size, 1);
    timers.dispose();
});

test('reload 报告过期丢弃的数量', async () => {
    const file = path.join(await makeTempDir('timers-reload-'), 'timers.json');

    await writeFile(
        file,
        JSON.stringify({
            tasks: [
                { key: 'stale', handler: 'fire', label: '过期', kind: 'at', at: Date.now() - 60_000, persist: true },
                { key: 'fresh', handler: 'fire', label: '未过期', kind: 'at', at: Date.now() + 60_000, persist: true },
            ],
        })
    );

    const timers = new Timers({ file, resolve: hostOf({ fire() {} }) });
    assert.deepEqual(timers.reload(), { restored: 1, dropped: 1 });
    timers.dispose();
});

test('实现缺失的记录标记为 orphan，不计入已恢复', async () => {
    const file = path.join(await makeTempDir('timers-orphan-'), 'timers.json');

    await writeFile(
        file,
        JSON.stringify({
            tasks: [
                {
                    key: 'gone',
                    handler: 'removedMethod',
                    label: '已失效',
                    kind: 'cron',
                    expression: '0 0 8 * * *',
                    persist: true,
                },
                {
                    key: 'ok',
                    handler: 'fire',
                    label: '正常',
                    kind: 'cron',
                    expression: '0 0 8 * * *',
                    persist: true,
                },
            ],
        })
    );

    const timers = new Timers({ file, resolve: hostOf({ fire() {} }) });
    assert.deepEqual(timers.reload(), { restored: 1, dropped: 0 });
    assert.equal(timers.get('gone').orphan, true);
    assert.equal(timers.get('ok').orphan, false);

    // 记录仍在磁盘，改回方法名即可恢复
    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(saved.tasks.map((task) => task.key).sort(), ['gone', 'ok']);
    timers.dispose();
});

test('登记时方法名写错同样标记为 orphan，与重启读回一致', async () => {
    const file = path.join(await makeTempDir('timers-orphan-'), 'timers.json');

    // 入口类上没有 remindDaily，与写错方法名等价
    const timers = new Timers({ file, resolve: hostOf({ fire() {} }) });
    timers.cron('daily', '0 0 8 * * *', 'remindDaily', { label: '写错方法名' });

    assert.equal(timers.defined, 1, '定义要保留');
    assert.equal(timers.size, 0, '实现缺失不该建句柄');
    assert.equal(timers.get('daily').orphan, true);

    // 重启后走 load()，结论必须一致
    timers.dispose();
    const reloaded = new Timers({ file, resolve: hostOf({ fire() {} }) });
    reloaded.load();
    assert.equal(reloaded.get('daily').orphan, true);
    assert.equal(reloaded.size, 0);
    reloaded.dispose();
});
