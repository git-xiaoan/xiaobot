import test from 'node:test';
import assert from 'node:assert/strict';
import { exit, install, isExiting, ready } from '../../src/shared/lifecycle.js';

/**
 * `exit()` 最终会调 `process.exit`，测试里换成记录器
 *
 * 只在本文件内、`finally` 中恢复：node:test 同文件内用例串行执行，
 * 不会与其它文件（独立进程）互相干扰。
 */
function stubExit() {
    const real = process.exit;
    const calls = [];
    process.exit = (code) => {
        calls.push(code ?? 0);
    };
    return {
        calls,
        restore: () => {
            process.exit = real;
        },
    };
}

test('未安装时 ready 为 false，也没在退出', () => {
    assert.equal(ready(), false, '默认没有清理函数');
    assert.equal(isExiting(), false);
});

test('install 拒绝非函数', () => {
    assert.throws(() => install(null), /需要函数/);
    assert.throws(() => install('nope'), /需要函数/);
});

test('install 之后 ready 为 true', () => {
    install(async () => {});
    assert.equal(ready(), true);
});

/**
 * 退出流程是进程级单例，一个进程只能真跑一次。
 * 因此所有退出语义都在这一个用例里验证：
 * 清理失败也继续退出、退出码透传、重复调用复用同一流程。
 */
test('exit 只清理一次：清理抛错仍退出，重复调用复用同一流程', async () => {
    const stub = stubExit();
    let cleaned = 0;
    install(async () => {
        cleaned += 1;
        throw new Error('清理失败');
    });

    try {
        const first = exit('第一次退出', 2);
        const second = exit('第二次退出', 0);

        assert.equal(first, second, '两次调用应拿到同一个 Promise');
        await first;

        assert.equal(cleaned, 1, '清理只执行一次');
        assert.deepEqual(stub.calls, [2], '退出码透传，重复调用的码被忽略');
        assert.equal(isExiting(), true, '退出开始后 isExiting 为 true');
    } finally {
        stub.restore();
    }
});
