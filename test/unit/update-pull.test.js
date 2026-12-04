/**
 * `pullFrame` 的强制更新分支
 *
 * 只测「拉取之前就决定不拉」的路径：`pullFrame` 内部直接调 `pull(ROOT)`，
 * 真拉取需要真实仓库，由 `git.test.js` 与 `update-helper.test.js` 覆盖。
 * 这里注入 `probe` / `backup`，验证「没更新就不该动用户改动」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { pullFrame } from '../../src/core/update.js';
import { TEMP_DIR } from '../../src/shared/paths.js';

const STATE_FILE = path.join(TEMP_DIR, 'update-state.json');

/** 备份并恢复真实状态文件，避免污染开发环境 */
async function withCleanState(fn) {
    const existed = existsSync(STATE_FILE);
    const backup = existed ? readFileSync(STATE_FILE, 'utf8') : null;
    try {
        rmSync(STATE_FILE, { force: true });
        return await fn();
    } finally {
        if (backup !== null) writeFileSync(STATE_FILE, backup);
        else rmSync(STATE_FILE, { force: true });
    }
}

test('强制更新：远端没有新提交时不备份也不拉取', async () => {
    await withCleanState(async () => {
        let backups = 0;
        const result = await pullFrame({
            force: true,
            probe: async () => ({ ok: true, changed: false, commits: 0, branch: 'main', head: 'sha' }),
            backup: async () => {
                backups += 1;
                return { ok: true, created: true };
            },
        });

        assert.equal(backups, 0, '没更新就不该挪走工作区改动');
        assert.equal(result.ok, true);
        assert.equal(result.changed, false);
        assert.equal(result.stashed, false);
        assert.equal(result.summary, '已是最新（main）');
    });
});

test('强制更新：探测失败时直接回报原因，不备份', async () => {
    await withCleanState(async () => {
        let backups = 0;
        const result = await pullFrame({
            force: true,
            probe: async () => ({ ok: false, reason: '网络不可达', detail: 'Could not resolve host' }),
            backup: async () => {
                backups += 1;
                return { ok: true, created: true };
            },
        });

        assert.equal(backups, 0);
        assert.equal(result.ok, false);
        assert.match(result.summary, /^更新失败：网络不可达/);
    });
});

test('强制更新：有更新但备份失败时不再拉取', async () => {
    await withCleanState(async () => {
        const result = await pullFrame({
            force: true,
            probe: async () => ({ ok: true, changed: true, commits: 3, branch: 'main', head: 'sha' }),
            backup: async () => ({ ok: false, reason: '另一个 git 进程正在操作该仓库', detail: 'index.lock' }),
        });

        assert.equal(result.ok, false);
        assert.match(result.summary, /更新失败：另一个 git 进程正在操作该仓库/);
        assert.equal(result.stashed, undefined, '备份都没成，不能声称有备份');
    });
});
