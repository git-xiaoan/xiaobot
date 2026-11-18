/**
 * 媒体缓存（框架侧共享工具）
 *
 * 两侧对称使用，目标都是「字节落本地 + 只用本地路径传递」：
 *
 * - **入站**：适配器拿到平台媒体（短命直链 / 平台编号 / base64）后落盘，
 *   把绝对路径写进 `data.file_path`，插件因此永远拿到可读文件。
 * - **出站**：插件给的路径 / URL / base64 先落盘，把 `data.file_id` 改成本地路径，
 *   适配器因此只需处理一种形态。
 *
 * **怎么取字节由调用方决定**：`attach()` 接受一个 resolver，
 * 适配器按平台协议实现（Telegram 用 getFile、OneBot 用 get_image…），
 * 框架出站则用 `defaultResolver`（本地路径直读 / URL 下载 / base64 解码）。
 *
 * 命名用内容哈希（SHA-256）+ 扩展名：相同内容天然去重、永不撞名。
 * 目录统一为 `temp/cache`，按总大小修剪，超出上限时淘汰最久未使用的。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { logger } from './logger/logger.js';

/** 参与缓存的媒体段类型 */
export const MEDIA_TYPES = new Set(['image', 'voice', 'audio', 'video', 'file']);

/** 常见 MIME → 扩展名，用于文件名，便于直接双击查看 */
const MIME_EXT = Object.freeze({
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/bmp': '.bmp',
    'audio/mpeg': '.mp3',
    'audio/wav': '.wav',
    'audio/ogg': '.ogg',
    'audio/amr': '.amr',
    'video/mp4': '.mp4',
    'video/webm': '.webm',
});

/** URL 路径里可接受的后缀白名单 */
const URL_EXT = /^\.(png|jpg|jpeg|gif|webp|bmp|mp3|wav|ogg|amr|mp4|webm|txt|pdf|zip|json|doc|docx|xls|xlsx)$/;

/** 内容魔数嗅探：URL 与响应头都给不出类型时的兜底 */
export function sniffExt(buffer) {
    if (!buffer || buffer.length < 4) return '';
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return '.png';
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return '.jpg';
    if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) return '.gif';
    if (buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46) return '.webp';
    if (buffer.subarray(0, 3).toString() === 'ID3') return '.mp3';
    if (buffer.subarray(0, 4).toString('hex') === '1a45dfa3') return '.webm';
    return '';
}

/** URL 路径里的扩展名 */
export function extFromUrl(url) {
    try {
        const ext = path.extname(new URL(url).pathname).toLowerCase();
        if (!URL_EXT.test(ext)) return '';
        return ext === '.jpeg' ? '.jpg' : ext;
    } catch {
        return '';
    }
}

export class MediaCache {
    /** @type {string} */
    #dir;
    /** 缓存总大小上限（字节），0 表示不限 */
    #maxBytes;
    /** 单个文件大小上限（字节），0 表示不限 */
    #maxFileBytes;

    /**
     * @param {{ dir: string, maxMb?: number, maxFileMb?: number, enabled?: boolean }} options
     */
    constructor({ dir, maxMb = 512, maxFileMb = 64, enabled = true }) {
        this.#dir = dir;
        this.#maxBytes = Math.max(0, Number(maxMb)) * 1024 * 1024;
        this.#maxFileBytes = Math.max(0, Number(maxFileMb)) * 1024 * 1024;
        this.enabled = enabled !== false;
    }

    /** 缓存目录 */
    get dir() {
        return this.#dir;
    }

    /**
     * 就地缓存消息里的媒体段
     *
     * 两个方向共用同一个入口，靠 `target` 区分写哪个字段：
     *
     * - `file_path`（默认，入站）：保留 `file_id` 原样，另写本地路径
     * - `file_id`（出站）：把 `file_id` 替换成本地路径，适配器因此只需处理一种形态
     *
     * 两个模式都会写 `file_path`，日志因此总能显示可点开的路径。
     *
     * @param {any} event 事件对象或 `{ type: 'message', message }` 形状的对象，就地改写
     * @param {((segment: any) => Promise<Buffer | null>) | null} [resolver]
     *   取字节的实现；不传时用内置的路径 / URL / base64 解析
     * @param {{ target?: 'file_path' | 'file_id' }} [options]
     * @returns {Promise<boolean>} 是否有段落被缓存
     */
    async attach(event, resolver = null, options = {}) {
        if (!this.enabled || event?.type !== 'message') return false;
        const message = event.message;
        if (!Array.isArray(message) || !message.length) return false;
        const rewriteId = options.target === 'file_id';
        const resolve = typeof resolver === 'function' ? resolver : (segment) => this.#resolveLocal(segment);

        let changed = false;
        for (const segment of message) {
            if (!segment || typeof segment !== 'object') continue;
            if (!MEDIA_TYPES.has(segment.type)) continue;
            const data = segment.data;
            if (!data || typeof data !== 'object') continue;
            if (typeof data.file_path === 'string' && data.file_path) continue; // 已缓存

            // 已经是缓存目录里的文件：直接认下，不必再拷一份
            const cached = this.#cachedPathOf(data);
            if (cached) {
                data.file_path = cached;
                if (rewriteId) data.file_id = cached;
                changed = true;
                continue;
            }

            try {
                const buffer = await resolve(segment);
                if (!buffer?.length) continue;
                if (this.#maxFileBytes && buffer.length > this.#maxFileBytes) {
                    logger.debug(`媒体超过单文件上限，未缓存（${segment.type} ${buffer.length} 字节）`);
                    continue;
                }
                const abs = this.#store(buffer, segment, data);
                if (rewriteId) data.file_id = abs;
                changed = true;
            } catch (error) {
                logger.debug(`媒体缓存失败（${segment.type}）: ${error.message}`);
            }
        }

        if (changed) this.prune();
        return changed;
    }

    /**
     * 内置取字节：本地路径直读 / http(s) 下载 / 内嵌 base64
     *
     * 出站时用：插件给的三种形态都能归一成字节。拿不到时返回 null。
     * @param {any} segment
     * @returns {Promise<Buffer | null>}
     */
    async #resolveLocal(segment) {
        const data = segment?.data ?? {};
        const raw = data.file_id;
        if (typeof raw !== 'string' || !raw) return null;

        const inline = decodeInline(raw);
        if (inline) return inline;

        const local = localPathOf(raw);
        if (local) {
            try {
                return readFileSync(local);
            } catch (error) {
                logger.debug(`读取本地媒体失败 ${local}: ${error.message}`);
                return null;
            }
        }

        if (/^https?:\/\//i.test(raw)) {
            const result = await downloadUrl(raw, { maxBytes: this.#maxFileBytes });
            if (result?.mime && !data.file_mime) data.file_mime = result.mime;
            return result?.buffer ?? null;
        }
        return null;
    }

    /**
     * 段落是否已指向缓存目录里的文件
     * @param {Record<string, any>} data
     * @returns {string | null}
     */
    #cachedPathOf(data) {
        for (const candidate of [data.file_path, data.file_id]) {
            const local = localPathOf(candidate);
            if (!local || !existsSync(local)) continue;
            // 只认缓存目录内的：目录外的路径需要拷进来，保证修剪能管到
            if (path.resolve(local).startsWith(path.resolve(this.#dir) + path.sep)) return local;
        }
        return null;
    }

    /**
     * 写入缓存并回填元数据
     * @param {Buffer} buffer
     * @param {any} segment
     * @param {Record<string, any>} data
     * @returns {string} 绝对路径
     */
    #store(buffer, segment, data) {
        const mime = typeof data.file_mime === 'string' ? data.file_mime : undefined;
        const ext =
            MIME_EXT[mime] ||
            extFromUrl(String(data.file_id ?? '')) ||
            sniffExt(buffer) ||
            guessExt(segment.type, data.name);

        const hash = createHash('sha256').update(buffer).digest('hex');
        const abs = path.join(this.#dir, `${hash}${ext}`);
        if (!existsSync(abs)) {
            mkdirSync(this.#dir, { recursive: true });
            writeFileSync(abs, buffer);
        }
        // 命中已有文件时也刷新时间戳：LRU 依据就是它
        try {
            const now = new Date();
            utimesSync(abs, now, now);
        } catch {
            // 时间戳刷新失败不影响可用性
        }

        data.file_path = abs;
        data.file_size = buffer.length;
        if (data.size === undefined) data.size = buffer.length;
        return abs;
    }

    /**
     * 按总大小修剪缓存目录
     *
     * 从最久未使用的开始删，直到降到上限的一半：避免每次写入都全目录扫描。
     * @returns {number} 删除的文件数
     */
    prune() {
        if (!this.#maxBytes) return 0;
        let entries;
        try {
            entries = readdirSync(this.#dir, { withFileTypes: true });
        } catch {
            return 0; // 目录还不存在
        }

        let total = 0;
        /** @type {Array<{ file: string, size: number, atime: number, mtime: number }>} */
        const files = [];
        for (const entry of entries) {
            if (!entry.isFile()) continue;
            const abs = path.join(this.#dir, entry.name);
            try {
                const stat = statSync(abs);
                total += stat.size;
                files.push({ file: abs, size: stat.size, atime: stat.atimeMs, mtime: stat.mtimeMs });
            } catch {
                // 并发删除导致的 stat 失败忽略
            }
        }
        if (total <= this.#maxBytes) return 0;

        const target = Math.floor(this.#maxBytes / 2);
        files.sort((a, b) => Math.max(a.atime, a.mtime) - Math.max(b.atime, b.mtime));
        let removed = 0;
        for (const entry of files) {
            if (total <= target) break;
            try {
                unlinkSync(entry.file);
                total -= entry.size;
                removed += 1;
            } catch {
                // 已被删除或占用中
            }
        }
        if (removed) logger.debug(`媒体缓存修剪：删除 ${removed} 个文件`);
        return removed;
    }
}

/**
 * 解码内嵌媒体（base64:// 或 data: URL）
 *
 * 适配器与出站日志都要用，放在这里供两边共享。
 * @param {unknown} raw
 * @returns {Buffer | null}
 */
export function decodeInline(raw) {
    if (typeof raw !== 'string' || !raw) return null;
    if (raw.startsWith('base64://')) return toBuffer(raw.slice('base64://'.length), 'base64');
    if (/^data:/i.test(raw)) {
        const match = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(raw);
        if (!match) return null;
        return match[2]
            ? toBuffer(match[3], 'base64')
            : toBuffer(decodeURIComponent(match[3]), 'binary');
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

/** base64 / binary → Buffer，空结果视为失败 */
function toBuffer(payload, encoding) {
    try {
        const buffer = encoding === 'base64'
            ? Buffer.from(String(payload).replace(/\s+/g, ''), 'base64')
            : Buffer.from(String(payload), 'binary');
        return buffer.length ? buffer : null;
    } catch {
        return null;
    }
}

/** `file://` 或绝对路径 → 本地路径 */
function localPathOf(raw) {
    if (typeof raw !== 'string' || !raw) return null;
    if (raw.startsWith('file://')) {
        try {
            return decodeURIComponent(raw.slice('file://'.length));
        } catch {
            return null;
        }
    }
    return path.isAbsolute(raw) ? raw : null;
}

/** 段类型兜底扩展名 */
function guessExt(type, name) {
    if (typeof name === 'string') {
        const ext = path.extname(name).toLowerCase();
        if (URL_EXT.test(ext) || /^\.[A-Za-z0-9]{1,8}$/.test(ext)) return ext;
    }
    switch (type) {
        case 'image':
            return '.img';
        case 'voice':
        case 'audio':
            return '.audio';
        case 'video':
            return '.video';
        default:
            return '.bin';
    }
}

/** 日志里的标识截断，避免 base64 撑爆一行 */
function truncateId(value) {
    const text = typeof value === 'string' ? value : String(value);
    return text.length > 64 ? `${text.slice(0, 60)}…` : text;
}
