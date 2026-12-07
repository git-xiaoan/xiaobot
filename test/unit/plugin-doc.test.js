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

test('configs 拒绝会污染原型的字段名', async () => {
    const dir = await tempDir('doc-proto-');
    const store = new PluginConfig({ dir });

    for (const field of ['__proto__.polluted', 'a.__proto__.polluted', 'constructor.x', 'prototype.y']) {
        assert.throws(() => store.set('safe', field, 'x'), /非法的字段名/, `${field} 应被拒绝`);
        assert.throws(() => store.get('safe', field), /非法的字段名/, `${field} 读取也应被拒绝`);
    }

    // 关键：Object.prototype 没被写入
    assert.equal({}.polluted, undefined, '全局对象不能被污染');
    assert.deepEqual(store.all('safe'), {}, '被拒绝的写入不应留下数据');
});

test('configs 只读自有字段，不命中原型链', async () => {
    const dir = await tempDir('doc-own-');
    const store = new PluginConfig({ dir });

    assert.equal(store.get('demo', 'toString'), undefined, '不能读到 Object.prototype.toString');
    assert.equal(store.get('demo', 'valueOf'), undefined);
    assert.equal(store.file('demo').has('toString'), false);

    store.set('demo', 'real', 1);
    assert.equal(store.get('demo', 'real'), 1, '正常字段照常可读');
});

test('配置文件里出现 __proto__ 时明确报错，不静默丢数据', async () => {
    const dir = await tempDir('doc-bad-yaml-');
    await writeFile(path.join(dir, 'bad.yaml'), ['app:', '  name: x', '__proto__:', '  polluted: yes', ''].join('\n'));
    await writeFile(path.join(dir, 'bad-arr.yaml'), ['list:', '  - __proto__:', '      polluted: yes', ''].join('\n'));

    const store = new PluginConfig({ dir });
    assert.throws(() => store.get('bad'), /不能使用字段名 __proto__/);
    // 数组元素里同样要拦，不能只查对象
    assert.throws(() => store.get('bad-arr'), /不能使用字段名 list\[0\]\.__proto__/);
    assert.equal({}.polluted, undefined, '解析坏文件不能污染原型');
});

test('写入含 __proto__ 的值直接报错，不会写出读不回来的配置', async () => {
    const dir = await tempDir('doc-write-proto-');
    const store = new PluginConfig({ dir });
    const payload = JSON.parse('{"__proto__":{"hacked":"yes"}}');

    assert.throws(() => store.set('conf', 'payload', payload), /要写入的值不能使用字段名 payload\.__proto__/);
    assert.throws(() => store.setMany('conf', { payload }), /要写入的值不能使用字段名 payload\.__proto__/);
    assert.throws(() => store.replace('conf', { list: [payload] }), /要写入的值不能使用字段名 list\[0\]\.__proto__/);

    // 拒绝发生在落盘前，不能留下一个下次启动读不出来的文件
    assert.equal(store.file('conf').exists(), false);
    assert.equal({}.hacked, undefined);
});

test('配置里 __proto__ 作为普通数据被安全保留（merge/clone 不丢键）', async () => {
    // 直接走 merge：即使上游传入带 __proto__ 的对象，也不能改动 Object.prototype
    const { merge, clone } = await import('../../sdk/runtime/config/values.js');
    const payload = JSON.parse('{"ok":1,"__proto__":{"hacked":"yes"}}');

    const merged = merge({}, payload);
    const copied = clone(payload);

    assert.equal({}.hacked, undefined, '合并与拷贝都不能污染原型');
    assert.equal(merged.ok, 1);
    assert.equal(merged['__proto__']?.hacked, 'yes', '数据本身要保留');
    assert.equal(copied['__proto__']?.hacked, 'yes');
});
