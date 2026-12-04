#!/usr/bin/env node
/**
 * update.js 的参数解析单测
 *
 * 助手是脱离主进程的一次性脚本，直接 import 会让 main() 立刻执行、污染测试进程，
 * 所以用子进程跑一遍，再从它写出的状态文件反推参数解析结果。
 *
 * 用 `--mode pm2` 且指向一个不存在的目录：重启命令必然失败，而 pm2 模式不依赖
 * 旧进程退出，会很快走到回滚判断并结束，不会污染测试环境。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HELPER = fileURLToPath(new URL('../../scripts/update.js', import.meta.url));

/**
 * 跑助手并读回状态文件
 * @param {string[]} extraArgs
 * @param {any} t
 */
function runWith(extraArgs, t) {
    const root = mkdtempSync(path.join(os.tmpdir(), 'updargs-'));
    // Windows 上刚写过的目录可能短暂被占用，交给带重试的清理
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

    const args = [HELPER, '--root', root, '--mode', 'pm2', '--target', '0', ...extraArgs];
    return new Promise((resolve) => {
        execFile(process.execPath, args, { timeout: 60_000 }, () => {
            const statePath = path.join(root, 'temp', 'update-state.json');
            const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : null;
            resolve(state);
        });
    });
}

test('孤立 flag 不会吞掉后续参数', async (t) => {
    // `--verbose` 没有值，紧跟 `--prev abc`：旧实现会把 'abc' 当成 verbose 的值
    const state = await runWith(['--verbose', '--prev', 'abc1234', '--commits', '2'], t);

    assert.ok(state, '状态文件应写出');
    assert.equal(state.prev, 'abc1234', '孤立 flag 之后的值仍应归属 --prev');
    assert.equal(state.commits, 2, '--commits 应被解析成数字');
    assert.equal(state.result, 'rollback-failed', '目录不存在，回滚也一定会失败');
});

test('正常成对参数逐个生效', async (t) => {
    const state = await runWith(['--prev', 'deadbee', '--health-timeout', '500'], t);

    assert.equal(state.prev, 'deadbee');
    assert.equal(state.mode, 'pm2', '命令行给的 --mode 应生效');
});

test('--prev unknown 归一成空串', async (t) => {
    const state = await runWith(['--prev', 'unknown'], t);

    assert.equal(state.prev, '', 'unknown 不能当 SHA 字面量用');
});
