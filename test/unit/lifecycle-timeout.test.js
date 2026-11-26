import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

/**
 * `lifecycle.exit()` 的清理超时
 *
 * 退出流程是进程级单例：`process.exit` 一调进程就结束，
 * 没法在同一个测试进程里既验证「正常退出」又验证「清理卡死超时」。
 * 因此这里起一个子进程，装一个永不兑现的 teardown，观察它是否仍能按时退出。
 */

/** 子进程里 import 用的 file:// URL */
const LIFECYCLE = new URL('../../src/shared/lifecycle.js', import.meta.url).href;
const LOGGER = new URL('../../src/shared/logger/logger.js', import.meta.url).href;

/** 测试用超时值：远小于线上的 10 秒，避免拖慢测试 */
const TIMEOUT_MS = 300;
/** 子进程整体上限：超时机制失效时兜底 */
const WAIT_MS = 20_000;

test('清理卡死时也能在超时后退出', async () => {
    // teardown 永不兑现，模拟 adapter.stop() 卡在网络上
    const source = `
import { exit, install } from ${JSON.stringify(LIFECYCLE)};
import { logger } from ${JSON.stringify(LOGGER)};
// 默认写入端是空实现（框架里由 logmanager 注入），测试自己接一路到 stderr
logger.use({ write: (level, message) => process.stderr.write(level + ':' + message + '\\n') });
install(() => new Promise(() => {}));
const started = Date.now();
// 监听器必须在 exit 之前注册：exit() 内部直接 process.exit，之后的代码跑不到
process.on('exit', () => process.stderr.write('ELAPSED:' + (Date.now() - started)));
await exit('清理卡死测试');
`;
    const result = await runNode(source, WAIT_MS);
    const elapsed = Number(/ELAPSED:(\d+)/.exec(result.stderr)?.[1] ?? NaN);
    const output = `${result.stdout}\n${result.stderr}`;

    assert.equal(result.code, 0, '清理超时后仍应以退出码 0 正常退出');
    assert.ok(Number.isFinite(elapsed), `应能看到耗时输出，实际 stderr：${result.stderr}`);
    assert.ok(elapsed >= TIMEOUT_MS - 50, `应等满超时才放弃，实际 ${elapsed}ms`);
    assert.ok(elapsed < TIMEOUT_MS + 2_000, `不应无限等待，实际 ${elapsed}ms`);
    // 告警由 logger 输出（走 stdout），不是写到 stderr
    assert.match(output, /跳过等待直接退出/, '应记一条告警说明放弃原因');
});

/** 跑一段内联脚本，返回退出码与输出 */
function runNode(source, timeoutMs) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: timeoutMs,
            env: { ...process.env, XIAOBOT_TEARDOWN_TIMEOUT_MS: String(TIMEOUT_MS) },
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => (stdout += chunk));
        child.stderr.on('data', (chunk) => (stderr += chunk));
        child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
}
