import test from 'node:test';
import assert from 'node:assert/strict';
import { Account, accountIdOf } from '../../src/core/account/account.js';
import { AccountManager } from '../../src/core/account/manager.js';
import { AccountStatus } from '../../src/core/account/status.js';
import { Bot } from '../../src/core/account/bot.js';
import { ConfigError } from '../../src/shared/errors.js';

/** 造一个最小账号描述 */
function descriptor(overrides = {}) {
    return {
        id: 'q-1',
        self: { platform: 'qq', user_id: '1' },
        adapterId: 'main',
        ...overrides,
    };
}

test('accountIdOf 由平台与身份拼成', () => {
    assert.equal(accountIdOf('qq', '123'), 'qq-123');
    assert.equal(accountIdOf('telegram', 456), 'telegram-456');
});

test('构造期校验 id / adapterId / platform / user_id', () => {
    assert.throws(() => new Account(descriptor({ id: '' })), /id 必须是非空字符串/);
    assert.throws(() => new Account(descriptor({ adapterId: '' })), /adapterId 必须是非空字符串/);
    assert.throws(() => new Account(descriptor({ adapterId: undefined })), /adapterId 必须是非空字符串/);
    assert.throws(() => new Account(descriptor({ self: { platform: 'QQ', user_id: '1' } })), /platform 不合法/);
    assert.throws(() => new Account(descriptor({ self: { platform: 'qq', user_id: '' } })), /user_id 必须是非空字符串/);
});

test('toJSON 带上 online —— 跨线程快照靠它挑在线账号', () => {
    const account = new Account(descriptor());
    const offline = account.toJSON();
    assert.equal(offline.online, false, 'registered 不可收发');

    account.transition(AccountStatus.ONLINE, 'adapter');
    const online = account.toJSON();
    assert.equal(online.online, true);
    assert.equal(online.status, 'online');
    assert.equal(online.reason, 'adapter');
    assert.deepEqual(online.self, { platform: 'qq', user_id: '1' });
});

test('transition 只在状态或原因变化时返回 true', () => {
    const account = new Account(descriptor());

    assert.equal(account.transition(AccountStatus.ONLINE, 'auto-discover'), true);
    const at = account.updatedAt;
    assert.equal(account.transition(AccountStatus.ONLINE, 'auto-discover'), false, '完全没变不算变更');

    assert.equal(account.transition(AccountStatus.ONLINE, 'adapter'), true, '原因变了也是变更');
    assert.equal(account.reason, 'adapter');
    assert.ok(account.updatedAt >= at);
});

test('degraded 也算可收发', () => {
    const account = new Account(descriptor());
    account.transition(AccountStatus.DEGRADED);
    assert.equal(account.online, true);
    account.transition(AccountStatus.OFFLINE);
    assert.equal(account.online, false);
});

test('isOwner 按 user_id 判定，不要求平台前缀', () => {
    const account = new Account(descriptor({ owner: ['10001', 10002, '10001'] }));
    assert.deepEqual([...account.owners], ['10001', '10002'], '归一化后去重');
    assert.equal(account.isOwner('10001'), true);
    assert.equal(account.isOwner(10002), true);
    assert.equal(account.isOwner('10003'), false);
    assert.equal(account.isOwner(null), false);
});

test('注册冲突是配置错误，不是动作错误', () => {
    const manager = new AccountManager();
    manager.register(descriptor());

    assert.throws(
        () => manager.register(descriptor({ self: { platform: 'qq', user_id: '2' } })),
        (error) => {
            assert.ok(error instanceof ConfigError, '重复 id 应抛 ConfigError');
            return true;
        }
    );
    assert.throws(
        () => manager.register(descriptor({ id: 'other' })),
        (error) => {
            assert.ok(error instanceof ConfigError, '重复 self 应抛 ConfigError');
            return true;
        }
    );
});

test('setStatus 推进 revision，状态与原因都没变则不推进', () => {
    const manager = new AccountManager();
    manager.register(descriptor());
    const base = manager.revision;

    manager.setStatus('q-1', AccountStatus.ONLINE, 'adapter');
    assert.equal(manager.revision, base + 1);

    manager.setStatus('q-1', AccountStatus.ONLINE, 'adapter');
    assert.equal(manager.revision, base + 1, '重复报告不应触发快照重发');

    manager.setStatus('q-1', AccountStatus.ONLINE, '另一个原因');
    assert.equal(manager.revision, base + 2, '原因变化也需要重发');
});

test('setStatus 拒绝未知状态', () => {
    const manager = new AccountManager();
    manager.register(descriptor());
    assert.throws(() => manager.setStatus('q-1', 'bogus'), /未知的账号状态/);
});

test('list 支持按 adapterId 过滤', () => {
    const manager = new AccountManager();
    manager.register(descriptor());
    manager.register(descriptor({ id: 'q-2', self: { platform: 'qq', user_id: '2' }, adapterId: 'other' }));

    assert.equal(manager.list().length, 2);
    assert.deepEqual(
        manager.list({ adapterId: 'main' }).map((account) => account.id),
        ['q-1']
    );
});

test('Bot.features 账号配置覆盖适配器声明', () => {
    const manager = new AccountManager();
    manager.register(descriptor({ features: { 'message.delete': false } }));

    const bot = new Bot({
        accountId: 'q-1',
        accounts: manager,
        dispatcher: {
            capabilitiesOf: () => ({ features: { 'message.delete': true, 'message.media_url': true } }),
            call: async () => ({ status: 'ok', retcode: 0, data: null, message: '' }),
        },
    });

    assert.deepEqual(bot.features, { 'message.delete': false, 'message.media_url': true });
});

test('Bot.callExtension 只拦不带前缀的名字', async () => {
    const manager = new AccountManager();
    manager.register(descriptor());
    const bot = new Bot({
        accountId: 'q-1',
        accounts: manager,
        dispatcher: { call: async () => ({ status: 'ok', retcode: 0, data: null, message: '' }) },
    });

    assert.throws(() => bot.callExtension('do_thing'), /prefix/);
    await assert.doesNotReject(() => bot.callExtension('qq.do_thing'));
});
