import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeInline, downloadUrl } from '../../../shared/media/download.js';
import { extFromUrl, sniffExt } from '../../../shared/media/sniff.js';
import { ROOT } from '../../../shared/paths.js';

/** 单个文件上限：控制台调试用，避免把超大文件塞进事件 */
const MAX_BYTES = 16 * 1024 * 1024;

/** 扩展名 → 消息段类型；不在表里的一律当普通文件 */
const TYPE_OF_EXT = {
    '.png': 'image',
    '.jpg': 'image',
    '.jpeg': 'image',
    '.gif': 'image',
    '.webp': 'image',
    '.bmp': 'image',
    '.amr': 'voice',
    '.silk': 'voice',
    '.mp3': 'audio',
    '.wav': 'audio',
    '.ogg': 'audio',
    '.flac': 'audio',
    '.m4a': 'audio',
    '.aac': 'audio',
    '.mp4': 'video',
    '.webm': 'video',
    '.mov': 'video',
    '.mkv': 'video',
    '.avi': 'video',
};

/** 正文里的文件标记：`[路径|URL]`，不跨行、不嵌套 */
const MARKER = /\[([^[\]\r\n]+)\]/g;

/**
 * 把正文解析成消息段
 *
 * `你好，[temp/cache/a.png]，这是我的照片` →
 * `[{text:'你好，'}, {image}, {text:'，这是我的照片'}]`
 *
 * 方括号里的内容必须是**能读到的文件**才转成媒体段（相对路径按项目根解析）；
 * 认不出来的（普通链接、不存在的文件）原样留在正文里，不当成标记。
 *
 * @param {string} text
 * @returns {Promise<Array<{ type: string, data: Record<string, any> }>>}
 */
export async function parseBody(text) {
    const raw = String(text ?? '');
    if (!raw.trim()) return [];

    const segments = [];
    let cursor = 0;

    for (const match of raw.matchAll(MARKER)) {
        const segment = await segmentOf(match[1]);
        if (!segment) continue; // 认不出来就留在正文里
        const before = raw.slice(cursor, match.index);
        if (before) segments.push({ type: 'text', data: { text: before } });
        segments.push(segment);
        cursor = match.index + match[0].length;
    }

    // 一个文件标记都没命中：整段当文本
    if (!segments.length) return [{ type: 'text', data: { text: raw } }];

    const tail = raw.slice(cursor);
    if (tail) segments.push({ type: 'text', data: { text: tail } });
    return segments;
}

/**
 * 标记内容 → 媒体段；读不到或不像文件时返回 null
 * @param {string} source
 */
async function segmentOf(source) {
    const resolved = candidate(source.trim());
    if (!resolved) return null;

    const buffer = await readBytes(resolved);
    if (!buffer || buffer.length > MAX_BYTES) return null;

    const ext = extOf(resolved) || sniffExt(buffer);
    const type = TYPE_OF_EXT[ext] ?? 'file';

    const data = { file_id: `base64://${buffer.toString('base64')}` };
    // 名字参与插件侧的标记与落盘命名
    const name = nameOf(resolved);
    if (name) data.name = name;

    return { type, data };
}

/**
 * 判断标记内容是否指一个文件，返回归一后的来源
 *
 * 正文里的 `[https://…]` 多半是链接而不是文件，因此只有带扩展名才认。
 * @param {string} text
 */
function candidate(text) {
    if (!text) return '';
    if (/^(base64:\/\/|data:)/i.test(text)) return decodeInline(text) ? text : '';

    if (/^https?:\/\//i.test(text)) {
        try {
            return path.extname(new URL(text).pathname) ? text : '';
        } catch {
            return '';
        }
    }

    const local = localPathOf(text);
    if (!local) return '';
    try {
        return statSync(local).isFile() ? local : '';
    } catch {
        return '';
    }
}

/** 按来源取字节：内嵌 base64 / http(s) 下载 / 本地路径直读 */
async function readBytes(source) {
    const inline = decodeInline(source);
    if (inline) return inline;

    if (/^https?:\/\//i.test(source)) {
        const result = await downloadUrl(source, { maxBytes: MAX_BYTES });
        return result?.buffer ?? null;
    }

    try {
        return readFileSync(source);
    } catch {
        return null;
    }
}

/** 来源的扩展名（本地路径直接用，URL 走固定白名单） */
function extOf(source) {
    if (/^https?:\/\//i.test(source)) return extFromUrl(source);
    return path.extname(source).toLowerCase();
}

/** `file://` → 本地路径；其余按项目根解析 */
function localPathOf(source) {
    if (/^file:\/\//i.test(source)) {
        try {
            return fileURLToPath(source);
        } catch {
            return '';
        }
    }
    return path.resolve(ROOT, source);
}

/** 显示名：本地取文件名，URL 取路径末段 */
function nameOf(source) {
    if (/^https?:\/\//i.test(source)) {
        try {
            return decodeURIComponent(path.basename(new URL(source).pathname)) || '';
        } catch {
            return '';
        }
    }
    return path.basename(source);
}
