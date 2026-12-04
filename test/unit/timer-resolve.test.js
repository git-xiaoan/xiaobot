import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { makePluginTempDir } from '../helpers/temp-dir.js';
import { PluginManager } from '../../src/core/plugin/manager.js';
import { EventBus } from '../../src/event/bus.js';
import { AccountManager } from '../../src/core/account/manager.js';
import { CONFIG_DIR, DATA_DIR } from '../../src/shared/paths.js';
import { removePluginData, removePluginStorage, removeTimerData } from '../helpers/plugin-data.js';

/**
 * 定时任务回调的解析范围
 *
 * 只在**插件入口类**（第一个导出的类）上找：多个类同名时不会静默选中某一个，
 * 需要跨类调用时在入口类上包一层转发方法。
 */

const tempDirs = [];

test.after(async () => {
    for (const dir of tempDirs) {
        await rm(dir, { recursive: true, force: true });
    }
});

/** 写一个插件包并返回 { dir, id, traceFile } */
async function makePlugin(id, source) {
    const dir = await makePluginTempDir(`timer-resolve-${id}-`);
    tempDirs.push(dir);
    const pluginDir = path.join(dir, id);
    await mkdir(path.join(pluginDir, 'src'), { recursive: true });
    await writeFile(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({ name: id, version: '1.0.0', type: 'module', main: 'src/index.js' })
    );
    await writeFile(path.join(pluginDir, 'src/index.js'), source);
    return { dir, id, traceFile: path.join(CONFIG_DIR, id, 'trace.log') };
}

function makeManager(dir) {
    return new PluginManager({
        dirs: [dir],
        logger: null,
        eventBus: new EventBus(),
        dispatcher: { call: async () => ({ status: 'ok' }) },
        accounts: new AccountManager(),
        policy: { defaults: { enabled: true }, plugins: {} },
        retry: { attempts: 0 },
    });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 同步读触发记录 */
function traceOf(file) {
    try {
        return readFileSync(file, 'utf8').split('\n').filter(Boolean);
    } catch {
        return [];
    }
}

/** 头部：把触发记录写到 config/<id>/trace.log（普通函数，才能用 trace.call(this, …)） */
const HEAD = `
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { Plugin } from 'xiaobot/sdk';

function trace(line) {
    appendFileSync(path.join(this.ctx.configDir, 'trace.log'), line + '\\n');
}
`;

test('两个类都有同名方法时，只执行入口类的', async (t) => {
    const { dir, id, traceFile } = await makePlugin(
        'tr-dup',
        `${HEAD}
class Alpha extends Plugin {
    constructor() { super({ title: 'Alpha' }); }
    onStart() { this.timers.timeout('t', 20, 'tick'); }
    tick() { trace.call(this, 'Alpha.tick'); }
}

class Beta extends Plugin {
    constructor() { super({ title: 'Beta' }); }
    tick() { trace.call(this, 'Beta.tick'); }
}

export default [Alpha, Beta];
`
    );
    t.after(async () => {
        await removePluginData(id);
        await removePluginStorage(id);
        await removeTimerData(id);
    });

    const manager = makeManager(dir);
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.enable(id);
    await sleep(120);

    assert.deepEqual(traceOf(traceFile), ['Alpha.tick'], '入口类是 Alpha，Beta 的同名方法不应被选中');
});

test('非入口类独有的方法找不到，任务跳过并告警', async (t) => {
    const { dir, id, traceFile } = await makePlugin(
        'tr-lost',
        `${HEAD}
class Alpha extends Plugin {
    constructor() { super({ title: 'Alpha' }); }
    onStart() { this.timers.timeout('t', 20, 'betaOnly'); }
}

class Beta extends Plugin {
    constructor() { super({ title: 'Beta' }); }
    betaOnly() { trace.call(this, 'Beta.betaOnly'); }
}

export default [Alpha, Beta];
`
    );
    t.after(async () => {
        await removePluginData(id);
        await removePluginStorage(id);
        await removeTimerData(id);
    });

    const manager = makeManager(dir);
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.enable(id);
    await sleep(120);

    assert.deepEqual(traceOf(traceFile), [], 'Beta 独有的方法不参与解析，任务不应执行');
    assert.equal(manager.get(id).state, 'active', '找不到实现不应让插件启动失败');
});

test('入口类上包一层转发方法，就能调用别的类的逻辑', async (t) => {
    const { dir, id, traceFile } = await makePlugin(
        'tr-forward',
        `${HEAD}
// 跨类共享的逻辑放在模块函数里：两个类都能调用，也不需要跨实例引用
const betaLogic = (self) => trace.call(self, 'Beta.logic');

class Beta extends Plugin {
    constructor() { super({ title: 'Beta' }); }
    funA() { betaLogic(this); }
}

class Alpha extends Plugin {
    constructor() { super({ title: 'Alpha' }); }
    onStart() {
        // Beta 有 funA，但定时器只认入口类：在入口类上包一层
        this.timers.timeout('t', 20, 'timerFuncA');
    }
    timerFuncA() { this.runBeta(); }
    runBeta() { betaLogic(this); }
}

export default [Alpha, Beta];
`
    );
    t.after(async () => {
        await removePluginData(id);
        await removePluginStorage(id);
        await removeTimerData(id);
    });

    const manager = makeManager(dir);
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.enable(id);
    await sleep(120);

    assert.deepEqual(traceOf(traceFile), ['Beta.logic'], '转发方法应被执行');
});

test('入口类自己的模块方法照常可用于定时任务', async (t) => {
    const { dir, id, traceFile } = await makePlugin(
        'tr-module',
        `${HEAD}
class Alpha extends Plugin {
    constructor() {
        super({
            title: 'Alpha',
            apps: [
                {
                    title: 'M',
                    onStart() { this.timers.timeout('t', 20, 'modTick'); },
                    modTick() { trace.call(this, 'M.modTick'); },
                },
            ],
        });
    }
}

class Beta extends Plugin {
    constructor() { super({ title: 'Beta' }); }
}

export default [Alpha, Beta];
`
    );
    t.after(async () => {
        await removePluginData(id);
        await removePluginStorage(id);
        await removeTimerData(id);
    });

    const manager = makeManager(dir);
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.enable(id);
    await sleep(120);

    assert.deepEqual(traceOf(traceFile), ['M.modTick'], '入口类的模块方法挂在其实例上，应可用');
});

test('重启后仍按入口类解析已落盘的任务', async (t) => {
    const { dir, id, traceFile } = await makePlugin(
        'tr-restore',
        `${HEAD}
class Alpha extends Plugin {
    constructor() { super({ title: 'Alpha' }); }
    async onStart() {
        // 只声明一次，之后靠磁盘还原
        if (!this.ctx.storage.get('declared')) {
            this.ctx.storage.set('declared', true);
            this.timers.interval('beat', 20, 'tick', { label: '节拍' });
        }
    }
    tick() { trace.call(this, 'Alpha.tick'); }
}

class Beta extends Plugin {
    constructor() { super({ title: 'Beta' }); }
    tick() { trace.call(this, 'Beta.tick'); }
}

export default [Alpha, Beta];
`
    );
    t.after(async () => {
        await removePluginData(id);
        await removePluginStorage(id);
        await removeTimerData(id);
    });

    const timerFile = path.join(DATA_DIR, 'timers', `${id}.json`);

    // 第一次：声明并落盘
    const first = makeManager(dir);
    await first.discover();
    await first.enable(id);
    await sleep(150);
    assert.ok(existsSync(timerFile), '任务应落盘');
    await first.shutdown();

    const saved = JSON.parse(await readFile(timerFile, 'utf8'));
    assert.deepEqual(
        saved.tasks.map((task) => task.handler),
        ['tick']
    );

    // 第二次：新 worker，onStart 不再声明，只能从磁盘还原
    await rm(traceFile, { force: true });
    const second = makeManager(dir);
    t.after(() => second.shutdown());
    await second.discover();
    await second.enable(id);
    await sleep(150);

    const lines = traceOf(traceFile);
    assert.ok(lines.length >= 2, `应从磁盘还原并持续触发，实际 ${lines.length} 次`);
    assert.deepEqual([...new Set(lines)], ['Alpha.tick'], '还原后仍解析到入口类的方法');
});
