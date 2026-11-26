import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { makeTempDir } from '../helpers/temp-dir.js';
import { Instance } from '../../src/shared/instance.js';
import { ROOT } from '../../src/shared/paths.js';
import { logger } from '../../src/shared/logger/logger.js';

test.before(() => logger.use({ write: () => {} }));

/** 造一个还在跑的假进程，用于验证「发现旧实例」分支 */
function spawnSleeper() {
    return spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
}

/** 等进程真正起来，避免 PID 尚未可探测 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

/** 读登记表（新格式是数组） */
function readPids(file) {
    return JSON.parse(readFileSync(file, 'utf8'))[0].pid;
}

test('无旧实例时只登记自己', async (t) => {
    const dir = await makeTempDir('lock-');
    const lock = new Instance(path.join(dir, 'xiaobot.pid'));
    t.after(() => lock.release());

    const result = await lock.acquire();
    assert.deepEqual(result.killed, [], '没有旧实例时不应终止任何进程');

    const saved = JSON.parse(readFileSync(lock.file, 'utf8'));
    assert.ok(Array.isArray(saved), '登记表是数组，便于记录多个实例');
    assert.equal(saved.length, 1);
    assert.equal(saved[0].pid, process.pid);
    assert.equal(saved[0].root, ROOT, '记录项目根，用于区分不同项目');
    assert.ok(saved[0].startedAt);
});

test('PID 文件损坏时直接接管', async (t) => {
    const dir = await makeTempDir('lock-');
    const file = path.join(dir, 'xiaobot.pid');
    writeFileSync(file, 'not-json');
    const lock = new Instance(file);
    t.after(() => lock.release());

    const result = await lock.acquire();
    assert.deepEqual(result.killed, []);
    assert.equal(readPids(file), process.pid, '应覆盖成自己的 PID');
});

test('PID 属于其他项目时不误杀', async (t) => {
    const dir = await makeTempDir('lock-');
    const file = path.join(dir, 'xiaobot.pid');
    const sleeper = spawnSleeper();
    t.after(() => sleeper.kill());
    await settle();
    writeFileSync(file, JSON.stringify([{ pid: sleeper.pid, root: '/some/other/project' }]));

    const lock = new Instance(file);
    t.after(() => lock.release());
    const result = await lock.acquire();

    assert.deepEqual(result.killed, [], 'root 不同不能当成自己的旧实例');
    assert.equal(sleeper.exitCode, null, '该进程应仍然存活');
});

test('PID 已不存在时直接接管', async (t) => {
    const dir = await makeTempDir('lock-');
    const file = path.join(dir, 'xiaobot.pid');
    writeFileSync(file, JSON.stringify([{ pid: 999_999_999, root: ROOT }]));

    const lock = new Instance(file);
    t.after(() => lock.release());
    const result = await lock.acquire();
    assert.deepEqual(result.killed, []);
});

test('缺少 root 字段的条目不会被误当成本项目', async (t) => {
    const dir = await makeTempDir('lock-');
    const file = path.join(dir, 'xiaobot.pid');
    const sleeper = spawnSleeper();
    t.after(() => {
        if (sleeper.exitCode === null) sleeper.kill();
    });
    await settle();

    // 空 root 若被 path.resolve('') 解析成 cwd，就会在项目根下判成「自己人」
    writeFileSync(file, JSON.stringify([{ pid: sleeper.pid, root: '' }]));

    const lock = new Instance(file);
    t.after(() => lock.release());
    const result = await lock.acquire();

    assert.deepEqual(result.killed, [], 'root 为空不能当成自己的旧实例');
    assert.equal(sleeper.exitCode, null, '该进程必须仍然存活（绝不误杀）');
});

test('列表里的多个旧实例会被全部终止', async (t) => {
    const dir = await makeTempDir('lock-');
    const file = path.join(dir, 'xiaobot.pid');
    const first = spawnSleeper();
    const second = spawnSleeper();
    t.after(() => {
        if (first.exitCode === null) first.kill();
        if (second.exitCode === null) second.kill();
    });
    await settle();
    writeFileSync(
        file,
        JSON.stringify([
            { pid: first.pid, root: ROOT },
            { pid: second.pid, root: ROOT },
        ])
    );

    const lock = new Instance(file);
    t.after(() => lock.release());
    const result = await lock.acquire({ timeoutMs: 5000 });

    assert.deepEqual(result.killed.sort(), [first.pid, second.pid].sort(), '两个旧实例都应被终止');

    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.notEqual(first.exitCode, null, '第一个旧进程应已退出');
    assert.notEqual(second.exitCode, null, '第二个旧进程应已退出');
});

test('混合列表只杀本项目且存活的', async (t) => {
    const dir = await makeTempDir('lock-');
    const file = path.join(dir, 'xiaobot.pid');
    const mine = spawnSleeper();
    const other = spawnSleeper();
    t.after(() => {
        if (mine.exitCode === null) mine.kill();
        if (other.exitCode === null) other.kill();
    });
    await settle();
    writeFileSync(
        file,
        JSON.stringify([
            { pid: mine.pid, root: ROOT },
            { pid: other.pid, root: '/other/project' },
            { pid: 999_999_999, root: ROOT },
        ])
    );

    const lock = new Instance(file);
    t.after(() => lock.release());
    const result = await lock.acquire({ timeoutMs: 5000 });

    assert.deepEqual(result.killed, [mine.pid], '只终止本项目且存活的 PID');
    assert.equal(other.exitCode, null, '其他项目的进程不该被动');
});

test('enabled: false 时不写不读', async () => {
    const dir = await makeTempDir('lock-');
    const file = path.join(dir, 'xiaobot.pid');
    const lock = new Instance(file);

    const result = await lock.acquire({ enabled: false });
    assert.deepEqual(result.killed, []);
    assert.equal(existsSync(file), false, '禁用时不应留下 PID 文件');
});

test('release 只删自己写的文件', async () => {
    const dir = await makeTempDir('lock-');
    const file = path.join(dir, 'xiaobot.pid');
    const lock = new Instance(file);
    await lock.acquire();

    // 模拟被别的进程接管：文件里已经不是自己的 PID
    writeFileSync(file, JSON.stringify([{ pid: 12345, root: ROOT }]));
    lock.release();
    assert.equal(existsSync(file), true, '不是自己写的就不删');
});

test('锁文件在临界区结束后清理', async () => {
    const dir = await makeTempDir('lock-');
    const file = path.join(dir, 'xiaobot.pid');
    const lock = new Instance(file);
    await lock.acquire();
    try {
        assert.equal(existsSync(`${file}.lock`), false, 'acquire 结束应释放锁文件');
    } finally {
        lock.release();
    }
});

test('并发 acquire 只有一个能存活到最后', async (t) => {
    const dir = await makeTempDir('lock-');
    const file = path.join(dir, 'xiaobot.pid');
    const a = new Instance(file);
    const b = new Instance(file);
    t.after(() => {
        a.release();
        b.release();
    });

    // 同一个进程里两次 acquire：第二个会看到第一个登记的 PID（即自己），
    // 因为排除自身，所以两个都不会杀对方 —— 这里只验证不抛错、列表仍是单条
    const [ra, rb] = await Promise.all([a.acquire(), b.acquire()]);
    assert.equal(Array.isArray(ra.killed), true);
    assert.equal(Array.isArray(rb.killed), true);
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(saved.length, 1, '登记表里始终只有一个自己');
});
