/**
 * 定时句柄的创建
 *
 * 三种调度原语的薄封装：固定间隔、绝对时刻（分段续设）、cron。
 * 只管「什么时候调 `run`」，任务的增删与落盘由上层负责。
 *
 * @module runtime/timers/handles
 */

import schedule from 'node-schedule';

/** 单次 setTimeout 上限：超过 2^31-1 毫秒会溢出，被 Node 截断为 1 毫秒（立即触发） */
const MAX_TIMEOUT_MS = 2147483647;

/**
 * 按定义创建句柄
 *
 * @param {{ kind: string, ms?: number, at?: number, expression?: string }} def
 * @param {() => void} run 到点执行
 * @returns {{ cancel: () => void, next?: () => number | null } | null} null 表示无法建立
 */
export function createHandle(def, run) {
    switch (def.kind) {
        case 'interval':
            return createIntervalHandle(def.ms, run);
        case 'timeout':
        case 'at':
            return createAtHandle(def.at, run);
        case 'cron':
            return createCronHandle(def.expression, run);
        default:
            return null;
    }
}

/** 固定间隔 */
function createIntervalHandle(ms, run) {
    const timer = setInterval(run, ms);
    timer.unref?.();
    return { cancel: () => clearInterval(timer) };
}

/**
 * 绝对时刻（一次性）
 *
 * 超长延时按 `MAX_TIMEOUT_MS` 分段续设，否则 Node 会把它截断成立即触发。
 * 时刻已过返回 null，由上层决定丢弃还是报错。
 */
function createAtHandle(at, run) {
    if (!(at - Date.now() > 0)) return null;

    let timer = null;
    let cancelled = false;

    const arm = () => {
        if (cancelled) return;
        const remaining = at - Date.now();
        if (remaining <= 0) {
            timer = null;
            run();
            return;
        }
        timer = setTimeout(arm, Math.min(remaining, MAX_TIMEOUT_MS));
        timer.unref?.();
    };

    arm();
    return {
        cancel: () => {
            cancelled = true;
            if (timer) clearTimeout(timer);
            timer = null;
        },
    };
}

/** cron 表达式；表达式失效时返回 null */
function createCronHandle(expression, run) {
    let job;
    try {
        job = schedule.scheduleJob(expression, run);
    } catch {
        return null;
    }
    if (!job) return null;
    return {
        cancel: () => job.cancel(),
        next: () => job.nextInvocation?.()?.getTime?.() ?? null,
    };
}
