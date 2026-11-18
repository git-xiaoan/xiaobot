import test from 'node:test';
import assert from 'node:assert/strict';
import { EventBus, EventPriority, conversationKey } from '../../src/event/bus.js';
import { createMatcher } from '../../src/event/filter.js';
import { validateEvent } from '../../src/event/validate.js';
import { logger } from '../../src/shared/logger/logger.js';

const base = {
    id: 'e1',
    time: 1700000000,
    type: 'message',
    detail_type: 'private',
    sub_type: '',
    self: { platform: 'mock', user_id: '1' },
    message_id: 'm1',
    message: [{ type: 'text', data: { text: 'hi' } }],
    user_id: '9',
};

test('事件结构校验', () => {
    assert.equal(validateEvent(base).ok, true);
    assert.equal(validateEvent({ ...base, type: 'unknown' }).ok, false);
    assert.equal(validateEvent({ ...base, self: undefined }).ok, false);

    const meta = { id: 'm', time: 1, type: 'meta', detail_type: 'heartbeat', sub_type: '' };
    assert.equal(validateEvent(meta).ok, true);
});

test('过滤器支持字符串、对象与函数', () => {
    assert.equal(createMatcher('message')(base), true);
    assert.equal(createMatcher('message.private')(base), true);
    assert.equal(createMatcher('message.group')(base), false);
    assert.equal(createMatcher({ type: 'message', platform: 'mock' })(base), true);
    assert.equal(createMatcher({ platform: 'qq' })(base), false);
    assert.equal(createMatcher((event) => event.user_id === '9')(base), true);
    assert.equal(createMatcher(['notice', 'message'])(base), true);
});

test('过滤器是全框架唯一实现：对象写法在规则与订阅里语义一致', () => {
    // 曾经的缺陷：订阅与插件规则各自实现了一份过滤器，
    // 规则那份不支持对象写法，同一段 `event` 配置在两个 API 下行为不一致。
    const notice = { type: 'notice', detail_type: 'group_member_increase', sub_type: '', self: { platform: 'qq' } };

    assert.equal(createMatcher({ type: 'notice' })(notice), true, '对象写法必须可用，不能抛错');
    assert.equal(createMatcher({ platform: 'qq' })(notice), true);
    assert.equal(createMatcher({ type: 'message' })(notice), false);

    // 三段的点号写法：`normal` 视为「任意子类型」，不参与严格比较
    const groupMessage = { type: 'message', detail_type: 'group', sub_type: '' };
    assert.equal(createMatcher('message.group.normal')(groupMessage), true);
    assert.equal(createMatcher('message.group')(groupMessage), true);
    // 非 normal 的子类型才是严格比较
    assert.equal(createMatcher('message.group.anonymous')(groupMessage), false);
    assert.equal(createMatcher('message.group.anonymous')({ ...groupMessage, sub_type: 'anonymous' }), true);

    // 单段写法沿用便利语义：type 或 detail_type 命中即可
    assert.equal(createMatcher('group_member_increase')(notice), true);
    assert.equal(createMatcher('')(notice), true, '空字符串等价于不过滤');
});

test('订阅、分发与注销', async () => {
    const bus = new EventBus();
    const seen = [];
    const off = bus.subscribe({ owner: 'p1', matcher: 'message', handler: (event) => seen.push(event.id) });
    bus.subscribe({ owner: 'p2', matcher: 'notice', handler: () => seen.push('notice') });

    await bus.publish({ ...base, id: 'a' });
    assert.deepEqual(seen, ['a']);

    off();
    await bus.publish({ ...base, id: 'b' });
    assert.deepEqual(seen, ['a']);
    assert.equal(bus.size, 1);
});

test('相同 id 的事件只处理一次', async () => {
    const bus = new EventBus({ dedupe: { ttl: 60, max: 100 } });
    let count = 0;
    bus.subscribe({ handler: () => (count += 1) });

    await bus.publish({ ...base, id: 'dup' });
    const second = await bus.publish({ ...base, id: 'dup' });
    assert.equal(count, 1);
    assert.equal(second.skipped, 'duplicate');
});

test('事件处理失败后不自动重试，仍按最多处理一次处理', async () => {
    const bus = new EventBus({ dedupe: { ttl: 60, max: 100 } });
    let count = 0;
    bus.subscribe({
        handler: () => {
            count += 1;
            throw new Error('handler failed');
        },
    });

    const first = await bus.publish({ ...base, id: 'failed-once' });
    const second = await bus.publish({ ...base, id: 'failed-once' });

    assert.equal(first.failed, 1);
    assert.equal(second.skipped, 'duplicate');
    assert.equal(count, 1);
});

test('非法事件被丢弃且不触发订阅者', async () => {
    const bus = new EventBus();
    let count = 0;
    bus.subscribe({ handler: () => (count += 1) });
    const result = await bus.publish({ id: 'x' });
    assert.equal(result.ok, false);
    assert.equal(count, 0);
});

test('同一会话串行，跨会话并行', async () => {
    const bus = new EventBus();
    const order = [];
    bus.subscribe({
        handler: async (event) => {
            const tag = event.user_id;
            order.push(`${tag}:start`);
            await new Promise((resolve) => setTimeout(resolve, tag === '1' ? 30 : 5));
            order.push(`${tag}:end`);
        },
    });

    await Promise.all([
        bus.publish({ ...base, id: 's1', user_id: '1' }),
        bus.publish({ ...base, id: 's2', user_id: '2' }),
    ]);

    assert.deepEqual(order, ['1:start', '2:start', '2:end', '1:end']);
});

// ── 插件并行 ───────────────────────────────────────────────

test('同优先级的订阅者并行，慢的不再拖住快的', async () => {
    const bus = new EventBus();
    const order = [];

    bus.subscribe({
        owner: 'slow-plugin',
        handler: async () => {
            order.push('slow:start');
            await new Promise((resolve) => setTimeout(resolve, 120));
            order.push('slow:end');
        },
    });
    bus.subscribe({ owner: 'fast-plugin', handler: () => void order.push('fast') });

    const started = Date.now();
    await bus.publish({ ...base, id: 'p-1' });

    assert.deepEqual(order, ['slow:start', 'fast', 'slow:end'], '快插件不等慢插件');
    assert.ok(Date.now() - started < 200, '总耗时约等于最慢的那个，而不是两者之和');
});

test('并行时任一处理器抛错不影响其它处理器', async () => {
    const bus = new EventBus();
    const done = [];

    bus.subscribe({
        owner: 'boom',
        handler: () => {
            throw new Error('炸了');
        },
    });
    bus.subscribe({
        owner: 'ok',
        handler: async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            done.push('ok');
        },
    });

    await bus.publish({ ...base, id: 'boom-1' });
    assert.deepEqual(done, ['ok']);
});

test('高优先级订阅者 stop 后，低优先级的整组不执行', async () => {
    const bus = new EventBus();
    const hits = [];

    bus.subscribe({
        owner: 'kernel',
        priority: EventPriority.KERNEL,
        handler: (event, meta, ctx) => {
            hits.push('kernel');
            ctx.stop();
        },
    });
    bus.subscribe({ owner: 'p1', handler: () => void hits.push('p1') });
    bus.subscribe({ owner: 'p2', handler: () => void hits.push('p2') });

    await bus.publish({ ...base, id: 'k-1' });
    assert.deepEqual(hits, ['kernel'], '插件整组被拦下');
});

test('低优先级订阅者不会先于高优先级执行', async () => {
    const bus = new EventBus();
    const order = [];

    // 注册顺序故意颠倒：低优先级先注册
    bus.subscribe({ owner: 'low', priority: 10, handler: () => void order.push('low') });
    bus.subscribe({ owner: 'high', priority: EventPriority.KERNEL, handler: () => void order.push('high') });

    await bus.publish({ ...base, id: 'prio-1' });
    assert.deepEqual(order, ['high', 'low'], '按优先级排序，与注册顺序无关');
});

test('同一会话的多条事件之间仍然串行', async () => {
    const bus = new EventBus();
    const log = [];

    bus.subscribe({
        owner: 'A',
        handler: async (event) => {
            log.push(`A-start-${event.id}`);
            await new Promise((resolve) => setTimeout(resolve, 30));
            log.push(`A-end-${event.id}`);
        },
    });
    bus.subscribe({ owner: 'B', handler: (event) => void log.push(`B-${event.id}`) });

    // 不 await 第一条，模拟两条消息几乎同时到达
    await Promise.all([bus.publish({ ...base, id: 'c1' }), bus.publish({ ...base, id: 'c2' })]);

    assert.deepEqual(log, ['A-start-c1', 'B-c1', 'A-end-c1', 'A-start-c2', 'B-c2', 'A-end-c2']);
});

test('非法过滤器（正则 / Date / Map）直接报错，而不是静默匹配全部', () => {
    for (const bad of [/^message/, new Date(), new Map(), new Set()]) {
        assert.throws(() => createMatcher(bad), /无效的事件过滤器/, `${bad?.constructor?.name} 应被拒绝`);
    }
});

// ── 去重容量 ───────────────────────────────────────────────

test('去重容量溢出时不会误删窗口内未过期的记录', async () => {
    const bus = new EventBus({ dedupe: { ttl: 300, max: 3 } });

    // a、b 都远未过期；插入 c 时超出 max，不能因为「容量到了」就把 a 删掉
    await bus.publish({ ...base, id: 'a' });
    await bus.publish({ ...base, id: 'b' });
    await bus.publish({ ...base, id: 'c' });

    const again = await bus.publish({ ...base, id: 'a' });
    assert.equal(again.skipped, 'duplicate', '窗口内的事件重发必须被识别为重复');
});

test('窗口内事件数超过容量时告警，而不是静默降级', async () => {
    const lines = [];
    logger.use({ write: (level, message) => lines.push({ level, message }) });

    const bus = new EventBus({ dedupe: { ttl: 300, max: 2 } });
    for (const id of ['a', 'b', 'c', 'd']) {
        await bus.publish({ ...base, id });
    }

    assert.ok(
        lines.some((line) => line.level === 'warn' && line.message.includes('去重容量不足')),
        `应提示容量不足，实际：${lines.map((line) => line.message).join(' | ')}`
    );
});

test('超过 TTL 的事件不算重复', async () => {
    const bus = new EventBus({ dedupe: { ttl: 0.02, max: 100 } });
    await bus.publish({ ...base, id: 'ttl' });
    await new Promise((resolve) => setTimeout(resolve, 40));

    const again = await bus.publish({ ...base, id: 'ttl' });
    assert.equal(again.skipped, undefined, '过期后重发应被正常处理');
});

// ── 返回值 ─────────────────────────────────────────────────

test('publish 返回处理统计，ok 仍表示「事件被接受」', async () => {
    const bus = new EventBus();
    bus.subscribe({ owner: 'ok', handler: () => {} });
    bus.subscribe({
        owner: 'boom',
        handler: () => {
            throw new Error('炸了');
        },
    });

    const result = await bus.publish({ ...base, id: 'stat-1' });
    assert.equal(result.ok, true, 'ok 表示事件被接受，不表示全部处理成功');
    assert.equal(result.total, 2);
    assert.equal(result.failed, 1);
    assert.equal(result.stopped, false);
});

test('无订阅者时统计为 0', async () => {
    const bus = new EventBus();
    const result = await bus.publish({ ...base, id: 'none-1' });
    assert.deepEqual(result, { ok: true, total: 0, failed: 0, stopped: false });
});

test('handler 抛错不影响其它订阅者', async () => {
    const bus = new EventBus();
    let reached = false;
    bus.subscribe({
        handler: () => {
            throw new Error('boom');
        },
    });
    bus.subscribe({ handler: () => (reached = true) });
    await bus.publish({ ...base, id: 'err' });
    assert.equal(reached, true);
});

test('会话键区分账号、类型与目标', () => {
    assert.equal(conversationKey(base), 'mock:1|private|9');
    assert.notEqual(conversationKey(base), conversationKey({ ...base, group_id: 'g1' }));
});

test('事件校验拒绝非数组 message 与非法 platform', () => {
    // OneBot v12 要求事件里的 message 是消息段数组；适配器写成字符串必须当场暴露
    assert.equal(validateEvent({ ...base, message: 'hi' }).ok, false);
    assert.equal(validateEvent({ ...base, message: [{ type: '' }] }).ok, false);
    assert.equal(validateEvent({ ...base, self: { platform: 'QQ', user_id: '1' } }).ok, false);
    assert.equal(validateEvent({ ...base, detail_type: '' }).ok, false);

    const invalid = validateEvent({ ...base, message: 'hi' });
    assert.ok(invalid.errors.some((error) => error.includes('message 数组')));
});

test('事件里的消息段与动作参数走同一套校验', () => {
    // 段结构：data 必须是对象
    assert.equal(validateEvent({ ...base, message: [{ type: 'image', data: 'not-an-object' }] }).ok, false);
    // data 不得包含保留字段 type
    assert.equal(validateEvent({ ...base, message: [{ type: 'image', data: { type: 'x' } }] }).ok, false);
    // 已注册类型的必填字段缺失
    assert.equal(validateEvent({ ...base, message: [{ type: 'image', data: {} }] }).ok, false);
    assert.equal(validateEvent({ ...base, message: [{ type: 'text', data: {} }] }).ok, false);
    // 合法段照常通过
    assert.equal(validateEvent({ ...base, message: [{ type: 'image', data: { file_id: 'f' } }] }).ok, true);
    // 未注册的扩展段只校验结构，不做必填检查
    assert.equal(validateEvent({ ...base, message: [{ type: 'custom.seg', data: {} }] }).ok, true);

    const messages = validateEvent({ ...base, message: [{ type: 'image', data: {} }] }).errors;
    assert.ok(messages.some((error) => error.includes('message[0]')), '错误信息应指出具体段序号');
});

test('事件处理超时归为处理器错误而非网络错误', async (t) => {
    const lines = [];
    // 日志单例：临时接管写入端，用例结束后还原
    logger.use({ write: (level, message) => lines.push(message) });
    t.after(() => logger.use({ write: () => {} }));

    const bus = new EventBus({ handlerTimeout: 30 });
    bus.subscribe({ owner: 'slow', handler: () => new Promise(() => {}) });

    await bus.publish({ ...base, id: 'slow' });
    assert.ok(
        lines.some((line) => line.includes('超时')),
        '应记录超时'
    );
});
