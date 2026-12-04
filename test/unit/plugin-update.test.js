/**
 * 插件强制更新
 *
 * `pullPlugins({ force })` 先探测远端再决定要不要 stash，
 * 避免「没有更新却把用户改动收进 stash」。用真实 git 仓库覆盖两条分支。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { makeTempDir } from '../helpers/temp-dir.js';
import { pullPlugins } from '../../src/core/plugin/update.js';

/** git 调用带固定身份，避免依赖机器全局配置 */
function git(dir, ...args) {
    return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], {
        cwd: dir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'test',
            GIT_AUTHOR_EMAIL: 'test@example.com',
            GIT_COMMITTER_NAME: 'test',
            GIT_COMMITTER_EMAIL: 'test@example.com',
        },
    }).trim();
}

/** 造「远端 + 本地克隆」，返回可作为插件目录的本地路径 */
async function makePluginRepo(t, { remoteAhead = true } = {}) {
    const base = await makeTempDir('plug-upd-');
    t.after(() => rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

    const remote = path.join(base, 'remote');
    const local = path.join(base, 'local');
    await mkdir(remote, { recursive: true });
    git(remote, 'init', '-q', '-b', 'main');
    await writeFile(path.join(remote, 'a.txt'), 'v1');
    git(remote, 'add', '.');
    git(remote, 'commit', '-q', '-m', 'v1');
    git(base, 'clone', '-q', remote, local);

    if (remoteAhead) {
        await writeFile(path.join(remote, 'b.txt'), 'remote-2');
        git(remote, 'add', '.');
        git(remote, 'commit', '-q', '-m', 'remote-2');
    }
    return { local };
}

test('强制更新：真有提交时备份本地改动再拉取', async (t) => {
    const { local } = await makePluginRepo(t);
    await writeFile(path.join(local, 'a.txt'), 'local-edit');

    const result = await pullPlugins([{ id: 'a', dir: local }], { force: true });

    assert.equal(result.failed.length, 0, `不应失败：${JSON.stringify(result.failed)}`);
    assert.equal(result.updated[0].changed, true);
    assert.equal(result.updated[0].stashed, true, '有改动就该备份');
    // 真拉到了远端提交
    assert.equal(existsSync(path.join(local, 'b.txt')), true);
    assert.match(git(local, 'stash', 'list'), /强制更新前自动备份/);
});

test('强制更新：没有新提交时不动工作区', async (t) => {
    const { local } = await makePluginRepo(t, { remoteAhead: false });
    await writeFile(path.join(local, 'a.txt'), 'local-edit');

    const result = await pullPlugins([{ id: 'a', dir: local }], { force: true });

    assert.equal(result.updated[0].changed, false);
    assert.equal(result.updated[0].stashed, false, '没更新就不该 stash');
    assert.equal(git(local, 'stash', 'list'), '', '不应产生 stash 条目');
    assert.equal(git(local, 'status', '--porcelain'), 'M a.txt', '本地改动原样留在工作区');
});

test('非独立仓库在强制模式下仍归为跳过', async (t) => {
    const base = await makeTempDir('plug-skip-');
    t.after(() => rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
    const sub = path.join(base, 'nested');
    await mkdir(sub, { recursive: true });

    const result = await pullPlugins([{ id: 'a', dir: sub }], { force: true });

    assert.equal(result.skipped.length, 1, `应归为跳过：${JSON.stringify(result)}`);
    assert.equal(result.failed.length, 0);
});
