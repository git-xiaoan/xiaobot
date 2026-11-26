import { logger } from './logger/logger.js';

/**
 * 进程退出
 *
 * 全进程只有这里能关掉框架。两个入口共用它：
 *
 * - 入口脚本收到 SIGINT / SIGTERM、启动失败时；
 * - 业务代码（如 `/update`）需要「让出进程」时。
 *
 * 清理顺序由入口安装时决定，业务代码不关心细节。
 * 重复调用只执行一次：后到的调用拿到同一个 Promise。
 */

/** 安装时提供的清理函数 */
let teardown = null;
/** 退出流程；非 null 表示已开始 */
let running = null;

/** 清理等待上限：卡住的适配器/插件不能把进程永远拖在这里（可用环境变量覆盖） */
const TEARDOWN_TIMEOUT_MS = Number(process.env.XIAOBOT_TEARDOWN_TIMEOUT_MS) || 10_000;

/**
 * 安装清理函数
 *
 * 由入口脚本调用一次；不安装时 `exit()` 只记日志并退出。
 * @param {() => Promise<void>} fn
 */
export function install(fn) {
    if (typeof fn !== 'function') throw new TypeError('lifecycle.install 需要函数');
    teardown = fn;
}

/** 是否已安装清理函数 */
export function ready() {
    return teardown !== null;
}

/** 是否已开始退出（测试与调试用） */
export function isExiting() {
    return running !== null;
}

/**
 * 清理并退出进程
 *
 * 返回的 Promise 在真实环境里不会兑现（`process.exit` 直接结束进程）；
 * 测试可注入替身，因此调用方一律 `await`。
 *
 * 清理带超时：某个适配器 `stop()` 卡在网络上时，不能让进程永不退出 ——
 * proc 模式下更新助手会一直等它消失，最终可能变成两个进程抢单实例锁。
 *
 * @param {string} reason 写进日志的原因
 * @param {number} [code] 退出码
 */
export function exit(reason, code = 0) {
    if (running) return running;
    logger.info(reason);
    running = (async () => {
        try {
            await withDeadline(teardown);
        } catch (error) {
            logger.warn(`清理失败（继续退出）: ${error instanceof Error ? error.message : error}`);
        }
        process.exit(code);
    })();
    return running;
}

/**
 * 执行清理，超过 `TEARDOWN_TIMEOUT_MS` 就放弃等待
 *
 * 超时不抛错（继续退出），只记一条告警：此时进程正在收尾，报错也没有人能处理。
 */
async function withDeadline(fn) {
    if (typeof fn !== 'function') return;
    let timer = null;
    const timeout = new Promise((resolve) => {
        // 不能 unref：清理卡住时事件循环就靠这个定时器撑着，
        // unref 之后进程会以「顶层 await 未完成」直接退出，超时逻辑根本跑不到
        timer = setTimeout(() => {
            logger.warn(`清理未在 ${TEARDOWN_TIMEOUT_MS / 1000} 秒内完成，跳过等待直接退出`);
            resolve();
        }, TEARDOWN_TIMEOUT_MS);
    });
    try {
        await Promise.race([fn(), timeout]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}
