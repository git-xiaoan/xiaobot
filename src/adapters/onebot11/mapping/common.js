/**
 * OneBot v11 映射：公共工具
 *
 * CQ 码转义、ID 归一化。纯函数，被 inbound / outbound 共用。
 */
import { nowSeconds } from '../../../shared/util.js';

// ── 基础工具 ────────────────────────────────────────────────

const CQ_ESCAPE = [
    ['&#91;', '['],
    ['&#93;', ']'],
    ['&#44;', ','],
    ['&amp;', '&'],
];

function unescapeCq(text) {
    let result = text;
    for (const [from, to] of CQ_ESCAPE) {
        result = result.split(from).join(to);
    }
    return result;
}

/** 转义 CQ 码里的保留字符，供出站序列化使用 */
export function escapeCq(text) {
    return text.replace(/&/g, '&amp;').replace(/\[/g, '&#91;').replace(/\]/g, '&#93;').replace(/,/g, '&#44;');
}

/** 把 v11 的整数 ID 统一转为字符串，避免精度丢失 */
export function toId(value) {
    if (value === undefined || value === null) return '';
    return String(value);
}

/** v11 时间为整数秒 */
export function toSeconds(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : nowSeconds();
}

/**
 * 解析 CQ 码字符串
 * @param {string} text
 * @returns {Array<{ type: string, data: Record<string, string> }>}
 */
export function parseCqString(text) {
    const segments = [];
    const pattern = /\[CQ:([A-Za-z0-9_.-]+)((?:,[^\]]*)?)\]/g;
    let lastIndex = 0;
    let match;

    while ((match = pattern.exec(text)) !== null) {
        if (match.index > lastIndex) {
            const plain = unescapeCq(text.slice(lastIndex, match.index));
            if (plain) segments.push({ type: 'text', data: { text: plain } });
        }

        const data = {};
        const body = match[2].replace(/^,/, '');
        if (body) {
            for (const pair of body.split(',')) {
                const index = pair.indexOf('=');
                if (index < 0) continue;
                const key = pair.slice(0, index).trim();
                const value = pair.slice(index + 1);
                if (key) data[key] = unescapeCq(value);
            }
        }
        segments.push({ type: match[1], data });
        lastIndex = match.index + match[0].length;
    }

    if (lastIndex < text.length) {
        const plain = unescapeCq(text.slice(lastIndex));
        if (plain) segments.push({ type: 'text', data: { text: plain } });
    }
    return segments;
}
