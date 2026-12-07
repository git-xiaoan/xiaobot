import test from 'node:test';
import assert from 'node:assert/strict';
import { TriggerTable } from '../../src/event/trigger-table.js';
import { CommandRegistry } from '../../src/command/registry.js';
import { registerKernelCommands } from '../../src/command/kernel.js';
import { formatStatus, restart } from '../../src/command/builtin/system.js';
import { AccountManager } from '../../src/core/account/manager.js';
import { collectErrors, normalize } from '../../src/core/config/schema.js';

/** 一条合法的私聊消息事件 */
let seq = 0;
function messageEvent(text, { userId = '20001', platform = 'mock', selfId = '10000', id } = {}) {
    seq += 1;
    const eventId = id ?? `e${seq}`;
    return {
        id: eventId,
        time: 1700000000,
        type: 'message',
        detail_type: 'private',
        sub_type: '',
        self: { platform, user_id: selfId },
        message_id: `m-${eventId}`,
        message: [{ type: 'text', data: { text } }],
        user_id: userId,
    };
}

/**
 * 假 App：只提供指令用到的部分
 *
 * 账号用真实的 `Account`（而不是裸对象），这样“主人按账号独立”能被真正验证。
 */
function fakeApp({ plugins = {}, sent = [], accounts } = {}) {
    const manager = new AccountManager();
    for (const descriptor of accounts ?? [
        { id: 'mock-bot', self: { platform: 'mock', user_id: '10000' }, adapterId: 'mock', owner: ['20001'] },
    ]) {
        manager.register(descriptor);
    }

    return {
        accounts: manager,
        adapters: new Map([['mock', {}]]),
        dispatcher: {
            call: async ({ params }) => {
                sent.push(params);
                return { status: 'ok', retcode: 0, data: {} };
            },
        },
        plugins,
        sent,
    };
}

/** 记录调用并返回可序列化状态的假 PluginManager */
function fakePlugins(records) {
    const make = (id, state, generation = 1) => ({
        id,
        state,
        generation,
        error: null,
        // 与 PluginInstance.summary() 一致：active 与 started 都算运行中
        running: state === 'active' || state === 'started',
        manifest: {
            id,
            name: id,
            titles: ['示例'],
            version: '1.0.0',
            description: '测试用',
            dir: `/tmp/${id}`,
        },
    });

    const instances = new Map([
        ['example', make('example', 'active')],
        ['other', make('other', 'disabled')],
    ]);

    return {
        list: () => [...instances.values()].map((item) => ({ ...item.manifest, ...item })),
        get: (id) => instances.get(id) ?? null,
        enable: async (id) => {
            records.push(`enable:${id}`);
            if (!instances.has(id)) throw new Error(`未知的插件: ${id}`);
            return make(id, 'active', 2);
        },
        disable: async (id) => {
            records.push(`disable:${id}`);
            if (!instances.has(id)) throw new Error(`未知的插件: ${id}`);
            return make(id, 'disabled', 2);
        },
        reload: async (id) => {
            records.push(`reload:${id}`);
            if (!instances.has(id)) throw new Error(`未知的插件: ${id}`);
            return make(id, 'active', 3);
        },
    };
}

/** 挂好指令的触发表 + 收集回复 */
async function setup({ accounts } = {}) {
    const triggers = new TriggerTable();
    const sent = [];
    const records = [];
    const app = fakeApp({ plugins: fakePlugins(records), sent, accounts });

    const registry = new CommandRegistry();
    registerKernelCommands(registry, () => app);
    registry.mount(triggers, { getApp: () => app });

    /** 发一条消息，等分发完成；`passed` 为 true 表示没人阻止传递 */
    const say = async (text, options) => {
        sent.length = 0;
        const passed = await triggers.dispatch(messageEvent(text, options), {});
        return { passed, sent, records };
    };

    return { triggers, registry, app, say, sent, records };
}

test('指令解析：只认斜线开头的英文名', () => {
    assert.deepEqual(CommandRegistry.parse('/plugin restart test'), {
        name: 'plugin',
        args: ['restart', 'test'],
    });
    assert.deepEqual(CommandRegistry.parse('  /plugin   list  '), { name: 'plugin', args: ['list'] });
    assert.deepEqual(CommandRegistry.parse('/PLUGIN list'), { name: 'plugin', args: ['list'] });

    assert.equal(CommandRegistry.parse('plugin list'), null, '没有斜线不是内核指令');
    assert.equal(CommandRegistry.parse('/插件 list'), null, '只支持英文指令名');
    assert.equal(CommandRegistry.parse('/'), null);
    assert.equal(CommandRegistry.parse('/9plugin'), null);
});

test('指令名重复注册时报错，不静默覆盖', () => {
    const registry = new CommandRegistry();
    registry.register({ name: 'once', handler: () => {} });
    assert.throws(
        () => registry.register({ name: 'once', handler: () => {} }),
        (error) => error.name === 'ConfigError' && /重复注册/.test(error.message)
    );
    assert.equal(registry.size, 1, '重复项不该改变注册表');
});

test('同一适配器的两个机器人账号各自认自己的主人', async () => {
    // QQ 适配器上挂 A、B 两个机器人账号，主人完全独立
    const { say, sent } = await setup({
        accounts: [
            { id: 'qq-a', self: { platform: 'qq', user_id: '111' }, adapterId: 'onebot11', owner: ['10001'] },
            { id: 'qq-b', self: { platform: 'qq', user_id: '222' }, adapterId: 'onebot11', owner: ['10002'] },
        ],
    });

    // 10001 是 A 的主人，对 A 可用
    const a = await say('/plugin list', { userId: '10001', platform: 'qq', selfId: '111' });
    assert.match(textOf(a.sent[0]), /插件/);

    // 10001 不是 B 的主人，对 B 被拒
    const b = await say('/plugin list', { userId: '10001', platform: 'qq', selfId: '222' });
    assert.match(textOf(b.sent[0]), /无权限/);
    assert.ok(sent.some((item) => item.user_id === '10001'));

    // 反过来也一样
    const c = await say('/plugin list', { userId: '10002', platform: 'qq', selfId: '111' });
    assert.match(textOf(c.sent[0]), /无权限/);
});

/** 取回复文本：reply 允许直接传字符串 */
function textOf(entry) {
    const message = entry?.message;
    if (typeof message === 'string') return message;
    if (Array.isArray(message)) return message.map((segment) => segment.data?.text ?? '').join('');
    return '';
}

test('非主人账号被拒绝，且消息不会流到插件', async () => {
    const { say, sent } = await setup();

    const { passed } = await say('/plugin list', { userId: '20002' });
    assert.equal(passed, false, '命中内核指令后不再传递给插件');
    assert.match(textOf(sent[0]), /无权限/);
});

test('/plugin 非指令文本不影响插件', async () => {
    const { say } = await setup();
    const { passed } = await say('/echo hi');
    assert.equal(passed, true, '未注册的指令名必须放行给插件');
});

test('/plugin list 输出插件清单', async () => {
    const { say, sent } = await setup();
    await say('/plugin list');

    const text = textOf(sent[0]);
    assert.match(text, /插件 2 个/);
    assert.match(text, /example/);
    assert.match(text, /\[active\]/);
});

test('/plugin restart 走 reload', async () => {
    const { say, records } = await setup();

    const first = await say('/plugin restart example');
    assert.deepEqual(records, ['reload:example']);
    assert.match(textOf(first.sent[0]), /example → active/);

    await say('/plugin enable other');
    await say('/plugin disable other');
    assert.deepEqual(records, ['reload:example', 'enable:other', 'disable:other']);
});

test('/plugin 缺 ID 时提示用法', async () => {
    const { say, sent, records } = await setup();
    await say('/plugin restart');
    assert.deepEqual(records, []);
    assert.match(textOf(sent[0]), /用法/);
});

test('/plugin 未知子命令返回帮助', async () => {
    const { say, sent } = await setup();
    await say('/plugin whatever');
    const text = textOf(sent[0]);
    assert.match(text, /插件指令/);
    assert.match(text, /\/plugin restart/);
    assert.match(text, /\/plugin update/);
});

test('/plugin info 输出单个插件详情', async () => {
    const { say, sent } = await setup();
    await say('/plugin info example');
    const text = textOf(sent[0]);
    assert.match(text, /example  v1\.0\.0  \[active\]/);
    assert.match(text, /标识 示例/);
});

test('未知插件统一回「插件不存在」，不落到执行失败', async () => {
    const { say, sent } = await setup();
    await say('/plugin restart missing');
    assert.match(textOf(sent[0]), /插件不存在：missing/);
});

test('/plugin update 的 -f 开关不混进插件名', async () => {
    const { say, sent } = await setup();
    // 开关被当名字的一部分就会回「插件不存在：missing -f」
    await say('/plugin update missing -f');
    assert.match(textOf(sent[0]), /插件不存在：missing$/);
});

// ── /status 与 /help ──────────────────────────────────────

test('/status 输出框架版本、内存与运行对象', async () => {
    const { say, sent } = await setup();
    await say('/status');

    const text = textOf(sent[0]);
    assert.match(text, /xiaobot v/, '应含框架版本');
    assert.match(text, new RegExp(`node ${process.version.replace(/\./g, '\\.')}`), '应含 node 版本');
    assert.match(text, /CPU\s+[\d.]+%/, '应含 CPU');
    assert.match(text, /内存\s+\d+MB/, '应含 RSS');
    assert.match(text, /堆\s+\d+MB\/\d+MB/, '应含堆用量与堆上限');
    assert.match(text, /外部\s+\d+MB/, '应含堆外内存');
    assert.match(text, /已运行 \d/, '应含运行时长');
    assert.match(text, /PID \d+/, '应含 PID');
    assert.match(text, /适配\s+1个/, '应统计适配器数');
    assert.match(text, /账号\s+\d+\/1/, '应统计在线账号');
    assert.match(text, /插件\s+2个/, '应统计插件总数');
    // example 是 active、other 是 disabled，数字必须对上，不能用 \d+ 蒙过去
    assert.match(text, /运1 停0 禁1 败0/, '状态明细要与假数据一致');
});

test('/status 存在过渡态时用「其他」补齐，令明细之和等于总数', () => {
    const states = ['active', 'started', 'loaded', 'resolved', 'paused', 'disabled', 'failed'];
    const app = {
        adapters: new Map([['mock', {}]]),
        accounts: { list: () => [{ status: 'online', online: true }] },
        plugins: {
            list: () =>
                states.map((state) => ({
                    id: `p-${state}`,
                    state,
                    running: state === 'active' || state === 'started',
                })),
        },
    };

    const text = formatStatus(app);
    // 运2（active+started）停1 禁1 败1，其余 loaded/resolved 归入「其他2」
    assert.match(text, /运2 停1 禁1 败1 其他2/, `实际输出：${text}`);

    // 明细之和必须等于总数
    const detail = text.match(/运(\d+) 停(\d+) 禁(\d+) 败(\d+) 其他(\d+)/);
    const sum = detail.slice(1).reduce((n, v) => n + Number(v), 0);
    assert.equal(sum, states.length, '各状态之和应等于插件总数');
});

test('/status 失败插件只列前 5 个，并提示总数', () => {
    const failed = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'];
    const app = {
        adapters: new Map([['mock', {}]]),
        accounts: { list: () => [{ status: 'online', online: true }] },
        plugins: { list: () => failed.map((id) => ({ id, state: 'failed', running: false })) },
    };

    const text = formatStatus(app);
    assert.match(text, /✕ p1/);
    assert.match(text, /✕ p5/);
    assert.doesNotMatch(text, /✕ p6/, '第 6 个起不逐个列');
    assert.match(text, /共 7 个，见 \/plugin list/, '超出的用一行提示');
});

test('/status 插件名超宽时截断，用 *** 标记', () => {
    const app = {
        adapters: new Map([['mock', {}]]),
        accounts: { list: () => [{ status: 'online', online: true }] },
        plugins: {
            list: () => [
                { id: 'a-very-long-plugin-name-with-forty-chars-xyz', state: 'failed', running: false },
                { id: '这是一个名字非常非常长的插件名称啊啊啊啊', state: 'failed', running: false },
                { id: 'ok', state: 'failed', running: false },
            ],
        },
    };

    const text = formatStatus(app);
    assert.match(text, /✕ a-very-long-plugin-name-w\*\*\*/, '长英文名截断后补 ***');
    assert.match(text, /✕ 这是一个名字非常非常长的\*\*\*/, '中文按显示宽度算，不按字符数');
    assert.match(text, /✕ ok$/, '短名原样输出，不加 ***');

    // 每行都不许超过 15 个中文字符（30 个半角宽度）
    const widthOf = (line) => [...line].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);
    for (const line of text.split('\n')) {
        assert.ok(widthOf(line) <= 30, `超宽：${widthOf(line)} | ${line}`);
    }
});

test('/help 覆盖全部已注册指令', async () => {
    const { say, sent } = await setup();
    await say('/help');

    const text = textOf(sent[0]);
    for (const name of ['/status', '/restart', '/plugin', '/update', '/help']) {
        assert.match(text, new RegExp(name.replace('/', '\\/')), `帮助里应列出 ${name}`);
    }
});

test('/restart 在无可重启能力时给出提示', async () => {
    // 单测进程里没有安装 lifecycle.teardown，proc 模式应判为不支持
    const { say, sent } = await setup();
    await say('/restart');

    assert.match(textOf(sent[0]), /不支持自动重启|正在重启框架/);
});

test('/restart 在框架更新进行中拒绝，不拉起第二个助手', async () => {
    const session = { replies: [], reply: async (msg) => session.replies.push(msg) };
    let started = 0;

    await restart(session, {
        updating: () => true,
        start: () => {
            started += 1;
            return { mode: 'proc' };
        },
    });

    assert.equal(started, 0, '更新中不应拉起重启助手');
    assert.equal(session.replies.length, 1);
    assert.match(session.replies[0], /更新进行中/);
});

test('/restart 把触发位置交给助手，重启后原处播报', async () => {
    let received = null;
    const session = {
        replies: [],
        reply: async (msg) => session.replies.push(msg),
        account: { id: 'qq-10000' },
        event: { session: { key: 'group-mock-10001' } },
    };

    // 冒充 pm2 模式：proc 模式还需 lifecycle.ready()，单测进程里没有
    const prevPmId = process.env.pm_id;
    process.env.pm_id = '0';
    try {
        await restart(session, {
            updating: () => false,
            start: (options) => {
                received = options;
                return { mode: 'pm2' };
            },
        });
    } finally {
        if (prevPmId === undefined) delete process.env.pm_id;
        else process.env.pm_id = prevPmId;
    }

    assert.deepEqual(
        received,
        { notify: { accountId: 'qq-10000', sessionKey: 'group-mock-10001' } },
        '重启只传触发位置'
    );
});

test('owner 跟着账号走：归一化去空去重，非法写法被拒绝', () => {
    const config = normalize({
        adapters: { mock: {} },
        accounts: [
            {
                type: 'mock',
                accounts: [
                    {
                        platform: 'qq',
                        user_id: '1',
                        owner: ['10001', ' 10002 ', '', null, '10001'],
                    },
                ],
            },
        ],
    });
    assert.deepEqual(config.accounts[0].owner, ['10001', '10002'], '去空去重保序');
    assert.equal(config.kernel.owner, undefined, 'kernel 不再有 owner');

    const errors = collectErrors({
        adapters: { mock: {} },
        accounts: [{ type: 'mock', accounts: [{ platform: 'qq', user_id: '1', owner: '10001' }] }],
    });
    assert.ok(errors.some((error) => error.includes('owner 必须是数组')));

    const bad = collectErrors({
        adapters: { mock: {} },
        accounts: [
            {
                type: 'mock',
                accounts: [{ platform: 'qq', user_id: '1', owner: ['qq:10001', '  '] }],
            },
        ],
    });
    assert.equal(bad.filter((error) => error.includes('owner')).length, 2, '不写平台前缀，空值也拒绝');

    const empty = normalize({
        adapters: { mock: {} },
        accounts: [{ type: 'mock', accounts: [{ platform: 'qq', user_id: '1' }] }],
    });
    assert.deepEqual(empty.accounts[0].owner, [], '不配置时为空');
});
