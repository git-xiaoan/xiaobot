import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import { makePluginTempDir } from '../helpers/temp-dir.js';
import { PluginManager } from '../../src/core/plugin/manager.js';
import { EventBus } from '../../src/event/bus.js';
import { AccountManager } from '../../src/core/account/manager.js';
import { CONFIG_DIR, DATA_DIR } from '../../src/shared/paths.js';
import { removePluginData, removePluginStorage, readPluginStorage } from '../helpers/plugin-data.js';
import { waitFor } from '../helpers/adapter-harness.js';

/** 本轮创建的临时目录，文件结束时统一清理 */
const tempDirs = [];

/** 本文件用到的插件 ID：数据会在磁盘留存，跑前跑后都要清 */
const IDS = [
    't-fixture',
    't-multi',
    't-provider',
    't-consumer',
    't-pausable',
    't-pausehook',
    't-gate',
    't-timerfile',
    't-dup-a',
    't-dup-b',
    't-rescan-a',
    't-rescan-b',
    't-slow',
    't-slowstart',
    't-late',
];

test.before(async () => {
    await removePluginStorage(...IDS);
});

const PLUGIN_SOURCE = `
import { Plugin } from 'xiaobot/sdk';

export default class Fixture extends Plugin {
    constructor() {
        super({
            title: 't-fixture',
            event: 'message',
            rule: [{ reg: '^/echo\\\\s*([\\\\s\\\\S]*)$', fnc: 'echo' }],            provides: ['service:t-fixture'],        });
    }

    async onLoad() {
        this.ctx.storage.file('state').update((s) => ({ ...s, booted: true }));
        this.ctx.provide('service:t-fixture', { ping: () => 'pong' });
        this.ctx.effect(() => () => {
            this.ctx.storage.file('state').update((s) => ({ ...s, cleaned: true }));
        });
    }

    async onStart() {
        this.logger?.info?.('t-fixture started');
    }

    async echo(e) {
        await e.reply(e.match[1]);
    }
}
`;

async function makeManager(options = {}) {
    const dir = await makePluginTempDir('plugin-test-'); // 插件包需解析 xiaobot/sdk
    tempDirs.push(dir);
    const pluginDir = path.join(dir, 't-fixture');
    await mkdir(path.join(pluginDir, 'src'), { recursive: true });
    await writeFile(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({
            name: 't-fixture',
            version: '1.0.0',
            type: 'module',
            main: 'src/index.js',
        })
    );
    await writeFile(path.join(pluginDir, 'src/index.js'), options.source ?? PLUGIN_SOURCE);

    const eventBus = new EventBus();
    const accounts = new AccountManager();
    const manager = new PluginManager({
        dirs: [dir],
        logger: null,
        eventBus,
        dispatcher: { call: async () => ({ status: 'ok' }) },
        accounts,
        // 测试默认关闭自动重试：失败断言不应该被后台重启打扰
        retry: options.retry ?? { attempts: 0 },
    });
    return { dir, configDir: CONFIG_DIR, manager, eventBus, accounts };
}

test('发现并启用插件', async (t) => {
    const { dir, manager } = await makeManager();
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
    });

    await manager.discover();
    const [plugin] = manager.list();
    assert.equal(plugin.id, 't-fixture');
    assert.equal(plugin.state, 'resolved');

    await manager.enable('t-fixture');
    assert.equal(manager.get('t-fixture').state, 'active');
    assert.equal(manager.triggers.size > 0, true, '规则应登记进触发表');
});

test('热重载递增代次且不泄漏服务', async (t) => {
    const { dir, manager } = await makeManager();
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
    });

    await manager.discover();
    await manager.enable('t-fixture');
    const first = manager.get('t-fixture').generation;

    await manager.reload('t-fixture');
    const second = manager.get('t-fixture').generation;
    assert.ok(second > first, `代次应递增: ${first} → ${second}`);

    // 连续重载不应报「服务已存在」
    await manager.reload('t-fixture');
    await manager.reload('t-fixture');
    assert.equal(manager.get('t-fixture').state, 'active');
    assert.deepEqual(manager.get('t-fixture').manifest.provides, ['service:t-fixture']);
    assert.equal(manager.triggers.size > 0, true, '重载后触发器仍在');
});

test('停用插件会释放资源与触发条目', async (t) => {
    const { dir, manager } = await makeManager();
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
        await removePluginStorage('t-fixture');
    });

    await manager.discover();
    await manager.enable('t-fixture');
    await waitFor(() => readPluginStorage('t-fixture').booted === true, {
        timeout: 5000,
        message: '插件应通过 SDK 存储落盘',
    });

    await manager.disable('t-fixture');
    assert.equal(manager.get('t-fixture').state, 'disabled');
    assert.equal(manager.triggers.size, 0, '触发条目应随实例销毁注销');
});

test('重复 discover 不会重置运行中的插件', async (t) => {
    const { dir, manager } = await makeManager();
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
    });

    await manager.discover();
    await manager.enable('t-fixture');
    const generation = manager.get('t-fixture').generation;
    const host = manager.get('t-fixture').host;

    await manager.discover();
    assert.equal(manager.get('t-fixture').state, 'active');
    assert.equal(manager.get('t-fixture').generation, generation);
    assert.equal(manager.get('t-fixture').host, host, '运行中的实例不应被重建');
});

test('插件目录消失后被移除', async (t) => {
    const { dir, manager } = await makeManager();
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
    });

    await manager.discover();
    assert.equal(manager.list().length, 1);

    await rm(path.join(dir, 't-fixture'), { recursive: true, force: true });
    await manager.discover();
    assert.equal(manager.list().length, 0);
});

test('未知插件操作抛错', async () => {
    const { dir, manager } = await makeManager();
    try {
        await manager.enable('missing');
        assert.fail('应当抛错');
    } catch (error) {
        assert.match(error.message, /未知的插件/);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('插件数据目录在启动时自动创建，且未声明 configs 时不出错', async (t) => {
    const { dir, configDir, manager } = await makeManager();
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
    });

    await manager.discover();
    await manager.enable('t-fixture');

    assert.equal(manager.get('t-fixture').state, 'active');
    const configDirOfFixture = manager.configDirOf('t-fixture');
    assert.equal(existsSync(configDirOfFixture), true, 'config/<id>/ 应被自动创建');
    assert.equal(configDirOfFixture, path.join(configDir, 't-fixture'));
});

test('重复 discover 不会把运行中的插件判成缺依赖', async (t) => {
    // 曾经的缺陷：discover() 用磁盘清单覆盖实例清单，
    // 而 provides / inject 是预加载时从插件代码里读出来的，
    // 覆盖后依赖排序找不到服务提供者，正在运行的插件会被标记为 failed。
    const dir = await makePluginTempDir('plugin-rediscover-');
    tempDirs.push(dir);

    const writePlugin = async (name, source) => {
        const pluginDir = path.join(dir, name);
        await mkdir(path.join(pluginDir, 'src'), { recursive: true });
        await writeFile(
            path.join(pluginDir, 'package.json'),
            JSON.stringify({ name, version: '1.0.0', type: 'module', main: 'src/index.js' })
        );
        await writeFile(path.join(pluginDir, 'src/index.js'), source);
    };

    await writePlugin(
        't-provider',
        `
import { Plugin } from 'xiaobot/sdk';

export default class Provider extends Plugin {
    constructor() {
        super({ title: '提供方', provides: ['service:x'] });
    }
    async onLoad() {
        this.ctx.provide('service:x', { ping: () => 'pong' });
    }
}
`
    );
    await writePlugin(
        't-consumer',
        `
import { Plugin } from 'xiaobot/sdk';

export default class Consumer extends Plugin {
    constructor() {
        super({ title: '使用方', inject: ['service:x'] });
    }
}
`
    );

    const manager = new PluginManager({
        dirs: [dir],
        logger: null,
        eventBus: new EventBus(),
        dispatcher: { call: async () => ({ status: 'ok' }) },
        accounts: new AccountManager(),
    });

    t.after(async () => {
        await manager.shutdown();
    });

    await manager.discover();
    await manager.startEnabled();
    assert.equal(manager.get('t-provider').state, 'active');
    assert.equal(manager.get('t-consumer').state, 'active');
    assert.equal(manager.get('t-provider').manifest.name, 't-provider', '插件名只来自 package.json');
    assert.equal(manager.get('t-provider').manifest.title, '提供方', '子类标识来自代码声明');

    // 模拟监听器发现新目录后触发的重新扫描
    await manager.discover();
    await manager.startEnabled();

    const provider = manager.get('t-provider');
    assert.equal(provider.state, 'active', '重新扫描后仍在运行');
    assert.equal(provider.manifest.name, 't-provider', '重新扫描不应被代码覆盖插件名');
    assert.equal(provider.manifest.title, '提供方', '重新扫描不应丢掉代码里的子类标识');
    assert.deepEqual(provider.manifest.provides, ['service:x'], '重新扫描不应丢掉 provides');
    assert.equal(manager.get('t-consumer').state, 'active', '消费方不应被判成缺依赖');
});

test('暂停后事件不再下发，但对外服务照常可用', async (t) => {
    const dir = await makePluginTempDir('plugin-pause-');
    tempDirs.push(dir);

    const pluginDir = path.join(dir, 't-pausable');
    await mkdir(path.join(pluginDir, 'src'), { recursive: true });
    await writeFile(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({ name: 't-pausable', version: '1.0.0', type: 'module', main: 'src/index.js' })
    );
    await writeFile(
        path.join(pluginDir, 'src/index.js'),
        `
import { Plugin } from 'xiaobot/sdk';

export default class Pausable extends Plugin {
    constructor() {
        super({
            title: '可暂停',
            provides: ['service:pausable'],
            // 规则命中一次就记一次，用于验证暂停后事件不再投递
            rule: [{ reg: '^hi$', fnc: 'count' }],
        });
    }
    async onLoad() {
        this.ctx.provide('service:pausable', { ping: () => 'pong' });
    }
    async count() {
        this.ctx.storage
            .file('state')
            .update((s) => ({ ...s, handled: (s.handled ?? 0) + 1 }));
    }
}
`
    );

    const eventBus = new EventBus();
    const manager = new PluginManager({
        dirs: [dir],
        logger: null,
        eventBus,
        dispatcher: { call: async () => ({ status: 'ok' }) },
        accounts: new AccountManager(),
    });
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
        await removePluginStorage('t-pausable');
    });

    await manager.discover();
    await manager.enable('t-pausable');

    const messageEvent = (id) => ({
        id,
        time: Date.now() / 1000,
        type: 'message',
        detail_type: 'private',
        sub_type: '',
        self: { platform: 'mock', user_id: '10000' },
        message_id: `m-${id}`,
        message: [{ type: 'text', data: { text: 'hi' } }],
        alt_message: 'hi',
        user_id: '20002',
    });

    // 运行中：事件照常处理
    await eventBus.publish(messageEvent('p1'));
    await waitFor(() => readPluginStorage('t-pausable').handled === 1, { message: '运行中应处理事件' });

    manager.pause('t-pausable');
    assert.equal(manager.get('t-pausable').host.enabled, false, '宿主应关闸');

    // 暂停中：事件不再投递（闸门在宿主侧同步关闭，不必等太久）
    await eventBus.publish(messageEvent('p2'));
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(readPluginStorage('t-pausable').handled, 1, '暂停后不应再处理事件');

    // 暂停中：跨插件服务仍可用（线程与内存状态都还在）
    const broker = manager.get('t-pausable').host.services;
    assert.deepEqual(broker.resolve('service:pausable'), { pluginId: 't-pausable', methods: ['ping'] });
    const result = await manager.get('t-pausable').host.invokeService('service:pausable', 'ping', []);
    assert.equal(result, 'pong', '暂停不应让服务下线');

    // 恢复：事件重新投递
    await manager.resume('t-pausable');
    await eventBus.publish(messageEvent('p3'));
    await waitFor(() => readPluginStorage('t-pausable').handled === 2, { message: '恢复后应继续处理事件' });
});

test('跨插件服务经内核路由到提供者线程', async (t) => {
    const dir = await makePluginTempDir('plugin-service-');
    tempDirs.push(dir);

    const writePlugin = async (name, source) => {
        const pluginDir = path.join(dir, name);
        await mkdir(path.join(pluginDir, 'src'), { recursive: true });
        await writeFile(
            path.join(pluginDir, 'package.json'),
            JSON.stringify({ name, version: '1.0.0', type: 'module', main: 'src/index.js' })
        );
        await writeFile(path.join(pluginDir, 'src/index.js'), source);
    };

    await writePlugin(
        't-provider',
        `
import { Plugin } from 'xiaobot/sdk';

export default class Provider extends Plugin {
    constructor() {
        super({ title: '提供方', provides: ['service:echo'] });
    }
    async onLoad() {
        this.ctx.provide('service:echo', { echo: (text) => 'pong:' + text });
    }
}
`
    );
    await writePlugin(
        't-consumer',
        `
import { Plugin } from 'xiaobot/sdk';

export default class Consumer extends Plugin {
    constructor() {
        super({ title: '使用方', inject: ['service:echo'] });
    }
    async onLoad() {
        const svc = await this.ctx.service('service:echo');
        // update 的回调必须同步：先 await 出结果，再写入
        const echoed = await svc.echo('hi');
        this.ctx.storage.file('state').update((s) => ({ ...s, echoed }));
    }
}
`
    );

    const manager = new PluginManager({
        dirs: [dir],
        logger: null,
        eventBus: new EventBus(),
        dispatcher: { call: async () => ({ status: 'ok' }) },
        accounts: new AccountManager(),
    });
    t.after(async () => {
        await manager.shutdown();
        await removePluginStorage('t-provider', 't-consumer');
    });

    await manager.discover();
    await manager.startEnabled();

    assert.equal(manager.get('t-consumer').state, 'active');
    assert.equal(readPluginStorage('t-consumer').echoed, 'pong:hi', '服务调用应跨线程返回结果');
});

test('暂停触发 onPause 并停掉定时任务，恢复后重建', async (t) => {
    const dir = await makePluginTempDir('plugin-pausehook-');
    tempDirs.push(dir);

    const pluginDir = path.join(dir, 't-pausehook');
    await mkdir(path.join(pluginDir, 'src'), { recursive: true });
    await writeFile(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({ name: 't-pausehook', version: '1.0.0', type: 'module', main: 'src/index.js' })
    );
    await writeFile(
        path.join(pluginDir, 'src/index.js'),
        `
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { Plugin } from 'xiaobot/sdk';

export default class PauseHook extends Plugin {
    constructor() {
        super({ title: '暂停钩子' });
    }
    async onStart() {
        this.timers.interval('tick', 20, 'tick', { label: '节拍' });
    }
    onPause() {
        this.trace('pause');
    }
    onResume() {
        this.trace('resume');
    }
    tick() {
        this.trace('tick');
    }
    trace(what) {
        appendFileSync(path.join(this.ctx.configDir, 'trace.log'), what + '\\n');
    }
}
`
    );

    const manager = new PluginManager({
        dirs: [dir],
        logger: null,
        eventBus: new EventBus(),
        dispatcher: { call: async () => ({ status: 'ok' }) },
        accounts: new AccountManager(),
    });
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
    });

    const traceFile = path.join(CONFIG_DIR, 't-pausehook', 'trace.log');
    const readTrace = async () => {
        try {
            return (await readFile(traceFile, 'utf8')).split('\n').filter(Boolean);
        } catch {
            return [];
        }
    };
    const countOf = async (what) => (await readTrace()).filter((line) => line === what).length;

    await manager.discover();
    await manager.enable('t-pausehook');
    await waitFor(async () => (await countOf('tick')) > 0, { timeout: 5000, message: '定时任务应触发' });

    manager.pause('t-pausehook');
    await waitFor(async () => (await countOf('pause')) === 1, { timeout: 5000, message: 'onPause 应被调用' });

    const ticksWhenPaused = await countOf('tick');
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(await countOf('tick'), ticksWhenPaused, '暂停后定时任务不应再触发');

    await manager.resume('t-pausehook');
    await waitFor(async () => (await countOf('resume')) === 1, { timeout: 5000, message: 'onResume 应被调用' });
    await waitFor(async () => (await countOf('tick')) > ticksWhenPaused, {
        timeout: 5000,
        message: '恢复后定时任务应继续触发',
    });
});

test('停用与蓝绿重载都不触发 onPause / onResume', async (t) => {
    const dir = await makePluginTempDir('plugin-gate-');
    tempDirs.push(dir);

    const pluginDir = path.join(dir, 't-gate');
    await mkdir(path.join(pluginDir, 'src'), { recursive: true });
    await writeFile(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({ name: 't-gate', version: '1.0.0', type: 'module', main: 'src/index.js' })
    );
    await writeFile(
        path.join(pluginDir, 'src/index.js'),
        `
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { Plugin } from 'xiaobot/sdk';

export default class Gate extends Plugin {
    constructor() {
        super({ title: '闸门' });
    }
    onLoad() { this.trace('load'); }
    onStart() { this.trace('start'); }
    onPause() { this.trace('pause'); }
    onResume() { this.trace('resume'); }
    onStop() { this.trace('stop'); }
    trace(what) {
        appendFileSync(path.join(this.ctx.configDir, 'trace.log'), what + '\\n');
    }
}
`
    );

    const manager = new PluginManager({
        dirs: [dir],
        logger: null,
        eventBus: new EventBus(),
        dispatcher: { call: async () => ({ status: 'ok' }) },
        accounts: new AccountManager(),
    });
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
    });

    const traceFile = path.join(CONFIG_DIR, 't-gate', 'trace.log');
    const readTrace = async () => {
        try {
            return (await readFile(traceFile, 'utf8')).split('\n').filter(Boolean);
        } catch {
            return [];
        }
    };

    await manager.discover();
    await manager.enable('t-gate');
    await waitFor(async () => (await readTrace()).includes('start'), { timeout: 5000, message: 'onStart 应被调用' });

    // 蓝绿重载：新实例静音启动 + #swap 开闸，都不该算作「恢复」
    await manager.reload('t-gate');
    await waitFor(async () => (await readTrace()).filter((line) => line === 'start').length >= 2, {
        timeout: 5000,
        message: '重载后新实例应执行 onStart',
    });
    assert.equal((await readTrace()).filter((line) => line === 'resume').length, 0, '重载不应触发 onResume');

    // 停用：走 onStop，不走 onPause
    await manager.disable('t-gate');
    await waitFor(async () => (await readTrace()).includes('stop'), { timeout: 5000, message: 'onStop 应被调用' });
    assert.equal((await readTrace()).filter((line) => line === 'pause').length, 0, '停用不应触发 onPause');
});

test('定时任务定义落盘，停用再启用后自动还原', async (t) => {
    const dir = await makePluginTempDir('plugin-timerfile-');
    tempDirs.push(dir);

    const pluginDir = path.join(dir, 't-timerfile');
    await mkdir(path.join(pluginDir, 'src'), { recursive: true });
    await writeFile(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({ name: 't-timerfile', version: '1.0.0', type: 'module', main: 'src/index.js' })
    );
    await writeFile(
        path.join(pluginDir, 'src/index.js'),
        `
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { Plugin } from 'xiaobot/sdk';

export default class TimerFile extends Plugin {
    constructor() {
        super({ title: '定时落盘' });
    }
    async onStart() {
        // 只声明一次：之后的启动不再注册，靠磁盘定义还原
        if (!this.ctx.storage.file('state').read().declared) {
            this.ctx.storage.file('state').update((s) => ({ ...s, declared: true }));
            this.timers.interval('tick', 20, 'tick', { label: '节拍' });
        }
    }
    tick() {
        appendFileSync(path.join(this.ctx.configDir, 'tick.log'), 'tick\\n');
    }
}
`
    );

    const manager = new PluginManager({
        dirs: [dir],
        logger: null,
        eventBus: new EventBus(),
        dispatcher: { call: async () => ({ status: 'ok' }) },
        accounts: new AccountManager(),
    });
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
    });

    const file = path.join(DATA_DIR, 't-timerfile', 'timers.json');
    const tickFile = path.join(CONFIG_DIR, 't-timerfile', 'tick.log');
    const ticks = async () => {
        try {
            return (await readFile(tickFile, 'utf8')).split('\n').filter(Boolean).length;
        } catch {
            return 0;
        }
    };

    await manager.discover();
    await manager.enable('t-timerfile');
    await waitFor(() => existsSync(file), { timeout: 5000, message: '任务定义应落盘' });
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {
        tasks: [
            {
                key: 'tick',
                handler: 'tick',
                label: '节拍',
                kind: 'interval',
                ms: 20,
                persist: true,
                catchUp: false,
            },
        ],
        lastRun: {},
    });

    // 停用会释放线程，但定义留在磁盘
    await manager.disable('t-timerfile');
    assert.ok(existsSync(file), '停用不应删除定义文件');

    // 再启用：onStart 因 storage 已记过而不注册，任务只能从磁盘还原
    await rm(tickFile, { force: true });
    await manager.enable('t-timerfile');
    await waitFor(async () => (await ticks()) > 0, { timeout: 5000, message: '应从磁盘还原定时任务' });
});

test('一个插件包可以导出多个 Plugin 子类', async (t) => {
    const dir = await makePluginTempDir('plugin-multi-');
    tempDirs.push(dir);

    const pluginDir = path.join(dir, 't-multi');
    await mkdir(path.join(pluginDir, 'src'), { recursive: true });
    await writeFile(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({ name: 't-multi', version: '1.0.0', type: 'module', main: 'src/index.js' })
    );
    await writeFile(
        path.join(pluginDir, 'src/index.js'),
        `
import { Plugin } from 'xiaobot/sdk';

class Alpha extends Plugin {
    constructor() {
        super({ title: '甲', rule: [{ reg: '^#a$', fnc: 'onA' }], provides: ['service:a'] });
    }
    async onLoad() {
        this.ctx.storage.file('state').update((s) => ({ ...s, alpha: true }));
    }
    async onA(e) {
        await e.reply('a');
    }
}

class Beta extends Plugin {
    constructor() {
        super({ title: '乙', rule: [{ reg: '^#b$', fnc: 'onB' }], provides: ['service:b'] });
    }
    async onLoad() {
        this.ctx.storage.file('state').update((s) => ({ ...s, beta: true }));
    }
    async onB(e) {
        await e.reply('b');
    }
}

export default [Alpha, Beta];
`
    );

    const manager = new PluginManager({
        dirs: [dir],
        logger: null,
        eventBus: new EventBus(),
        dispatcher: { call: async () => ({ status: 'ok' }) },
        accounts: new AccountManager(),
    });
    t.after(async () => {
        await manager.shutdown();
        await removePluginStorage('t-multi');
    });

    await manager.discover();
    await manager.startEnabled();

    const instance = manager.get('t-multi');
    assert.equal(instance.state, 'active');
    // 插件名只有一个来源：package.json 的 name
    assert.equal(instance.manifest.name, 't-multi');
    // 子类标识各自保留，不合并成一个
    assert.deepEqual(instance.manifest.titles, ['甲', '乙']);
    assert.deepEqual(instance.manifest.provides, ['service:a', 'service:b'], 'provides 应取并集');
    // 全部子类的 onLoad 都执行，存进同一份插件存储
    const saved = readPluginStorage('t-multi');
    assert.equal(saved.alpha, true);
    assert.equal(saved.beta, true);
});

test('暂停只关事件入口，恢复后宿主不变', async (t) => {
    const { dir, manager } = await makeManager();
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
    });

    await manager.discover();
    await manager.enable('t-fixture');
    const host = manager.get('t-fixture').host;

    manager.pause('t-fixture');
    assert.equal(manager.get('t-fixture').state, 'paused');
    assert.equal(host.enabled, false, '暂停后宿主应关闸');
    assert.equal(manager.list()[0].paused, true);

    await manager.enable('t-fixture');
    assert.equal(manager.get('t-fixture').state, 'active', 'enable 应当把暂停视为恢复');
    assert.equal(manager.get('t-fixture').host, host, '恢复不应重建宿主');
    assert.equal(host.enabled, true);
});

test('插件自行 process.exit(0) 视为崩溃', async (t) => {
    const source = `
import { Plugin } from 'xiaobot/sdk';

export default class Fixture extends Plugin {
    constructor() {
        super({ title: 't-fixture' });
    }

    async onStart() {
        setTimeout(() => process.exit(0), 10);
    }
}
`;
    const { dir, manager } = await makeManager({ source });
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
    });

    await manager.discover();
    await manager.enable('t-fixture');
    assert.equal(manager.get('t-fixture').state, 'active');

    // 线程已经退出，如果当成正常退出，实例会永远挂在 active
    await waitFor(() => manager.get('t-fixture').state === 'failed', { message: '应被判定为 failed' });
    assert.match(manager.get('t-fixture').error, /意外退出/);
});

test('启动失败后按退避重试并恢复', async (t) => {
    // marker 放在真实的插件数据目录（路径不可配），先清掉上一轮遗留
    const markerDir = path.join(CONFIG_DIR, 't-fixture');
    process.env.FIXTURE_FLAG_DIR = markerDir;
    await rm(path.join(markerDir, 'attempts'), { force: true });
    t.after(async () => {
        delete process.env.FIXTURE_FLAG_DIR;
        await rm(path.join(markerDir, 'attempts'), { force: true });
    });

    const source = `
import { writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { Plugin } from 'xiaobot/sdk';

const marker = path.join(process.env.FIXTURE_FLAG_DIR, 'attempts');

export default class Fixture extends Plugin {
    constructor() {
        super({ title: 't-fixture' });
    }

    async onStart() {
        if (!existsSync(marker)) {
            writeFileSync(marker, '1');
            throw new Error('首次启动失败');
        }
    }
}
`;
    const { dir, manager } = await makeManager({
        source,
        retry: { attempts: 3, baseDelayMs: 20, maxDelayMs: 50 },
    });
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
    });

    await manager.discover();
    await assert.rejects(() => manager.enable('t-fixture'), /启用失败/);
    assert.equal(manager.get('t-fixture').state, 'failed');

    await waitFor(() => manager.get('t-fixture').state === 'active', {
        timeout: 3000,
        message: '重试后应恢复运行',
    });
    assert.equal(manager.get('t-fixture').retries, 0, '恢复后重试计数清零');
});

test('重新扫盘后宿主清单跟着换', async (t) => {
    const { dir, manager } = await makeManager();
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
    });

    await manager.discover();
    await manager.enable('t-fixture');

    const pkgFile = path.join(dir, 't-fixture', 'package.json');
    await writeFile(
        pkgFile,
        JSON.stringify({ name: 't-fixture', version: '2.0.0', type: 'module', main: 'src/index.js' })
    );
    await manager.discover();

    const instance = manager.get('t-fixture');
    assert.equal(instance.manifest.version, '2.0.0');
    assert.equal(instance.host.manifest.version, '2.0.0', '宿主不应留着旧清单');
});

test('两个插件抢同一服务名时，后注册的直接失败且不重试', async (t) => {
    const dir = await makePluginTempDir('plugin-conflict-');
    tempDirs.push(dir);
    for (const id of ['t-dup-a', 't-dup-b']) {
        const pluginDir = path.join(dir, id);
        await mkdir(path.join(pluginDir, 'src'), { recursive: true });
        await writeFile(
            path.join(pluginDir, 'package.json'),
            JSON.stringify({ name: id, version: '1.0.0', type: 'module', main: 'src/index.js' })
        );
        await writeFile(
            path.join(pluginDir, 'src/index.js'),
            `
import { Plugin } from 'xiaobot/sdk';
export default class Dup extends Plugin {
    constructor() { super({ title: '${id}', provides: ['service:dup'] }); }
    async onLoad() { this.ctx.provide('service:dup', { ping: () => '${id}' }); }
}
`
        );
    }

    const manager = new PluginManager({
        dirs: [dir],
        logger: null,
        eventBus: new EventBus(),
        dispatcher: { call: async () => ({ status: 'ok' }) },
        accounts: new AccountManager(),
        retry: { attempts: 3, baseDelayMs: 20, maxDelayMs: 50 },
    });
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
    });

    await manager.discover();

    await manager.enable('t-dup-a');
    assert.equal(manager.get('t-dup-a').state, 'active');

    await assert.rejects(() => manager.enable('t-dup-b'), /启用失败/);
    const later = manager.get('t-dup-b');
    assert.equal(later.state, 'failed');
    assert.match(later.error, /已由 t-dup-a 提供/);
    assert.equal(later.exhausted, true, '服务名冲突不重试');
    assert.equal(manager.get('t-dup-a').state, 'active', '先注册的不受影响');
});

test('重新扫描发现新增插件并自动启动，已有插件不重启', async (t) => {
    const dir = await makePluginTempDir('plugin-rescan-');
    tempDirs.push(dir);
    const writePlugin = async (name) => {
        const pluginDir = path.join(dir, name);
        await mkdir(path.join(pluginDir, 'src'), { recursive: true });
        await writeFile(
            path.join(pluginDir, 'package.json'),
            JSON.stringify({ name, version: '1.0.0', type: 'module', main: 'src/index.js' })
        );
        await writeFile(
            path.join(pluginDir, 'src/index.js'),
            `\nimport { Plugin } from 'xiaobot/sdk';\nexport default class P extends Plugin {\n    constructor() { super({ title: '${name}' }); }\n}\n`
        );
    };
    await writePlugin('t-rescan-a');

    const manager = new PluginManager({
        dirs: [dir],
        logger: null,
        eventBus: new EventBus(),
        dispatcher: { call: async () => ({ status: 'ok' }) },
        accounts: new AccountManager(),
        retry: { attempts: 0 },
    });
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
    });

    await manager.discover();
    await manager.startEnabled();
    assert.equal(manager.get('t-rescan-a').state, 'active');
    const hostBefore = manager.get('t-rescan-a').host;

    // 运行中新增插件目录 → 重扫后自动启动，老的实例不被重建
    await writePlugin('t-rescan-b');
    await manager.discover();
    await manager.startEnabled();

    assert.equal(manager.get('t-rescan-a').host, hostBefore, '运行中的插件不应被重启');
    assert.equal(manager.get('t-rescan-b').state, 'active', '新增插件应自动启动');
});

test('重新扫描不会拉起已手动停用的插件', async (t) => {
    const { dir, manager } = await makeManager();
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
    });

    await manager.discover();
    await manager.startEnabled();
    assert.equal(manager.get('t-fixture').state, 'active');

    await manager.disable('t-fixture');
    assert.equal(manager.get('t-fixture').state, 'disabled');

    await manager.discover();
    await manager.startEnabled();
    assert.equal(manager.get('t-fixture').state, 'disabled', '手动停用的插件不应被重新扫描拉起');
});

test('目录移除后插件从实例表消失，重新添加后状态为全新', async (t) => {
    const { dir, manager } = await makeManager();
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
    });

    await manager.discover();
    await manager.startEnabled();
    await manager.disable('t-fixture');
    assert.equal(manager.get('t-fixture').state, 'disabled');

    // 删除目录 → 实例被移除
    await rm(path.join(dir, 't-fixture'), { recursive: true, force: true });
    await manager.discover();
    assert.equal(manager.get('t-fixture'), null, '目录删除后实例应被移除');

    // 重新添加 → 新实例（不被旧的 disabled 状态残留）
    await mkdir(path.join(dir, 't-fixture', 'src'), { recursive: true });
    await writeFile(
        path.join(dir, 't-fixture', 'package.json'),
        JSON.stringify({ name: 't-fixture', version: '1.0.0', type: 'module', main: 'src/index.js' })
    );
    await writeFile(path.join(dir, 't-fixture', 'src/index.js'), PLUGIN_SOURCE);
    await manager.discover();
    await manager.startEnabled();
    assert.equal(manager.get('t-fixture').state, 'active', '重新添加的插件应正常启动');
});

test('重扫进行中手动操作被拒绝，结束后恢复可用', async (t) => {
    const { dir, manager } = await makeManager();
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
        await removePluginStorage('t-slow');
        await removePluginData('t-slow');
    });

    await manager.discover();
    await manager.startEnabled();
    manager.watch({ intervalMs: 5000, debounceMs: 20 });

    // 新增一个 onStart 很慢的插件，让重扫的 startEnabled 卡在它身上
    const slowDir = path.join(dir, 't-slow');
    await mkdir(path.join(slowDir, 'src'), { recursive: true });
    await writeFile(
        path.join(slowDir, 'package.json'),
        JSON.stringify({ name: 't-slow', version: '1.0.0', type: 'module', main: 'src/index.js' })
    );
    await writeFile(
        path.join(slowDir, 'src/index.js'),
        `import { Plugin } from 'xiaobot/sdk';\nexport default class Slow extends Plugin {\n    constructor() { super({ title: 'slow' }); }\n    async onStart() { await new Promise((r) => setTimeout(r, 600)); }\n}\n`
    );

    await waitFor(() => manager.get('t-slow')?.state === 'started', {
        timeout: 3000,
        message: '重扫应进入慢插件的启动阶段',
    });

    // 重扫在途：手动操作应被拒绝
    await assert.rejects(() => manager.disable('t-fixture'), /重扫进行中/);
    await assert.rejects(() => manager.enable('t-fixture'), /重扫进行中/);
    await assert.rejects(() => manager.reload('t-fixture'), /重扫进行中/);
    assert.throws(() => manager.pause('t-fixture'), /重扫进行中/);
    await assert.rejects(() => manager.resume('t-fixture'), /重扫进行中/);

    // 等重扫完成（慢插件启动完）后，手动操作恢复可用
    await waitFor(() => manager.get('t-slow')?.state === 'active', { timeout: 3000, message: '慢插件应启动完成' });
    await manager.disable('t-fixture');
    assert.equal(manager.get('t-fixture').state, 'disabled');
});

test('手动操作进行中到来的重扫推迟到操作结束后', async (t) => {
    const { dir, manager } = await makeManager();
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
        await removePluginStorage('t-slowstart', 't-late');
        await removePluginData('t-slowstart', 't-late');
    });

    await manager.discover();
    await manager.startEnabled();

    // 一个 onStart 慢的插件，让手动 enable 这段时间持续占着「手动操作中」
    const writePlugin = async (name, source) => {
        const pluginDir = path.join(dir, name);
        await mkdir(path.join(pluginDir, 'src'), { recursive: true });
        await writeFile(
            path.join(pluginDir, 'package.json'),
            JSON.stringify({ name, version: '1.0.0', type: 'module', main: 'src/index.js' })
        );
        await writeFile(path.join(pluginDir, 'src/index.js'), source);
    };
    await writePlugin(
        't-slowstart',
        `import { Plugin } from 'xiaobot/sdk';\nexport default class Slow extends Plugin {\n    constructor() { super({ title: 'slow' }); }\n    async onStart() { await new Promise((r) => setTimeout(r, 500)); }\n}\n`
    );
    await manager.discover();

    manager.watch({ intervalMs: 5000, debounceMs: 20 });

    // 手动 enable 发起（不 await），进行中时目录新增了一个插件
    const enabling = manager.enable('t-slowstart');
    await waitFor(() => manager.get('t-slowstart')?.state === 'started', {
        timeout: 3000,
        message: '手动 enable 应进入启动阶段',
    });
    await writePlugin(
        't-late',
        `import { Plugin } from 'xiaobot/sdk';\nexport default class Late extends Plugin {\n    constructor() { super({ title: 'late' }); }\n}\n`
    );

    // 重扫被推迟：手动操作未结束前不发现新插件
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(manager.get('t-late'), null, '手动操作进行中不应触发重扫');

    await enabling;
    // 手动操作结束后被推迟的重扫随即执行
    await waitFor(() => manager.get('t-late')?.state === 'active', {
        timeout: 3000,
        message: '手动操作结束后应补扫并启动新插件',
    });
});

test('manual 作用域内到来的重扫推迟到作用域结束后', async (t) => {
    const { dir, manager } = await makeManager();
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
        await removePluginStorage('t-late');
        await removePluginData('t-late');
    });

    await manager.discover();
    await manager.startEnabled();
    manager.watch({ intervalMs: 5000, debounceMs: 20 });

    const lateDir = path.join(dir, 't-late');
    await manager.manual(async () => {
        await mkdir(path.join(lateDir, 'src'), { recursive: true });
        await writeFile(
            path.join(lateDir, 'package.json'),
            JSON.stringify({ name: 't-late', version: '1.0.0', type: 'module', main: 'src/index.js' })
        );
        await writeFile(
            path.join(lateDir, 'src/index.js'),
            `import { Plugin } from 'xiaobot/sdk';\nexport default class Late extends Plugin {\n    constructor() { super({ title: 'late' }); }\n}\n`
        );
        // 等过防抖窗口：watcher 已收到变动，但作用域未结束不应重扫
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(manager.get('t-late'), null, 'manual 作用域内不应触发重扫');
    });

    await waitFor(() => manager.get('t-late')?.state === 'active', {
        timeout: 3000,
        message: 'manual 作用域结束后应补扫并启动新插件',
    });
});

test.after(async () => {
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
    // 插件数据目录是硬编码常量，测试用唯一 ID 隔离，跑完自己删
    await removePluginData(...IDS);
    await removePluginStorage(...IDS);
});
