import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { App as AppBase } from '../../src/app.js';
import { Adapter } from '../../src/core/adapter/adapter.js';
import { AdapterRegistry } from '../../src/core/adapter/registry.js';
import { registerBuiltinAdapters } from '../../src/adapters/index.js';
import { normalize } from '../../src/core/config/schema.js';
import { logmanager } from '../../src/shared/logger/manager.js';
import { logger } from '../../src/shared/logger/logger.js';
import { waitFor } from '../helpers/adapter-harness.js';
import { removePluginStorage } from '../helpers/plugin-data.js';
import { PLUGINS_DIR, TEMP_DIR } from '../../src/shared/paths.js';

/**
 * 插件目录只放一份 example：`plugins/` 下其它插件（如 aichat-plugin）import 时会拉起子进程，
 * 会把测试挂住。临时目录必须留在项目内，才能向上解析到根 package.json 的 `xiaobot/sdk`。
 */
let pluginsRoot = null;

function App(options) {
    return new AppBase({ pluginsDirs: [pluginsRoot], ...options });
}

// E2E 会实际启动 example 插件，其存储与定时任务落在 data/ 下，跑前跑后都清掉
test.before(async () => {
    await removePluginStorage('example');
    await mkdir(TEMP_DIR, { recursive: true });
    pluginsRoot = await mkdtemp(path.join(TEMP_DIR, 'e2e-plugins-'));
    await cp(path.join(PLUGINS_DIR, 'example'), path.join(pluginsRoot, 'example'), { recursive: true });
});
test.after(async () => {
    await removePluginStorage('example');
    if (pluginsRoot) await rm(pluginsRoot, { recursive: true, force: true });
});

/**
 * 插件数据目录是硬编码常量（`config/<插件ID>/`），App 不接受覆盖。
 * E2E 因此会写项目根的 `config/example/`：该目录已在 `.gitignore` 里，
 * 与生产行为一致，不存在「测试走另一条路径」的偏差。
 */

/**
 * 构造测试配置
 *
 * 路径是硬编码常量（见 `shared/paths.js`），这里直接给归一化后的配置对象，不走文件。
 */
function makeConfig(overrides = {}) {
    return normalize({
        kernel: { log_level: 'off', dedupe: { ttl: 60, max: 1000 } },
        // 类型默认值：这里是 mock 的启动参数，实例字段在 accounts 那一段
        adapters: { mock: {} },
        accounts: [
            {
                type: 'mock',
                demo: true,
                accounts: [{ platform: 'mock', user_id: '10000' }],
            },
        ],
        // 只加载 example：E2E 验证的是主链路，不该被其它插件的定时/指令干扰
        ...overrides,
    });
}

test('应用可启动、可优雅停止', async (t) => {
    logmanager.load('off');
    const app = new App({
        config: await makeConfig(),
        registry: registerBuiltinAdapters(new AdapterRegistry()),
    });

    t.after(async () => {
        await app.stop();
    });

    await app.start();

    assert.equal(app.accounts.list().length, 1);
    assert.equal(app.accounts.list()[0].online, true);
    assert.ok(app.supportedActions().includes('send_message'));

    // 工作区里可能还装着其它插件（如 aichat-plugin），只断言 example 这一个
    const plugin = app.plugins.list().find((item) => item.id === 'example');
    assert.ok(plugin, '应当发现示例插件');
    assert.equal(plugin.state, 'active');

    await app.stop();
    assert.equal(app.plugins.get('example').state, 'disabled');
});

test('mock 事件能驱动插件命令并回发消息', async (t) => {
    logmanager.load('off');
    const app = new App({
        // 关掉自动 demo：适配器先于插件启动，它的一条定时消息会赶在插件就绪前发出
        config: await makeConfig({
            accounts: [{ type: 'mock', demo: false, accounts: [{ platform: 'mock', user_id: '10000' }] }],
        }),
        registry: registerBuiltinAdapters(new AdapterRegistry()),
    });
    t.after(async () => {
        await app.stop();
    });

    await app.start();
    const adapter = app.adapters.get('mock');

    // 插件已 active，手动注入一条指令
    adapter.simulateMessage({ text: '/echo hello from mock' });
    await waitFor(() => adapter.sent.length >= 1, { timeout: 5000, message: '插件未回发消息' });

    assert.equal(adapter.sent.length, 1, '应有一条回复');
    const sent = adapter.sent[0];
    assert.equal(sent.params.detail_type, 'private');
    // 没写 replyPrefix（path 固定，无法注入临时配置目录）→ 前缀为空
    assert.equal(sent.params.message[0].data.text, 'hello from mock');
});

test('插件热重载递增代次并保持可用', async (t) => {
    logmanager.load('off');
    const app = new App({
        config: await makeConfig(),
        registry: registerBuiltinAdapters(new AdapterRegistry()),
    });
    t.after(async () => {
        await app.stop();
    });

    await app.start();

    const before = app.plugins.get('example').generation;
    await app.plugins.reload('example');

    const plugin = app.plugins.get('example');
    assert.ok(plugin.generation > before, '代次应递增');
    assert.equal(plugin.state, 'active');
});

test('未知账号的调用返回 10102', async (t) => {
    logmanager.load('off');
    const app = new App({
        config: await makeConfig(),
        registry: registerBuiltinAdapters(new AdapterRegistry()),
    });
    t.after(async () => {
        await app.stop();
    });

    await app.start();
    const response = await app.dispatcher.call({ accountId: 'ghost', action: 'send_message', params: {} });
    assert.equal(response.retcode, 10102);
});

test('transport 不在适配器声明内时拒绝启动该适配器', async (t) => {
    logmanager.load('off');
    const app = new App({
        config: await makeConfig({
            adapters: { mock: { transport: 'ws-client' } },
        }),
        registry: registerBuiltinAdapters(new AdapterRegistry()),
    });
    t.after(async () => {
        await app.stop();
    });

    await app.start();
    // mock 只声明 NATIVE，配置写 ws-client 应被拒
    assert.equal(app.adapters.has('mock'), false);
});

test('multiplex=false 的适配器绑多个账号会在装配期报错', async (t) => {
    const lines = [];
    // 临时接管日志写入端，用例结束后还原
    logger.use({ write: (level, message) => lines.push(message) });
    t.after(() => logger.use({ write: () => {} }));

    // 假的单账号适配器：不连网，只用来触发装配期的多账号校验
    class SingleAccountAdapter extends Adapter {
        static type = 'single';

        constructor(options) {
            super(options);
            this.setCapabilities({ multiplex: false, transports: ['test'] });
        }
    }
    const registry = new AdapterRegistry().register('single', (options) => new SingleAccountAdapter(options));

    const app = new App({
        config: normalize({
            kernel: { log_level: 'off' },
            adapters: { single: {} },
            accounts: [
                {
                    type: 'single',
                    accounts: [
                        { platform: 'mock', user_id: '1' },
                        { platform: 'mock', user_id: '2' },
                    ],
                },
            ],
        }),
        registry,
    });
    t.after(async () => {
        await app.stop();
    });

    await app.start();

    assert.ok(
        lines.some((line) => line.includes('不支持多账号复用')),
        `应在装配期报错，实际：${lines.join(' | ')}`
    );
    assert.equal(app.adapters.has('single'), false, '配置错的实例不应被装配');
});

test('自动发现时同一身份挂在两个实例上，后登记的被拒绝', async (t) => {
    const lines = [];
    logger.use({ write: (level, message) => lines.push(message) });
    t.after(() => logger.use({ write: () => {} }));

    // 假适配器：连上就上报同一个身份，用来验证跨实例冲突。
    // 两个实例都不声明 accounts（自动模式），发现结果才会真正注册。
    const SHARED = { platform: 'mock', user_id: '42' };
    class DiscoveryAdapter extends Adapter {
        static type = 'discovery';
        constructor(options) {
            super(options);
            this.setCapabilities({ multiplex: true, transports: ['test'] });
        }
        async start() {
            this.context.discoverAccount({ ...SHARED });
        }
    }
    const registry = new AdapterRegistry().register('discovery', (options) => new DiscoveryAdapter(options));

    const app = new App({
        config: normalize({
            kernel: { log_level: 'off' },
            adapters: { discovery: {} },
            accounts: [
                { name: 'a', type: 'discovery' },
                { name: 'b', type: 'discovery' },
            ],
        }),
        registry,
    });
    t.after(async () => {
        await app.stop();
    });

    await app.start();

    assert.ok(
        lines.some((line) => line.includes('拒绝注册')),
        `应拒绝第二个实例的登记，实际：${lines.join(' | ')}`
    );
    const account = app.accounts.getBySelf(SHARED);
    assert.equal(account.adapterId, 'a', '保留先登记的那个实例，避免出站走错连接');
});

test('声明了 accounts 的实例只使用声明的账号，发现结果仅用于校验', async (t) => {
    const lines = [];
    logger.use({ write: (level, message) => lines.push(message) });
    t.after(() => logger.use({ write: () => {} }));

    const DECLARED = { platform: 'mock', user_id: '1' };
    const EXTRA = { platform: 'mock', user_id: '99' };

    class DiscoveryAdapter extends Adapter {
        static type = 'discovery';
        constructor(options) {
            super(options);
            this.setCapabilities({ multiplex: true, transports: ['test'] });
            this.self = { ...DECLARED };
        }
        async start() {
            this.context.discoverAccount({ ...DECLARED });
            this.context.discoverAccount({ ...EXTRA });
        }
        async listAccounts() {
            return [{ self: { ...DECLARED }, online: true }];
        }
    }
    const registry = new AdapterRegistry().register('discovery', (options) => new DiscoveryAdapter(options));

    const app = new App({
        config: normalize({
            kernel: { log_level: 'off' },
            adapters: { discovery: {} },
            accounts: [{ name: 'a', type: 'discovery', accounts: [{ platform: 'mock', user_id: '1' }] }],
        }),
        registry,
    });
    t.after(async () => {
        await app.stop();
    });

    await app.start();

    assert.ok(app.accounts.getBySelf(DECLARED), '声明的账号保留');
    assert.equal(app.accounts.getBySelf(EXTRA), null, '未声明的账号不注册');
    assert.ok(
        lines.some((line) => line.includes('未配置的账号')),
        `应告警发现到的额外账号，实际：${lines.join(' | ')}`
    );
    assert.equal(app.accounts.getBySelf(DECLARED).status, 'online', '声明的账号被确认在线');
});

test('声明账号未在实现端出现时告警但不阻止连接', async (t) => {
    const lines = [];
    logger.use({ write: (level, message) => lines.push(message) });
    t.after(() => logger.use({ write: () => {} }));

    class DiscoveryAdapter extends Adapter {
        static type = 'discovery';
        constructor(options) {
            super(options);
            this.setCapabilities({ multiplex: true, transports: ['test'] });
        }
        async listAccounts() {
            return [{ self: { platform: 'mock', user_id: '2' }, online: true }];
        }
    }
    const registry = new AdapterRegistry().register('discovery', (options) => new DiscoveryAdapter(options));

    const app = new App({
        config: normalize({
            kernel: { log_level: 'off' },
            adapters: { discovery: {} },
            accounts: [{ name: 'a', type: 'discovery', accounts: [{ platform: 'mock', user_id: '1' }] }],
        }),
        registry,
    });
    t.after(async () => {
        await app.stop();
    });

    await app.start();

    assert.ok(
        lines.some((line) => line.includes('未发现配置的账号 mock:1')),
        `应告警配置的账号不存在，实际：${lines.join(' | ')}`
    );
    assert.ok(app.accounts.get('mock-1'), '账号仍然注册');
    assert.equal(app.adapters.has('a'), true, '适配器照常连接');
});

test('自动发现的账号继承实例级 owner，内核指令因此可用', async (t) => {
    const OWNER = '1037704452';
    const SELF = { platform: 'mock', user_id: '77' };

    class DiscoveryAdapter extends Adapter {
        static type = 'discovery';
        constructor(options) {
            super(options);
            this.setCapabilities({ multiplex: true, transports: ['test'] });
        }
        async start() {
            this.context.discoverAccount({ ...SELF });
        }
    }
    const registry = new AdapterRegistry().register('discovery', (options) => new DiscoveryAdapter(options));

    const app = new App({
        config: normalize({
            kernel: { log_level: 'off' },
            adapters: { discovery: {} },
            accounts: [{ name: 'a', type: 'discovery', owner: [OWNER] }],
        }),
        registry,
    });
    t.after(async () => {
        await app.stop();
    });

    await app.start();

    const account = app.accounts.getBySelf(SELF);
    assert.ok(account, '账号被自动注册');
    assert.deepEqual(account.owners, [OWNER], '继承实例级 owner');
    assert.equal(account.isOwner(OWNER), true, '该主人能触发内核指令');
});

test('账号能力可由适配器声明读取', async (t) => {
    logmanager.load('off');
    const app = new App({
        config: await makeConfig(),
        registry: registerBuiltinAdapters(new AdapterRegistry()),
    });
    t.after(async () => {
        await app.stop();
    });

    await app.start();
    const capabilities = app.dispatcher.capabilitiesOf('mock-10000');

    // mock 声明了 features['message.delete'] = true
    assert.equal(capabilities.features['message.delete'], true);
});

test('适配器断连后账号被标为离线，重连后恢复', async (t) => {
    logmanager.load('off');
    /** @type {any} */
    let handle = null;

    class FlakyAdapter extends Adapter {
        static type = 'flaky';
        constructor(options) {
            super(options);
            this.setCapabilities({ multiplex: true, transports: ['test'] });
        }
        async start() {
            this.context.discoverAccount({ platform: 'mock', user_id: '55' });
            // 把「断开 / 恢复」的入口暴露给用例，模拟传输层回调
            handle = {
                drop: () => this.reportDisconnected(),
                back: () => this.reportAll('online', 'adapter'),
            };
        }
    }
    const registry = new AdapterRegistry().register('flaky', (options) => new FlakyAdapter(options));

    const app = new App({
        config: normalize({
            kernel: { log_level: 'off' },
            adapters: { flaky: {} },
            accounts: [{ type: 'flaky' }],
        }),
        registry,
    });
    t.after(async () => {
        await app.stop();
    });

    await app.start();
    const account = app.accounts.getBySelf({ platform: 'mock', user_id: '55' });
    assert.equal(account.online, true, '连上后是在线的');

    handle.drop();
    assert.equal(account.status, 'offline', '断连后应置离线');
    assert.equal(account.reason, '连接已断开');

    // 离线账号的动作调用应被分发器拒绝，而不是打到传输层
    const response = await app.dispatcher.call({
        accountId: account.id,
        action: 'send_message',
        params: { detail_type: 'private', user_id: '1', message: [] },
    });
    assert.equal(response.status, 'failed');
    assert.match(response.message, /不可用/);

    handle.back();
    assert.equal(account.status, 'online', '重连后恢复在线');
});

test('在线账号的 snapshot 带 online 字段，bot() 不会挑到离线账号', async (t) => {
    logmanager.load('off');
    const app = new App({
        config: await makeConfig(),
        registry: registerBuiltinAdapters(new AdapterRegistry()),
    });
    t.after(async () => {
        await app.stop();
    });

    await app.start();

    const [snapshot] = app.accounts.list().map((account) => account.toJSON());
    assert.equal(snapshot.online, true, '跨线程快照必须带 online');
    assert.equal(snapshot.reason, 'adapter');
});
