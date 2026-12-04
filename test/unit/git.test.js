import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { makeTempDir } from '../helpers/temp-dir.js';
import { behind, isRepo, pull, stash, status } from '../../src/shared/git.js';

/** git 调用带上固定身份与配置，避免依赖机器上的全局配置 */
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

/** 造一个带一次提交的仓库 */
async function makeRepo(t, prefix = 'git-') {
    const dir = await makeTempDir(prefix);
    t.after(() => rm(dir, { recursive: true, force: true }));
    git(dir, 'init', '-q', '-b', 'main');
    await writeFile(path.join(dir, 'a.txt'), 'v1');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'first');
    return dir;
}

/**
 * 造「远端 + 本地克隆」一对仓库
 *
 * 本地通过 file:// 远端跟踪上游，无需网络。
 */
async function makePair(t) {
    const base = await makeTempDir('git-pair-');
    t.after(() => rm(base, { recursive: true, force: true }));

    const remote = path.join(base, 'remote');
    const local = path.join(base, 'local');
    await mkdir(remote, { recursive: true });
    git(remote, 'init', '-q', '-b', 'main');
    await writeFile(path.join(remote, 'a.txt'), 'v1');
    git(remote, 'add', '.');
    git(remote, 'commit', '-q', '-m', 'first');

    git(base, 'clone', '-q', remote, local);
    return { remote, local };
}

test('isRepo 只认自身是仓库根的目录', async (t) => {
    const repo = await makeRepo(t);
    assert.equal(await isRepo(repo), true);

    // 子目录属于上层仓库，不能当成独立仓库
    const sub = path.join(repo, 'nested');
    await mkdir(sub, { recursive: true });
    assert.equal(await isRepo(sub), false, '仓库子目录不算独立仓库');

    assert.equal(await isRepo(path.join(repo, 'nope')), false, '不存在的目录');
});

test('isRepo 对大小写与分隔符差异不敏感', async (t) => {
    if (process.platform !== 'win32') return; // 只在 Windows 上有这个问题

    const repo = await makeRepo(t);
    assert.equal(await isRepo(repo.toLowerCase()), true, '盘符/目录小写后仍应认出');
    assert.equal(await isRepo(repo.replace(/\\/g, '/')), true, '正斜杠写法仍应认出');
});

test('status 报告分支、上游与工作区状态', async (t) => {
    const { local } = await makePair(t);

    const clean = await status(local);
    assert.equal(clean.branch, 'main');
    assert.ok(clean.upstream.includes('main'), `上游应指向 main，实际 ${clean.upstream}`);
    assert.equal(clean.clean, true);

    await writeFile(path.join(local, 'a.txt'), 'dirty');
    const dirty = await status(local);
    assert.equal(dirty.clean, false);
    assert.match(dirty.dirty, /a\.txt/);
});

test('工作区有改动时拒绝拉取，不碰用户改动', async (t) => {
    const { remote, local } = await makePair(t);

    // 远端前进一个提交
    await writeFile(path.join(remote, 'b.txt'), 'remote');
    git(remote, 'add', '.');
    git(remote, 'commit', '-q', '-m', 'remote-2');

    // 本地也有未提交改动
    await writeFile(path.join(local, 'a.txt'), 'local-edit');
    const result = await pull(local);

    assert.equal(result.ok, false);
    assert.match(result.reason, /未提交改动/);
    assert.match(result.detail, /a\.txt/);
});

test('没有上游分支时拒绝拉取', async (t) => {
    const repo = await makeRepo(t);
    const result = await pull(repo);

    assert.equal(result.ok, false);
    assert.match(result.reason, /没有配置上游/);
});

test('快进拉取成功并报告提交数', async (t) => {
    const { remote, local } = await makePair(t);

    await writeFile(path.join(remote, 'b.txt'), 'remote');
    git(remote, 'add', '.');
    git(remote, 'commit', '-q', '-m', 'remote-2');

    const result = await pull(local);
    assert.equal(result.ok, true);
    assert.equal(result.changed, true);
    assert.equal(result.commits, 1);
    assert.equal(result.branch, 'main');
    assert.match(result.before, /^[0-9a-f]{7}$/);
    assert.match(result.after, /^[0-9a-f]{7}$/);
    assert.notEqual(result.before, result.after);

    // 回滚要用完整 SHA：短 SHA 在超大仓库可能歧义
    assert.match(result.beforeSha, /^[0-9a-f]{40}$/);
    assert.match(result.afterSha, /^[0-9a-f]{40}$/);
    assert.ok(result.beforeSha.startsWith(result.before), '短 SHA 是完整 SHA 的前缀');
});

test('已是最新时 changed 为 false', async (t) => {
    const { local } = await makePair(t);
    // 让本地确实有跟踪信息
    const result = await pull(local);

    assert.equal(result.ok, true);
    assert.equal(result.changed, false);
    assert.equal(result.commits, 0);
});

test('本地有分叉提交时拒绝自动合并', async (t) => {
    const { remote, local } = await makePair(t);

    // 远端前进
    await writeFile(path.join(remote, 'b.txt'), 'remote');
    git(remote, 'add', '.');
    git(remote, 'commit', '-q', '-m', 'remote-2');

    // 本地也提交一个（已提交，工作区是干净的）
    await writeFile(path.join(local, 'c.txt'), 'local');
    git(local, 'add', '.');
    git(local, 'commit', '-q', '-m', 'local-2');

    const result = await pull(local);
    assert.equal(result.ok, false);
    assert.match(result.reason, /分叉/, `实际原因：${result.reason}`);

    // 本地提交必须还在：pull 不能变成 merge 或 reset
    assert.match(git(local, 'log', '-1', '--format=%s'), /local-2/);
});

test('目录不存在时给出明确原因', async () => {
    const result = await pull(path.join('d:/', 'definitely', 'not', 'here'));
    assert.equal(result.ok, false);
    assert.match(result.reason, /目录不存在/);
});

test('stash 把已跟踪与未跟踪改动都备份，工作区变干净', async (t) => {
    const { local } = await makePair(t);

    await writeFile(path.join(local, 'a.txt'), 'modified');
    await writeFile(path.join(local, 'new.txt'), 'untracked');

    const result = await stash(local);
    assert.equal(result.ok, true);
    assert.equal(result.created, true);

    // 工作区回到干净状态，拉取前置检查能通过
    const info = await status(local);
    assert.equal(info.clean, true, `仍有改动：${info.dirty}`);
    assert.equal(existsSync(path.join(local, 'new.txt')), false, '未跟踪文件也应被收走');

    // 改动在 stash 里找得到
    assert.match(git(local, 'stash', 'list'), /update force 前自动备份/);
});

test('stash 在干净工作区不创建条目', async (t) => {
    const { local } = await makePair(t);

    const result = await stash(local);
    assert.equal(result.ok, true);
    assert.equal(result.created, false, '本来就没改动，不该凭空造一条 stash');
    assert.equal(git(local, 'stash', 'list'), '');
});

test('behind 报告落后数量且不改工作区', async (t) => {
    const { remote, local } = await makePair(t);

    await writeFile(path.join(remote, 'b.txt'), 'remote-2');
    git(remote, 'add', '.');
    git(remote, 'commit', '-q', '-m', 'remote-2');
    await writeFile(path.join(remote, 'c.txt'), 'remote-3');
    git(remote, 'add', '.');
    git(remote, 'commit', '-q', '-m', 'remote-3');

    const result = await behind(local);
    assert.equal(result.ok, true);
    assert.equal(result.changed, true);
    assert.equal(result.commits, 2);
    assert.equal(result.branch, 'main');
    assert.match(result.head, /^[0-9a-f]{40}$/);

    // 只 fetch：工作区仍是旧的
    assert.equal(git(local, 'rev-parse', 'HEAD'), result.head, 'HEAD 未前进');
    assert.equal(existsSync(path.join(local, 'b.txt')), false, '远端新增的文件不应出现在本地');
});

test('behind 在工作区脏时仍能探测（与 pull 不同）', async (t) => {
    const { local } = await makePair(t);
    await writeFile(path.join(local, 'a.txt'), 'dirty');

    // pull 会因脏工作区拒绝，但 force 模式需要在 stash 之前先问「有没有更新」
    const pulled = await pull(local);
    assert.equal(pulled.ok, false);
    assert.match(pulled.reason, /未提交改动/);

    const result = await behind(local);
    assert.equal(result.ok, true, `实际：${JSON.stringify(result)}`);
    assert.equal(result.changed, false);
});

test('behind 已最新时 changed 为 false', async (t) => {
    const { local } = await makePair(t);
    const result = await behind(local);

    assert.equal(result.ok, true);
    assert.equal(result.changed, false);
    assert.equal(result.commits, 0);
});

test('behind 在无上游分支时报告原因', async (t) => {
    const repo = await makeRepo(t);
    const result = await behind(repo);

    assert.equal(result.ok, false);
    assert.match(result.reason, /没有配置上游/);
});
