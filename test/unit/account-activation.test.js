import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountActivation } from '../../src/core/account/activation.js';
import { AccountManager } from '../../src/core/account/manager.js';
import { connectionIdOf } from '../../src/core/account/account.js';
import { AccountStatus } from '../../src/core/account/status.js';
import { logger } from '../../src/shared/logger/logger.js';

/**
 * 账号激活单元测试
 *
 * 这些用例过去只能靠启动整个 App 的 E2E 覆盖：状态判定有 4 个分支、
 * 「探针」有 3 种结果，拆成独立模块后可以直接喂数据断言。
 */

/** 接管日志写入端，返回收集到的行 */
function capture() {
    const lines = [];
    logger.use({ write: (level, message) => lines.push({ level, message }) });
    return lines;
}

test.after(() => logger.use({ write: () => {} }));

/** 造一个只实现 listAccounts 的假适配器 */
function fakeAdapter({ multiplex = true, listAccounts = async () => null, connected = true } = {}) {
    return {
        capabilities: { multiplex },
        config: {},
        connected,
        listAccounts,
    };
}

function setup({ adapters, accounts }) {
    const manager = new AccountManager();
    for (const descriptor of accounts) {
        manager.register(descriptor);
    }
    return { manager, map: new Map(Object.entries(adapters)) };
}

test('connectionIdOf 由实例名与身份拼成', () => {
    assert.equal(connectionIdOf('napcat1', { platform: 'qq', user_id: '123' }), 'napcat1-qq-123');
});

// ── 探针三态 ─────────────────────────────────────────────

test('listAccounts 返回 null → 采用配置值，标 online', async () => {
    const { manager, map } = setup({
        adapters: { a: fakeAdapter() },
        accounts: [{ id: 'x', self: { platform: 'qq', user_id: '1' }, adapterId: 'a' }],
    });

    await new AccountActivation({ accounts: manager, adapters: map, declared: [] }).activate();

    assert.equal(manager.get('x').status, AccountStatus.ONLINE);
    assert.equal(manager.get('x').reason, 'adapter');
});

test('listAccounts 返回空列表 → 采用配置值，标 online', async () => {
    const { manager, map } = setup({
        adapters: { a: fakeAdapter({ listAccounts: async () => [] }) },
        accounts: [{ id: 'x', self: { platform: 'qq', user_id: '1' }, adapterId: 'a' }],
    });

    await new AccountActivation({ accounts: manager, adapters: map, declared: [] }).activate();

    assert.equal(manager.get('x').status, AccountStatus.ONLINE);
});

test('listAccounts 抛错 → 状态不可知，标 degraded', async () => {
    const lines = capture();
    const { manager, map } = setup({
        adapters: {
            a: fakeAdapter({
                listAccounts: async () => {
                    throw new Error('网络不通');
                },
            }),
        },
        accounts: [{ id: 'x', self: { platform: 'qq', user_id: '1' }, adapterId: 'a' }],
    });

    await new AccountActivation({ accounts: manager, adapters: map, declared: [] }).activate();

    assert.equal(manager.get('x').status, AccountStatus.DEGRADED);
    assert.equal(manager.get('x').reason, '查询账号失败');
    assert.ok(lines.some((line) => line.message.includes('查询已登录账号失败')));
});

// ── 状态判定四分支 ────────────────────────────────────────

test('实现端列出了该身份且在线 → online', async () => {
    const { manager, map } = setup({
        adapters: {
            a: fakeAdapter({ listAccounts: async () => [{ self: { platform: 'qq', user_id: '1' }, online: true }] }),
        },
        accounts: [{ id: 'x', self: { platform: 'qq', user_id: '1' }, adapterId: 'a' }],
    });

    await new AccountActivation({ accounts: manager, adapters: map, declared: [] }).activate();

    assert.equal(manager.get('x').status, AccountStatus.ONLINE);
    assert.equal(manager.get('x').online, true);
});

test('实现端列出了该身份但离线 → offline', async () => {
    const { manager, map } = setup({
        adapters: {
            a: fakeAdapter({ listAccounts: async () => [{ self: { platform: 'qq', user_id: '1' }, online: false }] }),
        },
        accounts: [{ id: 'x', self: { platform: 'qq', user_id: '1' }, adapterId: 'a' }],
    });

    await new AccountActivation({ accounts: manager, adapters: map, declared: [] }).activate();

    assert.equal(manager.get('x').status, AccountStatus.OFFLINE);
    assert.equal(manager.get('x').online, false);
});

test('实现端能列出身份却没有这一个 → offline（配置的号根本没登录）', async () => {
    const { manager, map } = setup({
        adapters: {
            a: fakeAdapter({ listAccounts: async () => [{ self: { platform: 'qq', user_id: '999' }, online: true }] }),
        },
        accounts: [{ id: 'x', self: { platform: 'qq', user_id: '1' }, adapterId: 'a' }],
    });

    await new AccountActivation({ accounts: manager, adapters: map, declared: [] }).activate();

    assert.equal(manager.get('x').status, AccountStatus.OFFLINE);
    assert.equal(manager.get('x').reason, '未在实现端发现');
});

test('适配器不存在 → offline', async () => {
    const { manager, map } = setup({
        adapters: {},
        accounts: [{ id: 'x', self: { platform: 'qq', user_id: '1' }, adapterId: 'ghost' }],
    });

    await new AccountActivation({ accounts: manager, adapters: map, declared: [] }).activate();

    assert.equal(manager.get('x').status, AccountStatus.OFFLINE);
    assert.equal(manager.get('x').reason, '适配器不存在');
});

test('适配器未连通 → offline，重连后由 reportStatus 转在线', async () => {
    const { manager, map } = setup({
        // 连接失败时 listAccounts 往往返回空列表，不能因此误判为在线
        adapters: { a: fakeAdapter({ connected: false, listAccounts: async () => [] }) },
        accounts: [{ id: 'x', self: { platform: 'qq', user_id: '1' }, adapterId: 'a' }],
    });

    await new AccountActivation({ accounts: manager, adapters: map, declared: [] }).activate();

    assert.equal(manager.get('x').status, AccountStatus.OFFLINE);
    assert.equal(manager.get('x').reason, '适配器未连接，等待重连');

    // 传输层重连成功后走 reportConnected() → reportAll(ONLINE) → setStatus
    manager.setStatus('x', AccountStatus.ONLINE, 'adapter');
    assert.equal(manager.get('x').online, true);
});

test('只比 user_id 会把不同平台撞在一起 —— 必须比完整身份', async () => {
    const { manager, map } = setup({
        adapters: {
            a: fakeAdapter({
                listAccounts: async () => [{ self: { platform: 'telegram', user_id: '1' }, online: true }],
            }),
        },
        accounts: [{ id: 'x', self: { platform: 'qq', user_id: '1' }, adapterId: 'a' }],
    });

    await new AccountActivation({ accounts: manager, adapters: map, declared: [] }).activate();

    assert.equal(manager.get('x').status, AccountStatus.OFFLINE, '平台不同视为未发现');
});

// ── 声明式校验 ───────────────────────────────────────────

test('审计发现声明账号不存在 → 告警并纠正状态', async () => {
    const lines = capture();
    const { manager, map } = setup({
        adapters: {
            a: fakeAdapter({ listAccounts: async () => [{ self: { platform: 'qq', user_id: '999' }, online: true }] }),
        },
        accounts: [{ id: 'x', self: { platform: 'qq', user_id: '1' }, adapterId: 'a' }],
    });
    const declared = [{ id: 'x', self: { platform: 'qq', user_id: '1' }, adapterId: 'a' }];
    const activation = new AccountActivation({ accounts: manager, adapters: map, declared });

    await activation.activate();

    assert.ok(
        lines.some((line) => line.level === 'warn' && line.message.includes('未发现配置的账号 qq:1')),
        `应告警，实际：${lines.map((l) => l.message).join(' | ')}`
    );
    assert.equal(manager.get('x').status, AccountStatus.OFFLINE);
});

test('审计只对声明了 accounts 的实例生效（自动模式跳过）', async () => {
    const lines = capture();
    const { manager, map } = setup({
        adapters: {
            a: fakeAdapter({ listAccounts: async () => [{ self: { platform: 'qq', user_id: '999' }, online: true }] }),
        },
        accounts: [{ id: 'x', self: { platform: 'qq', user_id: '1' }, adapterId: 'a' }],
    });

    await new AccountActivation({ accounts: manager, adapters: map, declared: [] }).activate();

    assert.equal(
        lines.filter((line) => line.message.includes('未发现配置的账号')).length,
        0,
        '自动模式不该报「配置的账号不存在」'
    );
});

// ── 自动发现 ─────────────────────────────────────────────

test('自动模式：注册账号并继承实例级 owner / limits / features', () => {
    const { manager, map } = setup({
        adapters: {
            a: {
                capabilities: { multiplex: true },
                config: { owner: ['10001', ' 10001 '], limits: { qps: 3 }, features: { 'message.delete': false } },
            },
        },
        accounts: [],
    });

    const account = new AccountActivation({ accounts: manager, adapters: map, declared: [] }).discover('a', {
        platform: 'qq',
        user_id: '42',
    });

    assert.ok(account);
    assert.equal(account.id, 'qq-42');
    assert.equal(account.adapterId, 'a');
    assert.deepEqual(account.owners, ['10001'], 'owner 归一化后继承');
    assert.deepEqual(account.limits, { qps: 3 });
    assert.deepEqual(account.features, { 'message.delete': false });
    assert.equal(account.status, AccountStatus.ONLINE);
});

test('自动模式：auto_discover=false 时拒绝注册', () => {
    const { manager, map } = setup({
        adapters: { a: { capabilities: { multiplex: true }, config: { auto_discover: false } } },
        accounts: [],
    });

    const result = new AccountActivation({ accounts: manager, adapters: map, declared: [] }).discover('a', {
        platform: 'qq',
        user_id: '42',
    });

    assert.equal(result, null);
    assert.equal(manager.list().length, 0);
});

test('auto_discover=false 不跳过复用：已登记的本实例身份照常返回', () => {
    const { manager, map } = setup({
        adapters: { a: { capabilities: { multiplex: true }, config: { auto_discover: false } } },
        accounts: [{ id: 'x', self: { platform: 'qq', user_id: '1' }, adapterId: 'a' }],
    });
    const activation = new AccountActivation({ accounts: manager, adapters: map, declared: [] });

    const result = activation.discover('a', { platform: 'qq', user_id: '1' });
    assert.equal(result?.id, 'x', '已登记的账号应复用');
});

test('auto_discover=false 不跳过冲突检测：跨实例同身份仍报错', () => {
    const lines = capture();
    const { manager, map } = setup({
        adapters: {
            a: { capabilities: { multiplex: true }, config: { auto_discover: false } },
            b: { capabilities: { multiplex: true }, config: { auto_discover: false } },
        },
        accounts: [{ id: 'qq-42', self: { platform: 'qq', user_id: '42' }, adapterId: 'a' }],
    });
    const activation = new AccountActivation({ accounts: manager, adapters: map, declared: [] });

    const result = activation.discover('b', { platform: 'qq', user_id: '42' });
    assert.equal(result, null, '跨实例同身份应被拒');
    assert.ok(
        lines.some((line) => line.level === 'error' && line.message.includes('同一身份不能挂在两个实例上')),
        '应留下冲突告警'
    );
    assert.equal(manager.list().length, 1, '不应新增账号');
});

test('声明模式：实现端的额外身份只告警、不注册', () => {
    const lines = capture();
    const { manager, map } = setup({
        adapters: { a: { capabilities: { multiplex: true }, config: {} } },
        accounts: [{ id: 'x', self: { platform: 'qq', user_id: '1' }, adapterId: 'a' }],
    });
    const declared = [{ id: 'x', self: { platform: 'qq', user_id: '1' }, adapterId: 'a' }];

    const result = new AccountActivation({ accounts: manager, adapters: map, declared }).discover('a', {
        platform: 'qq',
        user_id: '2',
    });

    assert.equal(result, null);
    assert.equal(manager.list().length, 1, '只保留声明的那个');
    assert.ok(lines.some((line) => line.message.includes('未配置的账号')));
});

test('同一身份挂在两个实例上 → 后发现的被拒绝', () => {
    const lines = capture();
    const { manager, map } = setup({
        adapters: {
            a: { capabilities: { multiplex: true }, config: {} },
            b: { capabilities: { multiplex: true }, config: {} },
        },
        accounts: [],
    });
    const activation = new AccountActivation({ accounts: manager, adapters: map, declared: [] });

    const first = activation.discover('a', { platform: 'qq', user_id: '42' });
    const second = activation.discover('b', { platform: 'qq', user_id: '42' });

    assert.equal(first.adapterId, 'a');
    assert.equal(second, null, '第二个实例被拒');
    assert.equal(manager.getBySelf({ platform: 'qq', user_id: '42' }).adapterId, 'a', '保留先登记的');
    assert.ok(lines.some((line) => line.level === 'error' && line.message.includes('拒绝注册')));
});

test('multiplex=false 的实例在自动模式下也不允许第二个身份', () => {
    const lines = capture();
    const { manager, map } = setup({
        adapters: { a: { capabilities: { multiplex: false }, config: {} } },
        accounts: [],
    });
    const activation = new AccountActivation({ accounts: manager, adapters: map, declared: [] });

    assert.ok(activation.discover('a', { platform: 'qq', user_id: '1' }));
    assert.equal(activation.discover('a', { platform: 'qq', user_id: '2' }), null, '第二个身份被拒');
    assert.ok(lines.some((line) => line.level === 'error' && line.message.includes('不支持多账号复用')));
});

test('账号 ID 撞车时报错而非静默丢弃', () => {
    const lines = capture();
    const { manager, map } = setup({
        adapters: { a: { capabilities: { multiplex: true }, config: {} } },
        accounts: [{ id: 'qq-42', self: { platform: 'zzz', user_id: '99' }, adapterId: 'a' }],
    });

    const result = new AccountActivation({ accounts: manager, adapters: map, declared: [] }).discover('a', {
        platform: 'qq',
        user_id: '42',
    });

    assert.equal(result, null);
    assert.ok(lines.some((line) => line.level === 'error' && line.message.includes('账号 ID 冲突')));
});

test('重复发现同一身份是幂等的', () => {
    const { manager, map } = setup({
        adapters: { a: { capabilities: { multiplex: true }, config: {} } },
        accounts: [],
    });
    const activation = new AccountActivation({ accounts: manager, adapters: map, declared: [] });

    const first = activation.discover('a', { platform: 'qq', user_id: '42' });
    const again = activation.discover('a', { platform: 'qq', user_id: '42' });

    assert.equal(first, again);
    assert.equal(manager.list().length, 1);
});
