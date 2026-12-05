/**
 * 定时任务的参数校验
 *
 * 集中在这里：登记入口与恢复入口共用同一套规则，避免两边判定不一致。
 *
 * @module runtime/timers/validate
 */

import schedule from 'node-schedule';
import cronParser from 'cron-parser';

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

/**
 * 校验补跑选项
 *
 * @param {any} catchUp
 * @returns {boolean} 是否启用补跑
 */
export function assertCatchUp(catchUp) {
    if (catchUp === undefined || catchUp === null || catchUp === false) return false;
    if (catchUp === true) return true;
    throw new TypeError(`catchUp 只能是布尔值（当前为 ${String(catchUp)}）`);
}

/**
 * 算「截止 `now` 前最近一次」的 cron 触发时刻
 *
 * 用于判断重启/恢复后是否错过了该跑的时刻。直接用 `cron-parser` 的 `prev()`
 * 向前回溯一次，不枚举区间 —— 停用几个月、秒级表达式都不会退化成剧烈循环。
 *
 * 只有当「最近一次触发」晚于 `since`（上次执行时间）时才算错过，
 * 这一步由调用方判断；本函数只负责算出那个时刻。
 *
 * @param {string} expression cron 表达式
 * @param {number} since 上次执行时间；早于触发点才有补跑意义
 * @param {number} [now] 当前时刻
 * @returns {number|null} 最近一次触发时刻；表达式非法或早于 `since` 时返回 null
 */
export function previousCronTime(expression, since, now = Date.now()) {
    if (!Number.isFinite(since) || since >= now) return null;

    let previous;
    try {
        // currentDate 设为 now：prev() 返回的是「现在之前」最近的一次
        const iterator = cronParser.parseExpression(expression, { currentDate: new Date(now) });
        previous = iterator.prev().getTime();
    } catch {
        return null;
    }
    if (!Number.isFinite(previous)) return null;
    // 最近一次触发早于/等于上次执行 → 没错过
    return previous > since ? previous : null;
}
