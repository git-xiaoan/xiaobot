import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createRuntime } from '../../sdk/runtime/context.js';
import { DATA_DIR } from '../../src/shared/paths.js';
import { makeTempDir } from '../helpers/temp-dir.js';
import { logger } from '../../src/shared/logger/logger.js';

/**
 * 运行时 setup 与插件数据目录
 *
 * 核心约束：
 *  - 数据目录在 `load()` 的 `import()` **之前**就配好 —— 插件模块顶层要能用；
 *  - `setup()` 自足 —— 不依赖 `load()` 先跑过，也不依赖宿主必须下发路径。
 */

test.before(() => logger.use({ write: () => {} }));

function makeRuntime() {
    return createRuntime({ rpc: async () => null, post: () => {} });
}

test('setup 自己从 payload 取 pluginId，不依赖 load', async (t) => {
    const dir = await makeTempDir('setup-');
    t.after(async () => {
        await rm(path.join(DATA_DIR, 'setup-probe'), { recursive: true, force: true });
        await rm(dir, { recursive: true, force: true });
    });

    const runtime = makeRuntime();
    // 只调 setup，完全不调 load
    await runtime.setup({ pluginId: 'setup-probe', configDir: path.join(dir, 'cfg'), meta: {}, accounts: [] });

    assert.equal(runtime.ctx.pluginId, 'setup-probe');
    assert.equal(runtime.ctx.dataDir, path.join(DATA_DIR, 'setup-probe'), '未下发 dataDir 时按插件 ID 算');
    assert.equal(runtime.ctx.storage.available, true);
    assert.equal(runtime.ctx.storage.path, path.join(DATA_DIR, 'setup-probe'));
});

test('payload.dataDir 优先，便于测试注入隔离目录', async (t) => {
    const dir = await makeTempDir('setup-');
    t.after(() => rm(dir, { recursive: true, force: true }));
    const custom = path.join(dir, 'custom-data');
    const runtime = makeRuntime();
    await runtime.setup({
        pluginId: 'setup-probe2',
        dataDir: custom,
        configDir: path.join(dir, 'cfg'),
        meta: {},
        accounts: [],
    });

    assert.equal(runtime.ctx.dataDir, custom);
    assert.equal(runtime.ctx.storage.path, custom);
    assert.equal(runtime.ctx.storage.available, true);

    // 目录已建好，可直接写入
    runtime.ctx.storage.file('state').write({ ok: 1 });
    assert.deepEqual(runtime.ctx.storage.file('state').read(), { ok: 1 });
    assert.equal(existsSync(custom), true);
});

test('显式下发 dataDir: null 表示不要数据目录，不回退到默认路径', async () => {
    const runtime = makeRuntime();
    await runtime.setup({ pluginId: 'setup-probe3', dataDir: null, configDir: null, meta: {}, accounts: [] });

    assert.equal(runtime.ctx.dataDir, null, '显式 null 不应被当成「未下发」');
    assert.equal(runtime.ctx.storage.available, false);
    assert.equal(existsSync(path.join(DATA_DIR, 'setup-probe3')), false, '不该顺手建出真实数据目录');
});

test('模块顶层（import 期间）宿主资源全部就绪，不只是 storage', async (t) => {
    const dir = await makeTempDir('setup-');
    t.after(() => rm(dir, { recursive: true, force: true }));

    const pluginDir = path.join(dir, 'p');
    const paths = {
        dataDir: path.join(dir, 'plugin-data'),
        configDir: path.join(dir, 'plugin-config'),
        tempDir: path.join(dir, 'plugin-temp'),
    };
    mkdirSync(path.join(pluginDir, 'src'), { recursive: true });
    mkdirSync(path.join(pluginDir, 'config'), { recursive: true });
    writeFileSync(path.join(pluginDir, 'config', 'default.yaml'), 'greeting: hi\n', 'utf8');
    const sdkUrl = pathToFileURL(path.resolve('sdk/index.js')).href;
    const seenFile = path.join(dir, 'seen.json');

    // 插件风格：src/ 下的工具模块在顶层就用 pluginContext() 拼各种路径
    writeFileSync(
        path.join(pluginDir, 'src', 'store.js'),
        `
import { writeFileSync } from 'node:fs';
import { pluginContext } from '${sdkUrl}';

const ctx = pluginContext();
writeFileSync(
    ${JSON.stringify(seenFile)},
    JSON.stringify({
        pluginId: ctx.pluginId,
        dataDir: ctx.dataDir,
        configDir: ctx.configDir,
        tempDir: ctx.tempDir,
        pluginDir: ctx.pluginDir,
        metaId: ctx.meta?.id,
        accounts: ctx.accounts().length,
        file: ctx.storage.file('probe').file,
    })
);

export const store = () => pluginContext().storage.file('probe');
`,
        'utf8'
    );
    writeFileSync(
        path.join(pluginDir, 'index.js'),
        `
import { Plugin } from '${sdkUrl}';
import { store } from './src/store.js';

export default class P extends Plugin {
    constructor() {
        super({ title: 'p', configs: [{ source: 'config/default.yaml', target: 'settings.yaml' }] });
    }
    async onLoad() {
        store().write({ greeting: this.configs.get('settings', 'greeting') });
    }
}
`,
        'utf8'
    );

    const runtime = makeRuntime();
    await runtime.load({
        entry: path.join(pluginDir, 'index.js'),
        pluginId: 'setup-top',
        pluginDir,
        ...paths,
        meta: { id: 'setup-top' },
        accounts: [{ id: 'bot-1', online: true }],
    });
    await runtime.setup({});

    const seen = JSON.parse(readFileSync(seenFile, 'utf8'));
    assert.deepEqual(seen, {
        pluginId: 'setup-top',
        dataDir: paths.dataDir,
        configDir: paths.configDir,
        tempDir: paths.tempDir,
        pluginDir,
        metaId: 'setup-top',
        accounts: 1,
        file: path.join(paths.dataDir, 'probe.json'),
    });

    // 配置在 import 之后（实例建好）就构造好了，onLoad 能读到默认值
    assert.deepEqual(JSON.parse(readFileSync(path.join(paths.dataDir, 'probe.json'), 'utf8')), {
        greeting: 'hi',
    });
});

test('没有插件 ID 时退化为纯内存，file() 抛错', async () => {
    const runtime = makeRuntime();
    await runtime.setup({ configDir: null, meta: {}, accounts: [] });

    assert.equal(runtime.ctx.dataDir, null);
    assert.equal(runtime.ctx.storage.available, false);
    assert.throws(() => runtime.ctx.storage.file('x'), /数据目录不可用/);
});
