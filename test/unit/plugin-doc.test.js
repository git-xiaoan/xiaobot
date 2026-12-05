import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { makePluginTempDir } from '../helpers/temp-dir.js';
import { PluginManager } from '../../src/core/plugin/manager.js';
import { PluginConfig } from '../../sdk/runtime/config/index.js';
import { EventBus } from '../../src/event/bus.js';
import { AccountManager } from '../../src/core/account/manager.js';
import { AccountStatus } from '../../src/core/account/status.js';
import { CONFIG_DIR } from '../../src/shared/paths.js';
import { removePluginData, removePluginStorage } from '../helpers/plugin-data.js';

/** 本轮创建的临时目录，文件结束时统一清理 */
const tempDirs = [];

/** 本文件用到的插件 ID：存储会落盘，跑前跑后都要清 */
const IDS = ['doc-a-user', 'doc-b-provider', 'doc-c-consumer'];

test.before(() => removePluginStorage(...IDS));

test.after(async () => {
    for (const dir of tempDirs) {
        await rm(dir, { recursive: true, force: true });
    }
    // 插件数据目录与存储都是硬编码常量，测试用唯一 ID 隔离，跑前跑后都清
    await removePluginData(...IDS);
    await removePluginStorage(...IDS);
});

async function tempDir(prefix) {
    const dir = await makePluginTempDir(prefix); // 插件包需解析 xiaobot/sdk
    tempDirs.push(dir);
    return dir;
}

async function makeManager(plugins) {
    const dir = await tempDir('doc-check-');

    for (const [name, source] of Object.entries(plugins)) {
        const pluginDir = path.join(dir, name);
        await mkdir(path.join(pluginDir, 'src'), { recursive: true });
        await writeFile(
            path.join(pluginDir, 'package.json'),
            JSON.stringify({ name, version: '1.0.0', type: 'module', main: 'src/index.js' })
        );
        await writeFile(path.join(pluginDir, 'src/index.js'), source);
    }

    const accounts = new AccountManager();
    accounts.register({ id: 'bot', self: { platform: 'mock', user_id: '10000' }, adapterId: 'a1' });
    accounts.setStatus('bot', AccountStatus.ONLINE);

    const manager = new PluginManager({
        dirs: [dir],
        logger: null,
        eventBus: new EventBus(),
        dispatcher: { call: async () => ({ status: 'ok', retcode: 0, data: {}, message: '' }) },
        accounts,
        policy: { defaults: { enabled: true }, plugins: {} },
    });

    return { manager, configDir: CONFIG_DIR };
}

test('文档：injectOptional 缺失不影响启动，存在时保证提供方先启动', async (t) => {
    const { manager } = await makeManager({
        'doc-a-user': `
import { Plugin } from 'xiaobot/sdk';
export default class User extends Plugin {
    constructor() {
        super({ title: 'user', injectOptional: ['service:nowhere'] });
    }
}
`,
        'doc-b-provider': `
import { Plugin } from 'xiaobot/sdk';
export default class Provider extends Plugin {
    constructor() {
        super({ title: 'provider', provides: ['service:doc-x'] });
    }
    async onLoad() {
        this.ctx.provide('service:doc-x', { ping: () => 'pong' });
    }
}
`,
        'doc-c-consumer': `
import { Plugin } from 'xiaobot/sdk';
export default class Consumer extends Plugin {
    constructor() {
        super({ title: 'consumer', injectOptional: ['service:doc-x'] });
    }
}
`,
    });
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.startEnabled();

    // 可选依赖缺失不判定失败
    assert.equal(manager.get('doc-a-user').state, 'active');
    assert.equal(manager.get('doc-c-consumer').state, 'active');
    // 提供方已就绪且声明了该服务
    assert.equal(manager.get('doc-b-provider').state, 'active');
    assert.deepEqual(manager.get('doc-b-provider').manifest.provides, ['service:doc-x']);
});

test('文档：configs.setMany 顶层浅合并', async () => {
    const dir = await tempDir('doc-setmany-');
    const store = new PluginConfig({ dir });

    store.set('settings', 'a', 1);
    store.setMany('settings', { b: 2, c: 3 });

    assert.deepEqual(store.all('settings'), { a: 1, b: 2, c: 3 });
});
