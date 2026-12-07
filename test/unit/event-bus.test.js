import test from 'node:test';
import assert from 'node:assert/strict';
import { EventBus } from '../../src/event/bus.js';
import { TriggerTable } from '../../src/event/trigger-table.js';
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

test('过滤器只接受字符串与字符串数组', () => {
    assert.equal(createMatcher('message')(base), true);
    assert.equal(createMatcher('message.private')(base), true);
    assert.equal(createMatcher('message.group')(base), false);
    assert.equal(createMatcher(['notice', 'message'])(base), true);

    // 函数与对象已不支持：自定义条件写在处理器里
    assert.throws(() => createMatcher((event) => event.user_id === '9'), /只能是字符串或字符串数组/);
    assert.throws(() => createMatcher({ type: 'message' }), /只能是字符串或字符串数组/);
});

test('过滤器语义：点号写法与单段便利', () => {
    const notice = { type: 'notice', detail_type: 'group_member_increase', sub_type: '', self: { platform: 'qq' } };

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

test('过滤器拼写错误在注册时报错，不静默失效', () => {
    // 四段：多写的一段会被截断，规则语义与作者预期不一致
    assert.throws(() => createMatcher('message.group.normal.extra'), /最多三段/);
    // 空段：会编译成永不匹配的条件，插件要等其他迹象才发现
    assert.throws(() => createMatcher('message..normal'), /不能为空/);
    assert.throws(() => createMatcher('message.'), /不能为空/);
    assert.throws(() => createMatcher('.'), /不能为空/);
    // 段内空格同样永远匹配不上
    assert.throws(() => createMatcher('message group'), /段内不能有空格/);
    // 点号两侧的空格只是排版，按正常写法处理
    assert.equal(createMatcher(' message . group ')({ type: 'message', detail_type: 'group' }), true);
});

test('触发器 priority 非数字时用默认值，不把 null 当成 0', async () => {
    const table = new TriggerTable();
    const order = [];
    // null 曾因 Number(null) === 0 抢到 100 之前
    table.add({ owner: 'b', priority: null, handler: () => { order.push('b'); return true; } });
    table.add({ owner: 'a', priority: 100, handler: () => { order.push('a'); return true; } });
    table.add({ owner: 'c', handler: () => { order.push('c'); return true; } });

    await table.dispatch({ id: 'e', type: 'x', detail_type: 'x' }, {});
    assert.equal(order[0], 'a', 'priority 100 应最先');
    assert.deepEqual(order.slice(1).sort(), ['b', 'c'], 'null 与未写都按默认 5000');
});

test('事件交给唯一的分发者', async () => {
    const bus = new EventBus();
    const seen = [];
    bus.setDispatcher((event) => {
        seen.push(event.id);
        return false;
    });

    const result = await bus.publish({ ...base, id: 'a' });
    assert.deepEqual(seen, ['a']);
    assert.equal(result.passed, false, '分发者没返回 true 就不算放行');
});

test('没有分发者时事件被接受但不处理', async () => {
    const bus = new EventBus();
    const result = await bus.publish({ ...base, id: 'none' });
    assert.deepEqual(result, { ok: true, passed: false });
});

test('分发者返回 true 视为允许传递', async () => {
    const bus = new EventBus();
    bus.setDispatcher(() => true);
    const result = await bus.publish({ ...base, id: 'pass-1' });
    assert.equal(result.passed, true);
});

test('相同 id 的事件只处理一次', async () => {
    const bus = new EventBus({ dedupe: { ttl: 60, max: 100 } });
    let count = 0;
    bus.setDispatcher(() => {
        count += 1;
        return false;
    });

    await bus.publish({ ...base, id: 'dup' });
    const second = await bus.publish({ ...base, id: 'dup' });
    assert.equal(count, 1);
    assert.equal(second.skipped, 'duplicate');
});

test('分发者抛错也不自动重试，仍按最多处理一次处理', async () => {
    const bus = new EventBus({ dedupe: { ttl: 60, max: 100 } });
    let count = 0;
    bus.setDispatcher(() => {
        count += 1;
        throw new Error('handler failed');
    });

    const first = await bus.publish({ ...base, id: 'failed-once' });
    const second = await bus.publish({ ...base, id: 'failed-once' });

    assert.equal(first.passed, false, '抛错按未放行处理');
    assert.equal(second.skipped, 'duplicate');
    assert.equal(count, 1);
});

test('非法事件被丢弃且不交给分发者', async () => {
    const bus = new EventBus();
    let count = 0;
    bus.setDispatcher(() => {
        count += 1;
        return true;
    });
    const result = await bus.publish({ id: 'x' });
    assert.equal(result.ok, false);
    assert.equal(count, 0);
});

test('不同事件并行处理，互不阻塞', async () => {
    const bus = new EventBus();
    const order = [];
    bus.setDispatcher(async (event) => {
        const tag = event.user_id;
        order.push(`${tag}:start`);
        await new Promise((resolve) => setTimeout(resolve, tag === '1' ? 30 : 5));
        order.push(`${tag}:end`);
        return false;
    });

    await Promise.all([
        bus.publish({ ...base, id: 's1', user_id: '1' }),
        bus.publish({ ...base, id: 's2', user_id: '2' }),
    ]);

    assert.deepEqual(order, ['1:start', '2:start', '2:end', '1:end']);
});

test('同一会话的多条事件也互不阻塞', async () => {
    const bus = new EventBus();
    const log = [];
    bus.setDispatcher(async (event) => {
        log.push(`start-${event.id}`);
        await new Promise((resolve) => setTimeout(resolve, 30));
        log.push(`end-${event.id}`);
        return false;
    });

    // 不 await 第一条，模拟两条消息几乎同时到达
    await Promise.all([bus.publish({ ...base, id: 'c1' }), bus.publish({ ...base, id: 'c2' })]);

    // 第二条不等第一条跑完：两个 start 都会先出现
    assert.deepEqual(log.slice(0, 2).sort(), ['start-c1', 'start-c2'], '后一条不被前一条卡住');
    assert.equal(log.length, 4);
});

test('非法过滤器（正则 / Date / Map）直接报错，而不是静默匹配全部', () => {
    for (const bad of [/^message/, new Date(), new Map(), new Set()]) {
        assert.throws(() => createMatcher(bad), /无效的事件过滤器/, `${bad?.constructor?.name} 应被拒绝`);
    }
});

// ── 全局触发表 ─────────────────────────────────────────────

test('触发表按 priority → 归属 → 登记顺序执行', async () => {
    const table = new TriggerTable();
    const order = [];

    /** 记录并声明允许继续 */
    const pass = (tag) => () => {
        order.push(tag);
        return true;
    };

    table.add({ owner: 'b-plugin', priority: 5000, handler: pass('b-5000') });
    table.add({ owner: 'a-plugin', priority: 5000, handler: pass('a-5000') });
    table.add({ owner: 'a-plugin', priority: 4000, handler: pass('a-4000') });
    table.add({ owner: 'a-plugin', priority: 5000, handler: pass('a-5000-2') });

    await table.dispatch(base, {});
    assert.deepEqual(order, ['a-4000', 'a-5000', 'a-5000-2', 'b-5000'], '同优先级按插件 ID，再按登记顺序');
});

test('触发表：handler 返回 true 才继续，false 就停', async () => {
    const table = new TriggerTable();
    const order = [];

    table.add({
        owner: 'gallery-plugin',
        priority: 4000,
        handler: () => {
            order.push('gallery');
            return false;
        },
    });
    table.add({
        owner: 'aichat-plugin',
        priority: 5000,
        handler: () => {
            order.push('aichat');
            return false;
        },
    });

    const passed = await table.dispatch(base, {});
    assert.equal(passed, false, '有人拦住就不算传递完成');
    assert.deepEqual(order, ['gallery'], 'false = 不传递，低优先级收不到');
});

test('触发表：没返回值或抛错都按不传递处理', async () => {
    const table = new TriggerTable();
    const order = [];

    table.add({ owner: 'p1', priority: 100, handler: () => void order.push('p1') });
    table.add({ owner: 'p2', priority: 200, handler: () => void order.push('p2') });

    await table.dispatch(base, {});
    assert.deepEqual(order, ['p1'], 'undefined 视为不传递');

    const boom = new TriggerTable();
    const boomOrder = [];
    boom.add({
        owner: 'boom',
        priority: 100,
        handler: () => {
            boomOrder.push('boom');
            throw new Error('炸了');
        },
    });
    boom.add({ owner: 'after', priority: 200, handler: () => void boomOrder.push('after') });

    await boom.dispatch(base, {});
    assert.deepEqual(boomOrder, ['boom'], '抛错也停止传递');
});

test('触发表的 event 过滤器与 test 条件同时生效', async () => {
    const table = new TriggerTable();
    const hits = [];

    table.add({
        owner: 'p',
        filter: 'notice',
        handler: () => void hits.push('notice-only'),
    });
    table.add({
        owner: 'p',
        test: (event) => (event.user_id === '9' ? { ok: true } : null),
        handler: (event, meta, detail) => void hits.push(`detail:${detail.ok}`),
    });

    await table.dispatch(base, {});
    assert.deepEqual(hits, ['detail:true'], '过滤不命中的条目不执行，test 的返回值作为 detail');
});

test('触发表在分发期间被注销，不影响本次遍历', async () => {
    const table = new TriggerTable();
    const order = [];
    let offLast = null;

    table.add({
        owner: 'a',
        priority: 100,
        handler: () => {
            order.push('a');
            // 模拟插件停用：遍历过程中注销后面的条目
            offLast?.();
            return true;
        },
    });
    offLast = table.add({ owner: 'b', priority: 200, handler: () => void order.push('b') });

    await table.dispatch(base, {});
    assert.deepEqual(order, ['a', 'b'], '快照遍历，不因中途注销而跳过后面的条目');
    assert.equal(table.size, 1);
});

test('触发表的 test 抛错只跳过该条，不影响其它条目', async () => {
    const table = new TriggerTable();
    const hits = [];

    table.add({
        owner: 'boom',
        priority: 100,
        test: () => {
            throw new Error('测试抛错');
        },
        handler: () => void hits.push('boom'),
    });
    table.add({ owner: 'ok', priority: 200, handler: () => void hits.push('ok') });

    await table.dispatch(base, {});
    assert.deepEqual(hits, ['ok']);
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

test('publish 的 ok 表示事件被接受，passed 是分发者的结论', async () => {
    const bus = new EventBus();
    bus.setDispatcher(() => false);

    const result = await bus.publish({ ...base, id: 'stat-1' });
    assert.equal(result.ok, true, 'ok 表示事件被接受');
    assert.equal(result.passed, false, 'passed 表示分发者有没有放行');
});

test('分发者抛错时记日志且 passed 为 false', async (t) => {
    const lines = [];
    t.after(() => logger.use({ write: () => {} }));
    logger.use({ write: (level, message) => lines.push(message) });

    const bus = new EventBus();
    bus.setDispatcher(() => {
        throw new Error('boom');
    });

    const result = await bus.publish({ ...base, id: 'err' });
    assert.equal(result.passed, false);
    assert.ok(
        lines.some((line) => line.includes('boom')),
        '应记录错误'
    );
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
    assert.ok(
        messages.some((error) => error.includes('message[0]')),
        '错误信息应指出具体段序号'
    );
});

test('事件处理超时归为处理器错误而非网络错误', async (t) => {
    const lines = [];
    // 日志单例：临时接管写入端，用例结束后还原
    logger.use({ write: (level, message) => lines.push(message) });
    t.after(() => logger.use({ write: () => {} }));

    const bus = new EventBus({ handlerTimeout: 30 });
    bus.setDispatcher(() => new Promise(() => {}));

    const result = await bus.publish({ ...base, id: 'slow' });
    assert.equal(result.passed, false, '超时按未放行处理');
    assert.ok(
        lines.some((line) => line.includes('超时')),
        '应记录超时'
    );
});
