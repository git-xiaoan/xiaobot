import path from 'node:path';

/**
 * 媒体类型判定
 *
 * 只做「这串字节/路径像什么文件」的推断，不碰磁盘与网络。
 */

/** 参与缓存的媒体段类型 */
export const MEDIA_TYPES = new Set(['image', 'voice', 'audio', 'video', 'file']);

/** 常见 MIME → 扩展名，用于文件名，便于直接双击查看 */
export const MIME_EXT = Object.freeze({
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

/** 段类型兜底扩展名 */
export function guessExt(type, name) {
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
