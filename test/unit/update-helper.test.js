import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempDir } from '../helpers/temp-dir.js';

const HELPER = fileURLToPath(new URL('../../scripts/update.js', import.meta.url));

/** git 调用带固定身份，避免依赖机器全局配置 */
function git(dir, ...args) {
    return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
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

/**
 * 假框架：写就绪标记后短暂存活
 *
 * 不设长寿命：它写就绪标记的瞬间助手就已经判定了，活久了只会拖住测试进程。
 */
function fakeIndex(label) {
    return `import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('temp', { recursive: true });
writeFileSync('temp/ready', JSON.stringify({ at: Date.now(), pid: process.pid, label: '${label}' }));
setTimeout(() => {}, 1_200);
`;
}

/**
 * 造沙盒：一个「远端 + 本地克隆」，本地含 index.js
 *
 * 本地先提交 v1，远端再提交一次 v2，于是本地落后一个提交、可以直接快进。
 */
async function sandbox(t, { remoteAhead = true } = {}) {
    const base = await makeTempDir('upd-');
    await cleanupDir(base, t);

    const remote = path.join(base, 'remote');
    const local = path.join(base, 'local');
    await mkdir(remote, { recursive: true });
    git(remote, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(remote, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(path.join(remote, 'index.js'), fakeIndex('v1'));
    git(remote, 'add', '.');
    git(remote, 'commit', '-q', '-m', 'v1');

    git(base, 'clone', '-q', remote, local);
    // 仓库级关掉 autocrlf：否则 checkout 会把 LF 换成 CRLF，helper 的 status 会认为工作区脏
    git(local, 'config', 'core.autocrlf', 'false');
    git(local, 'reset', '-q', '--hard', 'HEAD');

    if (remoteAhead) {
        writeFileSync(path.join(remote, 'index.js'), fakeIndex('v2'));
        git(remote, 'add', '.');
        git(remote, 'commit', '-q', '-m', 'v2');
    }

    const prev = git(local, 'rev-parse', 'HEAD');
    return { base, remote, local, prev };
}

/** 跑助手，等它自己退出 */
function runHelper(args) {
    return new Promise((resolve) => {
        execFile(process.execPath, [HELPER, ...args], { timeout: 120_000 }, (error, stdout, stderr) => {
            resolve({ code: error?.code ?? 0, stdout: String(stdout), stderr: String(stderr) });
        });
    });
}

/** 读助手写的日志 */
function readLog(root) {
    const file = path.join(root, 'data', 'logs', 'update.log');
    return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

/** 读状态文件 */
function readState(root) {
    const file = path.join(root, 'temp', 'update-state.json');
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}

/** 杀掉助手拉起的进程（沙盒里的假框架不会自己退出） */
function killReadyPid(root) {
    const file = path.join(root, 'temp', 'ready');
    if (!existsSync(file)) return;
    try {
        const data = JSON.parse(readFileSync(file, 'utf8'));
        if (data?.pid) process.kill(data.pid);
    } catch {
        // 已退出或不可解析
    }
}

/** 等假框架写出就绪标记（spawn 是异步的，助手未必等它） */
async function waitFile(file, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (existsSync(file)) return true;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
}

/** Windows 上刚被 kill 的进程可能仍持有目录，清理要重试 */
async function cleanupDir(dir, t) {
    await delayQuiet();
    t.after(async () => {
        await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });
}

const delayQuiet = () => new Promise((resolve) => setTimeout(resolve, 300));

test('拉起新进程并确认就绪，把提交数写进播报记录', async (t) => {
    const { local, prev } = await sandbox(t, { remoteAhead: false });
    t.after(() => killReadyPid(local));

    const result = await runHelper([
        '--root',
        local,
        '--prev',
        prev,
        '--mode',
        'proc',
        '--target',
        '0',
        '--commits',
        '3',
    ]);
    assert.equal(result.code, 0, '助手应正常退出');

    const state = readState(local);
    assert.equal(state.result, 'ok');
    assert.equal(state.prev, prev);
    assert.equal(state.commits, 3);

    const log = readLog(local);
    assert.match(log, /重启助手启动/);
    assert.match(log, /新版本已就绪/);

    assert.equal(await waitFile(path.join(local, 'temp', 'ready')), true, '服务应被拉起');

    // 播报靠这个数区分「更新成功」与「重启完成」
    const boot = JSON.parse(readFileSync(path.join(local, 'temp', 'update-boot.json'), 'utf8'));
    assert.equal(boot.commits, 3);
});

test('旧进程自己写的就绪标记不算数（否则坏版本会误判成功）', async (t) => {
    const { local, prev } = await sandbox(t, { remoteAhead: false });
    t.after(() => killReadyPid(local));

    // 模拟「旧进程在重启窗口里又写了一份较晚的 ready」：PID 就是 --target 传进去的那个。
    // 实现若不排除旧 PID，会因为读到这份立刻判定成功 —— 此时根本没有新进程启动。
    mkdirSync(path.join(local, 'temp'), { recursive: true });
    writeFileSync(
        path.join(local, 'temp', 'ready'),
        JSON.stringify({ at: Date.now() + 10_000, pid: 424242, label: 'stale' })
    );

    const result = await runHelper([
        '--root',
        local,
        '--prev',
        prev,
        '--mode',
        'proc',
        '--target',
        '424242',
        '--health-timeout',
        '8000',
    ]);
    assert.equal(result.code, 0);

    const state = readState(local);
    assert.equal(state.result, 'ok');
    assert.notEqual(state.pid, 424242, '就绪的 PID 必须是新拉起的进程，不能是旧进程');

    const ready = JSON.parse(readFileSync(path.join(local, 'temp', 'ready'), 'utf8'));
    assert.match(ready.label ?? '', /v1/, '就绪标记应由新拉起的进程写出');
});

test(
    '新版本起不来时回滚到上一版并再次启动',
    async (t) => {
        // 远端这次提交的是「启动就崩」的版本
        const base = await makeTempDir('upd-fail-');
        await cleanupDir(base, t);
        const remote = path.join(base, 'remote');
        const local = path.join(base, 'local');
        await mkdir(remote, { recursive: true });
        git(remote, 'init', '-q', '-b', 'main');
        writeFileSync(path.join(remote, 'package.json'), JSON.stringify({ type: 'module' }));
        writeFileSync(path.join(remote, 'index.js'), fakeIndex('v1'));
        git(remote, 'add', '.');
        git(remote, 'commit', '-q', '-m', 'v1');
        git(base, 'clone', '-q', remote, local);
        git(local, 'config', 'core.autocrlf', 'false');
        git(local, 'reset', '-q', '--hard', 'HEAD');

        const prev = git(local, 'rev-parse', 'HEAD');
        // 主进程已把坏版本拉到工作区，助手只剩重启与回滚
        writeFileSync(path.join(local, 'index.js'), 'process.exit(1);');
        git(local, 'add', '.');
        git(local, 'commit', '-q', '-m', 'broken');

        const result = await runHelper([
            '--root',
            local,
            '--prev',
            prev,
            '--mode',
            'proc',
            '--target',
            '0',
            '--health-timeout',
            '3000',
        ]);
        t.after(() => killReadyPid(local));

        assert.equal(result.code, 0);
        const state = readState(local);
        assert.equal(state.result, 'rolled-back', `实际: ${JSON.stringify(state)}`);

        const log = readLog(local);
        assert.match(log, /开始回滚/);
        assert.match(log, /已回滚到/);

        assert.match(readFileSync(path.join(local, 'index.js'), 'utf8'), /label: 'v1'/, '文件应回到旧版本');
        assert.equal(existsSync(path.join(local, 'temp', 'ready')), true, '回滚后应启动成功');

        // 播报要说「已回滚」而不是「更新成功」
        const boot = JSON.parse(readFileSync(path.join(local, 'temp', 'update-boot.json'), 'utf8'));
        assert.equal(boot.rolledBack, true);
        assert.equal(boot.commits, 0);
    },
    { timeout: 90_000 }
);

test(
    '没有回退目标时放弃回滚，并清掉播报记录',
    async (t) => {
        const base = await makeTempDir('upd-noprev-');
        await cleanupDir(base, t);
        await mkdir(base, { recursive: true });
        git(base, 'init', '-q', '-b', 'main');
        writeFileSync(path.join(base, 'package.json'), JSON.stringify({ type: 'module' }));
        writeFileSync(path.join(base, 'index.js'), 'process.exit(1);');
        git(base, 'add', '.');
        git(base, 'commit', '-q', '-m', 'v1');

        // 不传 --prev：模拟 /restart（没有回滚目标）
        const result = await runHelper(['--root', base, '--mode', 'proc', '--target', '0', '--health-timeout', '2000']);
        assert.equal(result.code, 0);

        assert.equal(readState(base).result, 'failed-no-prev');
        // 新进程不会来了，记录必须自己删：否则下次手动启动会误播「重启完成」
        assert.equal(existsSync(path.join(base, 'temp', 'update-boot.json')), false, '纸条不能被留下');
    },
    { timeout: 60_000 }
);
