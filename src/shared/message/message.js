import path from 'node:path';
import { ActionError } from '../errors.js';
import { RetCode } from '../retcode.js';
import { ROOT } from '../paths.js';
import { createSegment, segmentAlt, validateSegment } from './segment.js';

/**
 * 消息数据类型
 *
 * 见 https://12.onebot.dev/interface/message/type/
 * - 事件中的 message 必须是消息段数组
 * - 动作参数中的 message 可以是字符串、单个消息段或消息段数组
 */

/**
 * 把动作参数或事件中的 message 归一化为消息段数组
 *
 * 已经是合法段数组时原样返回，不复制。
 *
 * @param {unknown} input
 * @returns {Array<{ type: string, data: Record<string, any> }>}
 */
export function normalizeMessage(input) {
    if (input === undefined || input === null) return [];
    if (typeof input === 'string') return [createSegment('text', { text: input })];
    if (Array.isArray(input)) {
        // 全部段都已是标准形态就直接复用
        if (input.every(isNormalizedSegment)) return /** @type {any} */ (input);
        return input.map((item) => normalizeOne(item));
    }
    return [normalizeOne(input)];
}

/** 是否已是可直接使用的消息段 */
function isNormalizedSegment(segment) {
    if (segment === null || typeof segment !== 'object' || Array.isArray(segment)) return false;
    if (typeof segment.type !== 'string' || !segment.type) return false;
    const { data } = segment;
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return false;
    return !('type' in data);
}

function normalizeOne(input) {
    if (typeof input === 'string') return createSegment('text', { text: input });
    const result = validateSegment(input);
    if (!result.ok) throw new ActionError(result.message, result.retcode);
    return result.segment;
}

/**
 * 生成替代表示（alt_message）
 * @param {Array<{ type: string, data: Record<string, any> }>} message
 */
export function toAltMessage(message) {
    return normalizeMessage(message)
        .map((segment) => segmentAlt(segment))
        .join('');
}

/**
 * 日志专用文本
 *
 * 媒体段一律显示来源：本地文件给**相对项目根的路径**（`[temp/cache/a.png]`），
 * 远程给 URL；只有拿不到任何来源时才退回 `[图片]` 这类占位。
 *
 * 与 `toAltMessage` 分开：那个是协议字段（`alt_message`），语义是纯文本摘要，
 * 不该塞路径；日志要能直接点开文件，所以单独一套。
 *
 * @param {unknown} message
 * @returns {string}
 */
export function toLogText(message) {
    return normalizeMessage(message)
        .map((segment) => {
            const data = segment.data ?? {};
            const local = localFileOf(data);
            if (local) return `[${relativePathOf(local)}]`;
            if (typeof data.file_id === 'string' && /^https?:\/\//i.test(data.file_id)) {
                return `[${data.file_id}]`;
            }
            return segmentAlt(segment);
        })
        .join('');
}

/**
 * 绝对路径 → 相对项目根
 *
 * 项目外的文件保持绝对路径：相对路径会变成一串 `../`，反而更难定位。
 * @param {string} abs
 * @returns {string}
 */
export function relativePathOf(abs) {
    const rel = path.relative(ROOT, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return abs;
    return rel.split(path.sep).join('/');
}

/**
 * 段落里的本地文件路径
 *
 * `file_path`（框架落盘后写入）优先；否则看 `file_id` 是否本身就是本地路径
 * （插件出站时直接给路径的情况）。
 * @param {Record<string, any>} data
 * @returns {string | null}
 */
function localFileOf(data) {
    if (typeof data.file_path === 'string' && data.file_path) return data.file_path;
    const candidate = data.file_id;
    if (typeof candidate !== 'string' || !candidate) return null;
    if (candidate.startsWith('file://')) return decodeURIComponent(candidate.slice('file://'.length));
    return path.isAbsolute(candidate) ? candidate : null;
}

/** 提取全部纯文本 */
export function extractText(message) {
    return normalizeMessage(message)
        .filter((segment) => segment.type === 'text')
        .map((segment) => String(segment.data.text ?? ''))
        .join('');
}

/**
 * 按适配器能力检查消息段是否可发送
 * @param {Array<{ type: string, data: Record<string, any> }>} message
 * @param {Set<string>} supported 支持的消息段；含 '*' 表示全部
 */
export function assertSupportedSegments(message, supported) {
    if (!supported || supported.has('*')) return;
    for (const segment of normalizeMessage(message)) {
        if (!supported.has(segment.type)) {
            throw new ActionError(`适配器不支持消息段类型 ${segment.type}`, RetCode.UNSUPPORTED_SEGMENT);
        }
    }
}
