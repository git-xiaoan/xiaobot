/**
 * 插件输出的接管
 *
 * 插件（或其依赖库）的输出有三个来源，框架要把它们统一成「带时间与级别」的日志：
 *
 * | 来源 | 在哪一层拦下 | 级别 |
 * | --- | --- | --- |
 * | `this.logger.info(...)` | 插件日志器 → postMessage | 调用方指定 |
 * | `console.log` / `console.error` | worker 侧重定向 console | log→info、error→error |
 * | `process.stdout.write` / `stderr` | host 侧捕获子线程流 | stdout→info、stderr→error |
 *
 * 前两者能保住精确级别；裸写是文本流，只能按流给一个默认级别。
 * 归属只补在「框架不知道内容是谁写的」那两路上（console、裸写）；
 * 插件日志器写什么就是什么 —— 归属是内容的一部分，插件自己标。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { makePluginTempDir } from '../helpers/temp-dir.js';
import { removePluginData, removePluginStorage, readPluginStorage } from '../helpers/plugin-data.js';
import { PluginManager } from '../../src/core/plugin/manager.js';
import { EventBus } from '../../src/event/bus.js';
import { AccountManager } from '../../src/core/account/manager.js';
import { logger } from '../../src/shared/logger/logger.js';
import { waitFor } from '../helpers/adapter-harness.js';

const PLUGIN_ID = 'log-capture-fixture';

// 插件数据目录与存储都是硬编码常量，跑前跑后都清掉自己那一份
test.before(() => removePluginStorage(PLUGIN_ID));
test.after(async () => {
    await removePluginData(PLUGIN_ID);
    await removePluginStorage(PLUGIN_ID);
});

/** 插件源码：四种输出各打一条，然后留个标记 */
const PLUGIN_SOURCE = `
import { Plugin } from 'xiaobot/sdk';

export default class LogFixture extends Plugin {
    constructor() {
        super({ title: 'log-fixture' });
    }

    async onStart() {
        this.logger.info('via-plugin-logger');
        console.log('via-console-log');
        console.error('via-console-error');
        process.stdout.write('via-stdout-write\\n');
        process.stderr.write('via-stderr-write\\n');
        this.ctx.storage.file('state').update((s) => ({ ...s, done: true }));
    }
}
`;

/**
 * 建一个只加载本插件的环境
 * @param {(level: string, message: string) => void} write 接管宿主日志写入端
 */
async function makeEnvironment(write) {
    const dir = await makePluginTempDir('log-capture-'); // 插件包需解析 xiaobot/sdk
    const pluginDir = path.join(dir, PLUGIN_ID);
    await mkdir(path.join(pluginDir, 'src'), { recursive: true });
    await writeFile(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({ name: PLUGIN_ID, version: '1.0.0', type: 'module', main: 'src/index.js' })
    );
    await writeFile(path.join(pluginDir, 'src/index.js'), PLUGIN_SOURCE);

    logger.use({ write });

    const manager = new PluginManager({
        dirs: [dir],
        logger: null,
        eventBus: new EventBus(),
        dispatcher: { call: async () => ({ status: 'ok', retcode: 0, data: {}, message: '' }) },
        accounts: new AccountManager(),
        policy: { defaults: { enabled: true }, plugins: {} },
        retry: { attempts: 0 },
    });

    return { dir, manager };
}

test('插件日志、console 与裸写都被框架接管成带级别的日志', async (t) => {
    /** @type {Array<{ level: string, message: string }>} */
    const lines = [];
    const { dir, manager } = await makeEnvironment((level, message) => lines.push({ level, message }));
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
        logger.use({ write: () => {} });
    });

    await manager.discover();
    await manager.enable(PLUGIN_ID);

    // 等插件把四类输出都发出来（storage 标记在最后一行之后写）
    await waitFor(() => readPluginStorage(PLUGIN_ID).done === true, {
        timeout: 5000,
        message: '插件未完成输出',
    });
    // 裸写与 print 是异步流，多等一拍让它们落地
    await new Promise((resolve) => setTimeout(resolve, 200));

    const text = lines.map((line) => line.message);
    const levelOf = (needle) => lines.find((line) => line.message.includes(needle))?.level;

    assert.ok(
        text.some((line) => line.includes('via-plugin-logger')),
        `缺插件日志器输出，实际：${text.join(' | ')}`
    );
    assert.ok(
        text.some((line) => line.includes('via-console-log')),
        '缺 console.log 输出'
    );
    assert.ok(
        text.some((line) => line.includes('via-console-error')),
        '缺 console.error 输出'
    );
    assert.ok(
        text.some((line) => line.includes('via-stdout-write')),
        '缺 process.stdout.write 输出'
    );
    assert.ok(
        text.some((line) => line.includes('via-stderr-write')),
        '缺 process.stderr.write 输出'
    );

    // 级别：能识别具体级别的通路保住了级别，裸写只能按流给默认值
    assert.equal(levelOf('via-plugin-logger'), 'info');
    assert.equal(levelOf('via-console-log'), 'info', 'console.log 按 info');
    assert.equal(levelOf('via-console-error'), 'error', 'console.error 按 error');
    assert.equal(levelOf('via-stdout-write'), 'info', 'stdout 裸写按 info');
    assert.equal(levelOf('via-stderr-write'), 'error', 'stderr 裸写按 error');
});

test('同一行不会被拆成两条，也不会有多余空行', async (t) => {
    /** @type {Array<{ level: string, message: string }>} */
    const lines = [];
    const { dir, manager } = await makeEnvironment((level, message) => lines.push({ level, message }));
    t.after(async () => {
        await manager.shutdown();
        await rm(dir, { recursive: true, force: true });
        logger.use({ write: () => {} });
    });

    await manager.discover();
    await manager.enable(PLUGIN_ID);

    await waitFor(() => readPluginStorage(PLUGIN_ID).done === true, { timeout: 5000 });
    await new Promise((resolve) => setTimeout(resolve, 200));

    // 每条标记只应出现一次（拆行会变成两条，重复会变成两次）
    const text = lines.map((line) => line.message);
    for (const tag of [
        'via-plugin-logger',
        'via-console-log',
        'via-console-error',
        'via-stdout-write',
        'via-stderr-write',
    ]) {
        const hits = text.filter((message) => message.includes(tag));
        assert.equal(hits.length, 1, `${tag} 应恰好出现一次，实际 ${hits.length} 次：${text.join(' | ')}`);
    }
    assert.equal(lines.filter((line) => !line.message.trim()).length, 0, '不应出现空行');

    // 归属：插件日志器写什么就是什么；console 与裸写这两路框架不知道内容是谁写的，
    // 由框架补插件 ID，否则多插件时分不清是谁写的
    const lineOf = (needle) => text.find((message) => message.includes(needle));
    assert.equal(lineOf('via-plugin-logger'), 'via-plugin-logger', '插件日志器内容应原样落地');
    for (const tag of ['via-console-log', 'via-console-error', 'via-stdout-write', 'via-stderr-write']) {
        assert.ok(lineOf(tag).startsWith(PLUGIN_ID), `缺插件归属前缀：${lineOf(tag)}`);
    }
});
