import { logger } from '../shared/logger/logger.js';
import { messageOf } from '../shared/util.js';

/**
 * 长任务设施
 *
 * 指令 handler 返回前会一直占着这条消息的仲裁链，走网络的操作必须脱离它后台执行：
 * 先给用户回执，再在后台干活。
 * 这里只放「后台执行」与「互斥」两件公共设施，不含任何具体的指令语义。
 */

/** 在跑的后台任务（测试与优雅退出时等待用） */
const running = new Set();

/**
 * 后台执行
 *
 * 不 await：调用方要立刻给用户回执。异常只记日志，不让它变成未处理的 rejection。
 *
 * @param {() => Promise<any>} task
 * @param {string} [label] 日志前缀，便于区分是哪个指令的异常
 * @returns {Promise<void>}
 */
export function background(task, label = '后台任务') {
    const promise = Promise.resolve()
        .then(task)
        .catch((error) => logger.error(`${label}异常: ${messageOf(error)}`));
    running.add(promise);
    void promise.finally(() => running.delete(promise));
    return promise;
}

/** 等待所有后台任务结束（测试与优雅退出用） */
export async function whenIdle() {
    while (running.size) await Promise.all([...running]);
}

/**
 * 建一把非阻塞互斥锁
 *
 * `tryAcquire` 抢不到立刻返回 false，不排队：同一指令重复触发的正确反馈是
 * 「正在执行中」，而不是把请求挂在那里等。
 */
export function createLock() {
    let held = false;
    return {
        /** 是否已被占用 */
        get held() {
            return held;
        },
        /** 尝试占用；已被占用时返回 false */
        tryAcquire() {
            if (held) return false;
            held = true;
            return true;
        },
        /** 释放 */
        release() {
            held = false;
        },
    };
}
