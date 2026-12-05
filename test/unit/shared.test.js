import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { makeTempDir } from '../helpers/temp-dir.js';
import { Timers } from '../../sdk/runtime/timers/index.js';
import { createStorage } from '../../src/shared/storage/index.js';
import { truncate, describeScope, messageOf, withTimeout } from '../../src/shared/util.js';
import { normalizeMessage, extractText, toAltMessage } from '../../src/shared/message/message.js';
import { segmentAlt, seg } from '../../src/shared/message/segment.js';
import { logger } from '../../src/shared/logger/logger.js';
import { ConfigError, XiaobotError } from '../../src/shared/errors.js';
import { VERSION } from '../../src/shared/version.js';

/** 静默日志写入端，避免测试输出污染 */
test.before(() => logger.use({ write: () => {} }));

// ── 定时器 ───────────────────────────────────────────────

test('interval / timeout 拒绝非正数间隔', () => {
    const timers = new Timers();
    for (const bad of [0, -1, NaN, Infinity, '100', undefined]) {
        assert.throws(() => timers.interval('k', bad, () => {}), /间隔必须是正的有限数/, `interval(${bad})`);
        assert.throws(() => timers.timeout('k', bad, () => {}), /间隔必须是正的有限数/, `timeout(${bad})`);
    }
    timers.dispose();
});

test('key 必须是非空字符串', () => {
    const timers = new Timers();
    for (const bad of ['', '   ', null, undefined, 1]) {
        assert.throws(() => timers.interval(bad, 1000, () => {}), /需要非空字符串 key/);
    }
    timers.dispose();
});

test('非法 cron 表达式直接报错', () => {
    const timers = new Timers();
    assert.throws(() => timers.cron('k', '', () => {}), /cron 表达式必须是非空字符串/);
    assert.throws(() => timers.cron('k', '不是表达式', () => {}), /无效的 cron 表达式/);
    timers.dispose();
});

test('cancel 幂等，dispose 清空全部任务', () => {
    const timers = new Timers();
    const first = timers.interval('a', 60_000, () => {});
    timers.timeout('b', 60_000, () => {});
    assert.equal(timers.size, 2);

    // 重复取消不应把别的任务一起抹掉
    assert.equal(first.cancel(), true);
    assert.equal(first.cancel(), false);
    assert.equal(timers.size, 1);

    timers.dispose();
    assert.equal(timers.size, 0);
});

test('同一个 key 再次登记即更新，不会重复创建', async () => {
    const file = path.join(await makeTempDir('timers-'), 'timers.json');
    const timers = new Timers({ file });

    timers.interval('heartbeat', 60_000, () => {}, { label: '第一次' });
    timers.interval('heartbeat', 30_000, () => {}, { label: '第二次' });

    assert.equal(timers.defined, 1, '同一 key 只应有一条定义');
    assert.equal(timers.size, 1, '同一 key 只应有一个句柄');
    assert.equal(timers.get('heartbeat').label, '第二次', '后登记的覆盖前一条');
    timers.dispose();
});

test('timeout 触发后自动出表', async () => {
    const timers = new Timers();
    let count = 0;
    timers.timeout('once', 5, () => {
        count += 1;
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(count, 1);
    assert.equal(timers.size, 0, '一次性任务触发后不应留在表里');
    assert.equal(timers.defined, 0, '定义也应清出');
    timers.dispose();
});

test('回调异常交给 onError，不中断进程', async () => {
    /** @type {Array<[string, string]>} */
    const errors = [];
    const timers = new Timers({ onError: (error, label) => errors.push([label, error.message]) });

    timers.timeout(
        'boom',
        1,
        () => {
            throw new Error('boom');
        },
        { label: '测试任务' }
    );

    // 等回调真的执行完：全量并发跑测试时 40ms 偶发不足，给足余量但不拖慢整体
    for (let i = 0; i < 50 && errors.length === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(errors, [['测试任务', 'boom']]);
    timers.dispose();
});

test('暂停取消句柄但保留定义，恢复后重建', async () => {
    let count = 0;
    const timers = new Timers();

    timers.interval('tick', 10, () => {
        count += 1;
    });

    await new Promise((resolve) => setTimeout(resolve, 35));
    const before = count;
    assert.ok(before >= 1, '暂停前应触发过');

    timers.pause();
    assert.equal(timers.size, 0, '暂停后句柄应为 0');
    assert.equal(timers.defined, 1, '定义应保留');

    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(count, before, '暂停期间不应触发');

    timers.resume();
    assert.equal(timers.size, 1, '恢复后句柄重建');
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.ok(count > before, '恢复后应继续触发');

    timers.dispose();
});

test('方法名任务落盘，重启后按名字还原', async () => {
    const file = path.join(await makeTempDir('timers-'), 'timers.json');

    const host = { tick() {} };
    const resolve = (name) => (typeof host[name] === 'function' ? host[name].bind(host) : null);

    const first = new Timers({ resolve, file });
    first.interval('heartbeat', 60_000, 'tick', { label: '心跳' });
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
        tasks: [
            {
                key: 'heartbeat',
                handler: 'tick',
                label: '心跳',
                kind: 'interval',
                ms: 60_000,
                persist: true,
                catchUp: false,
            },
        ],
        lastRun: {},
    });
    first.dispose();

    // 模拟进程重启：新实例读回定义并重建
    const second = new Timers({ resolve, file });
    second.load();
    assert.equal(second.defined, 1, '应从磁盘还原定义');
    second.resume();
    assert.equal(second.size, 1, '应重建出句柄');
    second.dispose();
});

test('函数任务不落盘，并给出告警', async () => {
    /** @type {string[]} */
    const warnings = [];
    logger.use({ write: (level, message) => warnings.push(`${level}:${message}`) });

    const file = path.join(await makeTempDir('timers-'), 'timers.json');
    const timers = new Timers({ file });
    timers.interval('closure', 60_000, () => {}, { label: '闭包任务' });

    assert.equal(existsSync(file), false, '函数任务不应写文件');
    assert.ok(
        warnings.some((line) => line.includes('无法持久化')),
        `应告警，实际：${warnings.join(' | ')}`
    );
    timers.dispose();
});

test('持久化定义找不到实现时保留记录并告警', async () => {
    /** @type {string[]} */
    const warnings = [];
    logger.use({ write: (level, message) => warnings.push(`${level}:${message}`) });

    const dir = await makeTempDir('timers-');
    const file = path.join(dir, 'timers.json');
    await writeFile(
        file,
        JSON.stringify({
            tasks: [
                {
                    key: 'gone',
                    handler: 'gone',
                    label: '已删除',
                    kind: 'cron',
                    expression: '0 0 8 * * *',
                    persist: true,
                },
            ],
        })
    );

    const timers = new Timers({ file, resolve: () => null });
    timers.load();
    assert.equal(timers.size, 0, '实现不存在时不应建句柄');
    // 记录必须保留：否则下一次写入会把用户的任务永久洗掉
    assert.equal(timers.defined, 1, '定义应保留在表里');
    assert.ok(
        warnings.some((line) => line.includes('找不到对应方法')),
        `应告警，实际：${warnings.join(' | ')}`
    );

    timers.resume();
    assert.equal(timers.size, 0, '恢复时也不能为它建句柄');
    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(saved.tasks.length, 1, '磁盘上的记录不能被洗掉');
    assert.equal(saved.tasks[0].key, 'gone');
    timers.dispose();
});

// ── 存储 ───────────────────────────────────────────────────

test('子命名空间隔离，keys 返回短键', () => {
    const root = createStorage({ namespace: 'kernel' });
    const a = root.namespaceOf('plugin:a');
    const b = root.namespaceOf('plugin:b');

    a.set('k', 1);
    b.set('k', 2);

    assert.equal(a.get('k'), 1);
    assert.equal(b.get('k'), 2);
    assert.deepEqual(a.keys(), ['k'], 'keys 不带命名空间前缀');
    assert.deepEqual(root.keys(), ['plugin:a:k', 'plugin:b:k']);
});

test('clear 只清当前命名空间', () => {
    const root = createStorage();
    const a = root.namespaceOf('a');
    const b = root.namespaceOf('b');
    a.set('k', 1);
    b.set('k', 2);

    a.clear();
    assert.equal(a.has('k'), false);
    assert.equal(b.get('k'), 2);
});

test('update 是读改写，fallback 生效', () => {
    const store = createStorage();
    assert.equal(
        store.update('n', (value) => (value ?? 0) + 1),
        1
    );
    assert.equal(
        store.update('n', (value) => value + 1),
        2
    );
    assert.equal(store.get('missing', 'x'), 'x');
});

// ── 工具函数 ───────────────────────────────────────────────

test('truncate 的边界', () => {
    assert.equal(truncate('abc', 0), '', '截断到 0 字符应返回空串');
    assert.equal(truncate('abc', -1), '');
    assert.equal(truncate('abc', 10), 'abc');
    assert.equal(truncate('abcdef', 4), 'abc…');
    assert.equal(truncate('a\nb'), 'a⏎b', '换行换成符号，保持一行');
    assert.equal(truncate(null), '');
});

test('describeScope 的三种会话与 includeUser', () => {
    assert.equal(describeScope({ group_id: '1' }), '群 1');
    assert.equal(describeScope({ guild_id: 'g', channel_id: 'c' }), '频道 g/c');
    assert.equal(describeScope({ channel_id: 'c' }), '频道 ?/c');
    assert.equal(describeScope({ user_id: 'u' }), '私聊 u');
    assert.equal(describeScope({ user_id: 'u' }, { includeUser: false }), '私聊');
    assert.equal(describeScope({}), '私聊');
    assert.equal(describeScope({ group_id: 0 }), '私聊', '0 不算有效的群号');
});

test('messageOf 把任意抛出值转成一句话', () => {
    assert.equal(messageOf(new Error('boom')), 'boom');
    assert.equal(messageOf('text'), 'text');
    assert.equal(messageOf(42), '42');
});

test('withTimeout 超时后原 Promise 再 reject 不会产生 unhandledRejection', async () => {
    const unhandled = [];
    const onUnhandled = (error) => unhandled.push(error);
    process.on('unhandledRejection', onUnhandled);

    let rejectLater;
    const pending = new Promise((_, reject) => {
        rejectLater = reject;
    });
    const wrapped = withTimeout(pending, 20, 'timeout', 20002).catch((error) => error.message);
    await new Promise((resolve) => setTimeout(resolve, 40));
    rejectLater(new Error('晚到的失败'));
    await new Promise((resolve) => setTimeout(resolve, 40));

    process.off('unhandledRejection', onUnhandled);
    assert.equal(await wrapped, 'timeout');
    assert.deepEqual(unhandled, []);
});

// ── 消息段 ─────────────────────────────────────────────────

test('normalizeMessage 对已是标准形态的数组原样返回（不复制）', () => {
    const message = [seg.text('hi')];
    assert.equal(normalizeMessage(message), message, '不应新建数组');
});

test('normalizeMessage 仍规范化非标准输入', () => {
    assert.deepEqual(normalizeMessage('hi'), [seg.text('hi')]);
    assert.deepEqual(normalizeMessage({ type: 'text', data: { text: 'x' } }), [seg.text('x')]);
    assert.deepEqual(normalizeMessage(undefined), []);
    assert.throws(() => normalizeMessage([{ data: {} }]), /缺少 type/);
});

test('extractText / toAltMessage 在快速路径下仍正确', () => {
    const message = [seg.text('a'), seg.image('f'), seg.text('b')];
    assert.equal(extractText(message), 'ab');
    assert.equal(toAltMessage(message), 'a[图片]b');
});

test('segmentAlt 对坏输入有兜底', () => {
    assert.equal(segmentAlt(null), '[未知消息段]');
    assert.equal(segmentAlt(undefined), '[未知消息段]');
    assert.equal(segmentAlt({ type: 'unknown_seg' }), '[unknown_seg]');
    assert.equal(segmentAlt(seg.text('x')), 'x');
});

// ── 错误与版本 ─────────────────────────────────────────────

test('错误层级与 retcode', () => {
    const error = new ConfigError('bad config');
    assert.ok(error instanceof XiaobotError);
    assert.ok(error instanceof Error);
    assert.equal(error.name, 'ConfigError');
    assert.equal(error.code, 'ERR_CONFIG');
    assert.equal(error.retcode, null, '配置错误不属于动作错误');

    const cause = new Error('inner');
    assert.equal(new ConfigError('outer', { cause }).cause, cause);
});

test('版本号从 package.json 读出', () => {
    assert.match(VERSION, /^\d+\.\d+\.\d+/);
});
