import { createHash } from 'node:crypto';
import {
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    statSync,
    unlinkSync,
    utimesSync,
    writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { logger } from '../logger/logger.js';
import { decodeInline, downloadUrl, localPathOf } from './download.js';
import { MEDIA_TYPES, MIME_EXT, extFromUrl, guessExt, sniffExt } from './sniff.js';

/**
 * 媒体缓存
 *
 * 两侧对称使用，目标都是「字节落本地 + 只用本地路径传递」：
 *
 * - **入站**：适配器拿到平台媒体后落盘，把绝对路径写进 `data.file_path`，插件因此永远拿到可读文件。
 * - **出站**：插件给的路径 / URL / base64 先落盘，把 `data.file_id` 改成本地路径，适配器只需处理一种形态。
 *
 * **怎么取字节由调用方决定**：`attach()` 接受一个 resolver，适配器按平台协议实现，
 * 框架出站则用内置的路径 / URL / base64 解析。
 *
 * 命名用内容哈希（SHA-256）+ 扩展名：相同内容天然去重、永不撞名。
 * 目录统一为 `temp/cache`，按总大小修剪，超出上限时淘汰最久未使用的。
 */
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
     * - `file_path`（默认，入站）：保留 `file_id` 原样，另写本地路径
     * - `file_id`（出站）：把 `file_id` 替换成本地路径
     *
     * 两个模式都会写 `file_path`，日志因此总能显示可点开的路径。
     *
     * @param {any} event 事件对象或 `{ type: 'message', message }` 形状的对象，就地改写
     * @param {((segment: any) => Promise<Buffer | null>) | null} [resolver]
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
     *
     * 只认缓存目录内的：目录外的路径需要拷进来，保证修剪能管到。
     * @param {Record<string, any>} data
     * @returns {string | null}
     */
    #cachedPathOf(data) {
        for (const candidate of [data.file_path, data.file_id]) {
            const local = localPathOf(candidate);
            if (!local || !existsSync(local)) continue;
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
