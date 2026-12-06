import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { makePluginTempDir } from '../helpers/temp-dir.js';
import { PluginManager } from '../../src/core/plugin/manager.js';
import { EventBus } from '../../src/event/bus.js';
import { AccountManager } from '../../src/core/account/manager.js';
import { RenderService } from '../../src/core/render/index.js';
import { removePluginData, removePluginStorage, readPluginStorage } from '../helpers/plugin-data.js';
import { waitFor } from '../helpers/adapter-harness.js';

/**
 * 渲染走主进程引擎
 *
 * Blink 每进程只能初始化一次，而 worker 线程共享同一进程：
 * 两个插件同时出图、插件热重载后出图，都必须还能渲染。
 */

const IDS = ['t-painter-a', 't-painter-b'];

/** 本轮创建的临时目录 */
const tempDirs = [];

test.before(async () => {
    await removePluginStorage(...IDS);
});

test.after(async () => {
    await removePluginData(...IDS);
    await removePluginStorage(...IDS);
    for (const dir of tempDirs) {
        await rm(dir, { recursive: true, force: true });
    }
});

/** onLoad 里出两张图（片段 + 模板），再试一次必然失败的渲染 */
function painterSource(id) {
    return `
import { Plugin } from 'xiaobot/sdk';

export default class Painter extends Plugin {
    constructor() {
        super({ title: '${id}' });
    }

    async onLoad() {
        const runs = this.ctx.storage.file('state').read({ runs: [] }).runs;

        const html = await this.render.html('<div style="width:40px;height:40px;background:#123"></div>', {
            width: 40,
            deviceScaleFactor: 1,
        });
        runs.push({ kind: 'html', head: html.subarray(1, 4).toString('ascii'), bytes: html.length });

        const tpl = await this.render.template('html/card', { text: 'hi' }, { width: 60, deviceScaleFactor: 1 });
        runs.push({ kind: 'template', head: tpl.subarray(1, 4).toString('ascii'), bytes: tpl.length });

        // 不存在的本地文件：必然失败，用来验证错误类型能跨线程还原
        try {
            await this.render.file('/no/such/page.html');
            runs.push({ kind: 'missing', name: '未报错' });
        } catch (error) {
            runs.push({ kind: 'missing', name: error.name, isError: error instanceof Error });
        }

        this.ctx.storage.file('state').update((s) => ({ ...s, runs: runs }));
    }
}
`;
}

async function writePlugin(dir, id) {
    const pluginDir = path.join(dir, id);
    await mkdir(path.join(pluginDir, 'src'), { recursive: true });
    await mkdir(path.join(pluginDir, 'resources', 'html'), { recursive: true });
    await writeFile(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({ name: id, version: '1.0.0', type: 'module', main: 'src/index.js' })
    );
    await writeFile(path.join(pluginDir, 'src/index.js'), painterSource(id));
    await writeFile(
        path.join(pluginDir, 'resources', 'html', 'card.html'),
        '<div style="width:120px;padding:8px;background:#eef">{{ text }}</div>'
    );
}

test('两个插件同时出图，热重载后仍能渲染，错误类型跨线程保留', async (t) => {
    const dir = await makePluginTempDir('render-rpc-');
    tempDirs.push(dir);
    await writePlugin(dir, 't-painter-a');
    await writePlugin(dir, 't-painter-b');

    const renderService = new RenderService();
    const manager = new PluginManager({
        dirs: [dir],
        eventBus: new EventBus(),
        dispatcher: { call: async () => ({ status: 'ok' }) },
        accounts: new AccountManager(),
        render: renderService,
        policy: { defaults: { enabled: true }, plugins: {} },
        retry: { attempts: 0 },
    });

    t.after(async () => {
        await manager.shutdown();
        await renderService.close();
    });

    await manager.discover();
    await manager.enable('t-painter-a');
    await manager.enable('t-painter-b');

    // 两个 worker 各自请求同一个主进程引擎
    await waitFor(
        () => {
            const a = readRuns('t-painter-a');
            const b = readRuns('t-painter-b');
            return a.length === 3 && b.length === 3;
        },
        { timeout: 15_000, message: '两个插件都应完成出图' }
    );

    for (const id of IDS) {
        const runs = readRuns(id);
        assert.deepEqual(
            runs.map((run) => [run.kind, run.head]),
            [
                ['html', 'PNG'],
                ['template', 'PNG'],
                ['missing', undefined],
            ],
            `${id} 的两条渲染路径都应拿到合法 PNG`
        );
        assert.ok(
            runs.slice(0, 2).every((run) => run.bytes > 100),
            `${id} 图片字节数应大于 100`
        );

        // 错误跨 RPC 后仍是 ShotiumError，插件侧的 instanceof / name 判断才有意义
        const failed = runs[2];
        assert.equal(failed.name, 'ShotiumError', `${id} 失败应是 ShotiumError`);
        assert.equal(failed.isError, true, `${id} 失败应是 Error 实例`);
    }

    // 热重载会换掉 worker 线程；引擎在主进程，不受影响
    await manager.reload('t-painter-a');
    await waitFor(() => readRuns('t-painter-a').length === 6, {
        timeout: 15_000,
        message: '重载后应再出两张图',
    });
    const afterReload = readRuns('t-painter-a').slice(3);
    assert.deepEqual(
        afterReload.map((run) => run.head),
        ['PNG', 'PNG', undefined],
        '重载后渲染仍然有效'
    );
});

/** 同步读，便于塞进 waitFor 的 predicate */
function readRuns(id) {
    return readPluginStorage(id).runs ?? [];
}
