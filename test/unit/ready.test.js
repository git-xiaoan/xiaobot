import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { clearReady, markReady, readReady, READY_FILE } from '../../src/shared/ready.js';

/** 备份运行实例可能写下的标记，跑完恢复，避免影响正在跑的框架 */
let backup = null;

test.before(() => {
    backup = existsSync(READY_FILE) ? readFileSync(READY_FILE) : null;
});

test.after(() => {
    clearReady();
    if (backup) writeFileSync(READY_FILE, backup);
});

test('markReady 写入时间戳与 PID，readReady 能读回', () => {
    const before = Date.now();
    markReady({ version: '1.0.0' });

    const ready = readReady();
    assert.ok(ready, '应能读回');
    assert.equal(ready.pid, process.pid);
    assert.equal(ready.version, '1.0.0');
    assert.ok(ready.at >= before, '时间戳应是本次写入');
});

test('标记损坏时返回 null 而不是抛错', () => {
    writeFileSync(READY_FILE, 'not json');
    assert.equal(readReady(), null);
});

test('缺少 at 字段视为无效', () => {
    writeFileSync(READY_FILE, JSON.stringify({ pid: 1234 }));
    assert.equal(readReady(), null);
});

test('clearReady 后读不到标记', () => {
    markReady();
    clearReady();
    assert.equal(readReady(), null);
    assert.equal(existsSync(READY_FILE), false);
});

test('两次写入的时间戳单调递增，可用于判定「新进程已起来」', async () => {
    markReady();
    const first = readReady().at;
    await new Promise((resolve) => setTimeout(resolve, 20));
    markReady();
    const second = readReady().at;
    assert.ok(second > first);
});

test('clearReady 对不存在的文件不报错', () => {
    rmSync(READY_FILE, { force: true });
    assert.doesNotThrow(() => clearReady());
});
