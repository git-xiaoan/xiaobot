import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '../logger/logger.js';

/**
 * 媒体取字节
 *
 * 三种来源：内嵌 base64 / 本地文件 / http(s) 直链。只做 IO，不含缓存策略。
 */

/**
 * 解码内嵌媒体（base64:// 或 data: URL）
 *
 * 适配器与出站日志都要用。
 * @param {unknown} raw
 * @returns {Buffer | null}
 */
export function decodeInline(raw) {
    if (typeof raw !== 'string' || !raw) return null;
    if (raw.startsWith('base64://')) return toBuffer(raw.slice('base64://'.length), 'base64');
    if (/^data:/i.test(raw)) {
        const match = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(raw);
        if (!match) return null;
        return match[2] ? toBuffer(match[3], 'base64') : toBuffer(decodeURIComponent(match[3]), 'binary');
    }
    return null;
}

/**
 * 下载 http(s) 直链
 * @param {string} url
 * @param {{ timeoutMs?: number, maxBytes?: number }} [options]
 * @returns {Promise<{ buffer: Buffer, mime?: string } | null>}
 */
export async function downloadUrl(url, { timeoutMs = 15_000, maxBytes = 0 } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) {
            logger.debug(`媒体下载失败 ${response.status}: ${truncateId(url)}`);
            return null;
        }
        const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || undefined;
        const length = Number(response.headers.get('content-length') ?? 0);
        if (maxBytes && length > maxBytes) {
            logger.debug(`媒体体积超限（${length} 字节），未下载: ${truncateId(url)}`);
            return null;
        }
        const buffer = Buffer.from(await response.arrayBuffer());
        return buffer.length ? { buffer, mime } : null;
    } catch (error) {
        logger.debug(`媒体下载异常: ${truncateId(url)} ${error.message}`);
        return null;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * `file://` 或绝对路径 → 本地路径
 *
 * Windows 上 `file:///D:/x` 手工切片会得到 `/D:/x`，`path.resolve` 会把它变成
 * `D:\D:\x`。`fileURLToPath` 会按平台还原成正确的 `D:/x`。
 * @param {unknown} raw
 * @returns {string | null}
 */
export function localPathOf(raw) {
    if (typeof raw !== 'string' || !raw) return null;
    if (raw.startsWith('file://')) {
        try {
            return fileURLToPath(raw);
        } catch {
            return null;
        }
    }
    return path.isAbsolute(raw) ? raw : null;
}

/** base64 / binary → Buffer，空结果视为失败 */
function toBuffer(payload, encoding) {
    try {
        const buffer =
            encoding === 'base64'
                ? Buffer.from(String(payload).replace(/\s+/g, ''), 'base64')
                : Buffer.from(String(payload), 'binary');
        return buffer.length ? buffer : null;
    } catch {
        return null;
    }
}

/** 日志里的标识截断，避免 base64 撑爆一行 */
function truncateId(value) {
    const text = typeof value === 'string' ? value : String(value);
    return text.length > 64 ? `${text.slice(0, 60)}…` : text;
}
