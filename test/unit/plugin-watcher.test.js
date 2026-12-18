import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { PluginWatcher, isPluginLayoutChange } from '../../src/core/plugin/watcher.js';
import { makeTempDir } from '../helpers/temp-dir.js';
import { waitFor } from '../helpers/adapter-harness.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('isPluginLayoutChange 只认顶层目录增删与 package.json 变动', () => {
    const cases = [
        ['rename', 'plug', true],
        ['change', 'plug', false],
        ['rename', 'plug/package.json', true],
        ['change', 'plug\\package.json', true],
        ['rename', 'plug/src/index.js', false],
        ['change', 'plug\\src\\index.js', false],
        ['change', 'plug/node_modules/qrcode/index.js', false],
        ['rename', 'node_modules/qrcode', false],
        ['change', '.git/index', false],
        ['change', null, true],
        ['rename', undefined, true],
    ];
    for (const [eventType, filename, expected] of cases) {
        assert.equal(isPluginLayoutChange(eventType, filename), expected, `${eventType} ${String(filename)}`);
    }
});

test('新增顶层插件目录合并为一次重扫', async (t) => {
    const dir = await makeTempDir('watch-add-');
    t.after(() => rm(dir, { recursive: true, force: true }));

    let scans = 0;
    const watcher = new PluginWatcher({
        dirs: [dir],
        intervalMs: 500,
        debounceMs: 50,
        onRescan: () => {
            scans += 1;
        },
    }).start();
    t.after(() => watcher.stop());

    await sleep(50);
    await mkdir(path.join(dir, 'plug-a', 'src'), { recursive: true });

    await waitFor(() => scans >= 1, { timeout: 3000, message: '应触发重扫' });
    await sleep(150);
    assert.equal(scans, 1, '同一窗口内的连续事件应合并为一次');
});

test('插件内部文件变动不触发重扫', async (t) => {
    const dir = await makeTempDir('watch-inner-');
    t.after(() => rm(dir, { recursive: true, force: true }));
    await mkdir(path.join(dir, 'plug-a', 'src'), { recursive: true });

    let scans = 0;
    const watcher = new PluginWatcher({
        dirs: [dir],
        intervalMs: 100,
        debounceMs: 20,
        onRescan: () => {
            scans += 1;
        },
    }).start();
    t.after(() => watcher.stop());

    await sleep(50);
    await writeFile(path.join(dir, 'plug-a', 'src', 'index.js'), '// changed');
    await writeFile(path.join(dir, 'plug-a', 'src', 'other.js'), '// new');
    await sleep(300);
    assert.equal(scans, 0, '插件内部写入不应触发重扫');
});

test('两次重扫至少间隔 intervalMs', async (t) => {
    const dir = await makeTempDir('watch-throttle-');
    t.after(() => rm(dir, { recursive: true, force: true }));

    const scansAt = [];
    const watcher = new PluginWatcher({
        dirs: [dir],
        intervalMs: 300,
        debounceMs: 20,
        onRescan: () => {
            scansAt.push(Date.now());
        },
    }).start();
    t.after(() => watcher.stop());

    await sleep(50);
    await mkdir(path.join(dir, 'plug-a'));
    await waitFor(() => scansAt.length >= 1, { timeout: 3000, message: '首次变动应触发重扫' });

    await mkdir(path.join(dir, 'plug-b'));
    await sleep(100);
    assert.equal(scansAt.length, 1, '间隔内的变动应被推迟');

    await waitFor(() => scansAt.length >= 2, { timeout: 3000, message: '间隔期满后应补扫' });
    const gap = scansAt[1] - scansAt[0];
    assert.ok(gap >= 200, `两次扫描间隔应接近 intervalMs（300ms），实际 ${gap}ms`);
});

test('扫描在途时的变动在本轮结束后补扫', async (t) => {
    const dir = await makeTempDir('watch-inflight-');
    t.after(() => rm(dir, { recursive: true, force: true }));

    let releaseFirst = null;
    let scans = 0;
    const watcher = new PluginWatcher({
        dirs: [dir],
        intervalMs: 150,
        debounceMs: 20,
        onRescan: () => {
            scans += 1;
            if (scans === 1) {
                return new Promise((resolve) => {
                    releaseFirst = resolve;
                });
            }
        },
    }).start();
    t.after(() => watcher.stop());

    await sleep(50);
    await mkdir(path.join(dir, 'plug-a'));
    await waitFor(() => scans === 1, { timeout: 3000, message: '首次变动应触发重扫' });

    // 扫描还没结束时又来一次变动
    await mkdir(path.join(dir, 'plug-b'));
    await sleep(80);
    assert.equal(scans, 1, '在途期间不应并发重扫');

    releaseFirst();
    await waitFor(() => scans === 2, { timeout: 3000, message: '本轮结束后应补扫一次' });
});

test('stop 关闭监听并取消待执行的重扫', async (t) => {
    const dir = await makeTempDir('watch-stop-');
    t.after(() => rm(dir, { recursive: true, force: true }));

    let scans = 0;
    const watcher = new PluginWatcher({
        dirs: [dir],
        intervalMs: 100,
        debounceMs: 200,
        onRescan: () => {
            scans += 1;
        },
    }).start();

    await sleep(50);
    await mkdir(path.join(dir, 'plug-a'));
    await sleep(50);
    watcher.stop();

    await sleep(400);
    await mkdir(path.join(dir, 'plug-b'));
    await sleep(300);
    assert.equal(scans, 0, '停止后不再重扫');
});
