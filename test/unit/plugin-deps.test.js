import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { installNewDeps, installDeps } from '../../src/shared/deps.js';
import { logger } from '../../src/shared/logger/logger.js';
import { makeTempDir } from '../helpers/temp-dir.js';

/** 接管日志写入端，返回收集到的行 */
function captureLogs(t) {
    const lines = [];
    logger.use({ write: (level, message) => lines.push({ level, message }) });
    t.after(() => logger.use({ write: () => {} }));
    return lines;
}

test('无新增插件时不触发安装', async () => {
    const calls = [];
    await installNewDeps([], async (dir) => {
        calls.push(dir);
        return { ok: true };
    });
    assert.equal(calls.length, 0);
});

test('新增插件逐个安装依赖，成功记安装完成日志', async (t) => {
    const lines = captureLogs(t);
    const calls = [];
    await installNewDeps(
        [
            { id: 'alpha', dir: '/x/alpha' },
            { id: 'beta', dir: '/x/beta' },
        ],
        async (dir) => {
            calls.push(dir);
            return { ok: true };
        }
    );

    assert.deepEqual(calls, ['/x/alpha', '/x/beta']);
    const done = lines.filter((line) => line.level === 'info' && line.message.includes('依赖安装完成'));
    assert.equal(done.length, 2);
});

test('无运行时依赖（skipped）不记安装完成日志', async (t) => {
    const lines = captureLogs(t);
    await installNewDeps([{ id: 'alpha', dir: '/x/alpha' }], async () => ({ ok: true, skipped: true }));

    assert.equal(
        lines.some((line) => line.message.includes('依赖安装完成')),
        false
    );
});

test('安装超时或失败只记错误日志，不抛异常', async (t) => {
    const lines = captureLogs(t);

    await installNewDeps([{ id: 'slow', dir: '/x/slow' }], async () => ({
        ok: false,
        timeout: true,
        reason: '依赖安装超时',
        detail: '300s 内未完成',
    }));
    assert.ok(
        lines.some((line) => line.level === 'error' && line.message.includes('依赖安装超时')),
        '超时应单独记日志'
    );

    await installNewDeps([{ id: 'bad', dir: '/x/bad' }], async () => ({
        ok: false,
        reason: '依赖安装失败',
        detail: 'ERR_PNPM_FETCH_404',
    }));
    assert.ok(
        lines.some((line) => line.level === 'error' && line.message.includes('依赖安装失败')),
        '失败应记日志'
    );
});

test('installDeps：无运行时依赖直接跳过，不启动 pnpm', async (t) => {
    const dir = await makeTempDir('deps-skip-');
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'no-deps', version: '1.0.0' }));

    const result = await installDeps(dir);

    assert.deepEqual(result, { ok: true, skipped: true });
});

test('installDeps：超时返回 timeout 字段', async (t) => {
    const dir = await makeTempDir('deps-timeout-');
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(
        path.join(dir, 'package.json'),
        JSON.stringify({ name: 'with-deps', version: '1.0.0', dependencies: { leftpad: '1.0.0' } })
    );

    const result = await installDeps(dir, { timeoutMs: 1 });

    assert.equal(result.ok, false);
    assert.equal(result.timeout, true);
    assert.match(result.reason, /超时/);
});
