import path from 'node:path';
import { ulid } from 'ulid';
import { ActionError } from './errors.js';
import { RetCode } from './retcode.js';

/** 生成事件 / 消息的唯一 ID */
export function newId() {
    return ulid();
}

/** 强制更新开关：三种写法等价 */
const FORCE_FLAGS = new Set(['-f', '-force', '--force']);

/**
 * 拆出强制更新开关
 *
 * 开关可出现在参数任意位置，返回去掉开关后的剩余参数与是否要求强制更新。
 * `/update` 与 `/plugin update` 共用同一套写法。
 *
 * @param {string[]} [args]
 * @returns {{ force: boolean, rest: string[] }}
 */
export function splitForceFlag(args = []) {
    const rest = args.filter((arg) => !FORCE_FLAGS.has(arg));
    return { force: rest.length !== args.length, rest };
}

/**
 * 给 Promise 加超时
 *
 * `retcode` 指定超时抛出的错误码；`ms` 为 0 或负数表示不限制。
 *
 * @template T
 * @param {Promise<T> | T} input
 * @param {number} ms
 * @param {string} [message]
 * @param {number} [retcode]
 * @returns {Promise<T>}
 */
export function withTimeout(input, ms, message = '操作超时', retcode = RetCode.NETWORK_ERROR) {
    if (!ms || ms <= 0) return Promise.resolve(input);
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new ActionError(message, retcode)), ms);
        Promise.resolve(input).then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (error) => {
                clearTimeout(timer);
                reject(error);
            }
        );
    });
}

/** 当前 Unix 时间戳（秒，浮点） */
export function nowSeconds() {
    return Date.now() / 1000;
}

/**
 * 任何值 → 字符串，null / undefined 归一为空串
 * @param {unknown} value
 */
export function toStr(value) {
    return value === undefined || value === null ? '' : String(value);
}

/**
 * 错误对象 → 一行文本
 *
 * `Error` 取 `message`，其它直接 `String()`。
 * @param {unknown} error
 */
export function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
}

/**
 * 截断到一行，并去掉换行
 *
 * 换行符替换为 `⏎`，保证一条日志只有一行。
 *
 * @param {unknown} value
 * @param {number} [max] 最大字符数，超出部分以 `…` 结尾
 */
export function truncate(value, max = 120) {
    const text = String(value ?? '')
        .replace(/\r?\n/g, '⏎')
        .trim();
    if (max <= 0) return '';
    if (text.length <= max) return text;
    return `${text.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * 会话的人类可读描述，用于日志
 *
 * `includeUser` 控制私聊是否带对方 id。
 *
 * @param {{ group_id?: string, channel_id?: string, guild_id?: string, user_id?: string }} source
 * @param {{ includeUser?: boolean }} [options]
 */
export function describeScope(source, options = {}) {
    const guildId = source?.guild_id;
    const channelId = source?.channel_id;
    if (guildId || channelId) return `频道 ${guildId ?? '?'}/${channelId ?? '?'}`;
    if (source?.group_id) return `群 ${source.group_id}`;
    const userId = source?.user_id;
    return options.includeUser !== false && userId ? `私聊 ${userId}` : '私聊';
}

/**
 * 归一化路径，供比较使用
 *
 * Windows 下同一路径的盘符大小写、分隔符都可能不同（`D:\` 与 `d:/`），
 * 工具输出（如 git）习惯用正斜杠，而 node 的 `path` 用反斜杠。
 * @param {string} value 绝对路径
 * @returns {string}
 */
function normalizePath(value) {
    const abs = path.resolve(value).split(path.sep).join('/');
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

/**
 * 两个路径是否指向同一位置
 *
 * 只用于比较**绝对路径**（相对路径会按 `process.cwd()` 解析，结果随调用位置变化）。
 * 空值一律判不等：`path.resolve('')` 会得到 cwd，不拦住就会把空字段当成当前项目。
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function samePath(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || !a.trim() || !b.trim()) return false;
    return normalizePath(a) === normalizePath(b);
}
