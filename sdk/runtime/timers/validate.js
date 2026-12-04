/**
 * 定时任务的参数校验
 *
 * 集中在这里：登记入口与恢复入口共用同一套规则，避免两边判定不一致。
 *
 * @module runtime/timers/validate
 */

import schedule from 'node-schedule';

/** 间隔必须是正的有限数 */
export function assertPositive(ms, kind) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) {
        throw new TypeError(`${kind} 的间隔必须是正的有限数（当前为 ${String(ms)}）`);
    }
}

/** 任务标识必须是非空字符串 */
export function assertKey(key) {
    if (typeof key !== 'string' || !key.trim()) {
        throw new TypeError('定时任务需要非空字符串 key');
    }
    return key.trim();
}

/** 时刻归一化为时间戳 */
export function toTimestamp(when) {
    const at = when instanceof Date ? when.getTime() : Number(when);
    if (!Number.isFinite(at) || at <= 0) {
        throw new TypeError('at() 的时刻必须是 Date 或正时间戳');
    }
    return at;
}

/** 表达式必须能被 node-schedule 解析，且确实能算出下次触发时刻 */
export function assertCron(expression) {
    let job;
    try {
        job = schedule.scheduleJob(expression, () => {});
    } catch (error) {
        throw new TypeError(`无效的 cron 表达式: ${expression}（${error.message}）`);
    }
    if (!job) throw new TypeError(`无效的 cron 表达式: ${expression}`);
    job.cancel();
}

/** 任务概要（对外形态，不含业务数据） */
export function describe(def) {
    return { handler: def.handler, label: def.label, kind: def.kind };
}
