import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { makePluginTempDir } from '../helpers/temp-dir.js';
import { PluginManager } from '../../src/core/plugin/manager.js';
import { EventBus } from '../../src/event/bus.js';
import { AccountManager } from '../../src/core/account/manager.js';
import { AccountStatus } from '../../src/core/account/status.js';
import { removePluginData, removePluginStorage, readPluginStorage } from '../helpers/plugin-data.js';
import { waitFor } from '../helpers/adapter-harness.js';

// 插件数据目录与存储都是硬编码常量，测试用唯一 ID 隔离，跑前跑后都清
const PLUGIN_ID = 'wh-fixture';
test.before(() => removePluginStorage(PLUGIN_ID));
test.after(async () => {
    await removePluginData(PLUGIN_ID);
    await removePluginStorage(PLUGIN_ID);
});

const PLUGIN_SOURCE = `
import { Plugin } from 'xiaobot/sdk';

export default class WorkerFixture extends Plugin {
    constructor() {
        super({
            title: 'wh-fixture',
            event: 'message',
            rule: [
                { reg: '^/ping$', fnc: 'ping' },                { reg: '^/accounts$', fnc: 'countAccounts' },                { reg: '^[\\\\s\\\\S]*$', fnc: 'onFriend', event: 'notice.friend_increase' },
            ],
        });
    }

    async onLoad() {
        this.ctx.storage.file('state').update((s) => ({ ...s, booted: 'yes' }));
    }

    async onStart() {
        this.logger.info('worker 插件已启动');
    }

    async onStop() {
        this.logger.info('worker 插件已停止');
    }

    async ping(e) {
        await e.reply('pong');
    }

    async countAccounts(e) {
        await e.reply('accounts=' + this.ctx.accounts().length);
    }

    async onFriend(e) {
        await e.reply('hello friend');
    }
}
`;

async function makeEnvironment() {
    const dir = await makePluginTempDir('worker-plugin-'); // 插件包需解析 xiaobot/sdk
    const pluginDir = path.join(dir, 'wh-fixture');
    await mkdir(path.join(pluginDir, 'src'), { recursive: true });
    await writeFile(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({
            name: 'wh-fixture',
            version: '1.0.0',
            type: 'module',
            main: 'src/index.js',
        })
    );
    await writeFile(path.join(pluginDir, 'src/index.js'), PLUGIN_SOURCE);

    /** @type {Array<any>} */
    const calls = [];
    const dispatcher = {
        call: async (request) => {
            calls.push(request);
            return { status: 'ok', retcode: 0, data: { message_id: 'm1' }, message: '' };
        },
    };

    const accounts = new AccountManager();
    accounts.register({ id: 'mock-bot', self: { platform: 'mock', user_id: '10000' }, adapterId: 'a1' });
    accounts.setStatus('mock-bot', AccountStatus.ONLINE);

    const eventBus = new EventBus();
    const manager = new PluginManager({
        dirs: [dir],
        logger: null,
        eventBus,
        dispatcher,
        accounts,
        policy: {
            defaults: { enabled: true },
            plugins: { 'wh-fixture': { enabled: true } },
        },
    });

    return { dir, manager, eventBus, calls };
}

function pingEvent(id) {
    return {
        id,
        time: Date.now() / 1000,
        type: 'message',
        detail_type: 'private',
        sub_type: '',
        self: { platform: 'mock', user_id: '10000' },
        message_id: `m-${id}`,
        message: [{ type: 'text', data: { text: '/ping' } }],
        alt_message: '/ping',
        user_id: '20002',
    };
}

/** 不靠规则、直接发文本的事件（用于 /accounts 这类探查指令） */
function textEvent(id, text, extra = {}) {
    return { ...pingEvent(id), message: [{ type: 'text', data: { text } }], alt_message: text, ...extra };
}

/** 提取回复文本：假 dispatcher 不做 message 归一化，可能拿到字符串 */
const textOf = (call) => {
    const message = call.params?.message;
    if (typeof message === 'string') return message;
    if (Array.isArray(message)) {
        return message.map((segment) => segment?.data?.text ?? '').join('');
    }
    return '';
};

const texts = (calls) => calls.map(textOf);

test('worker 插件可加载、启动并通过 RPC 调用动作', async (t) => {
    const { dir, manager, eventBus, calls } = await makeEnvironment();
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
    });

    await manager.discover();
    await manager.enable('wh-fixture');

    const instance = manager.get('wh-fixture');
    assert.equal(instance.state, 'active');

    await eventBus.publish(pingEvent('w1'));
    await waitFor(() => texts(calls).includes('pong'), { timeout: 5000, message: '未收到 pong' });

    const call = calls.find((item) => textOf(item) === 'pong');
    assert.equal(call.action, 'send_message');
    assert.equal(call.accountId, 'mock-bot');
    assert.equal(call.params.detail_type, 'private');
});

test('worker 插件可热重载并继续工作', async (t) => {
    const { dir, manager, eventBus, calls } = await makeEnvironment();
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
    });

    await manager.discover();
    await manager.enable('wh-fixture');
    const first = manager.get('wh-fixture').generation;
    const firstHost = manager.get('wh-fixture').host;

    await manager.reload('wh-fixture');
    const second = manager.get('wh-fixture').generation;
    assert.ok(second > first, `代次应递增: ${first} → ${second}`);
    assert.notEqual(manager.get('wh-fixture').host, firstHost, '应换成了新的 worker');

    calls.length = 0;
    await eventBus.publish(pingEvent('w2'));
    await waitFor(() => texts(calls).includes('pong'), { timeout: 5000, message: '重载后未响应' });

    // 连续重载不应泄漏或报错
    await manager.reload('wh-fixture');
    await manager.reload('wh-fixture');
    assert.equal(manager.get('wh-fixture').state, 'active');
});

test('停用后不再接收事件', async (t) => {
    const { dir, manager, eventBus, calls } = await makeEnvironment();
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
    });

    await manager.discover();
    await manager.enable('wh-fixture');
    await manager.disable('wh-fixture');

    assert.equal(manager.get('wh-fixture').state, 'disabled');
    assert.equal(manager.get('wh-fixture').host, null);

    calls.length = 0;
    await eventBus.publish(pingEvent('w3'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(calls.length, 0, '停用后不应再调用动作');
});

test('插件存储由 SDK 自己落盘', async (t) => {
    const { dir, manager } = await makeEnvironment();
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
        await removePluginStorage('wh-fixture');
    });

    await manager.discover();
    await manager.enable('wh-fixture');

    await waitFor(() => readPluginStorage('wh-fixture').booted === 'yes', {
        timeout: 5000,
        message: '存储未写入 data/wh-fixture/state.json',
    });
});

test('插件默认放行全部能力', async (t) => {
    const { dir, manager, eventBus, calls } = await makeEnvironment();
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
    });

    await manager.discover();
    await manager.enable('wh-fixture');

    await eventBus.publish(pingEvent('w5'));
    await waitFor(() => texts(calls).includes('pong'), { timeout: 5000 });
});

test('账号快照随事件下发，插件能同步读到', async (t) => {
    const { dir, manager, eventBus, calls } = await makeEnvironment();
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
    });

    await manager.discover();
    await manager.enable('wh-fixture');

    await eventBus.publish(textEvent('w8', '/accounts'));
    await waitFor(() => texts(calls).some((text) => text.startsWith('accounts=')), { timeout: 5000 });
    assert.equal(texts(calls).at(-1), 'accounts=1');
});
