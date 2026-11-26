import { RetCode } from '../retcode.js';

/**
 * 消息段注册表
 *
 * OneBot v12 允许扩展消息段，因此注册表只负责「已知类型」的结构校验与替代表示；
 * 未注册的类型按扩展消息段原样透传，不报错。
 *
 * @typedef {Object} SegmentSpec
 * @property {string[]} [required] 必填参数名
 * @property {(data: Record<string, any>) => string} alt 替代表示（alt_message 用）
 */

/** @type {Map<string, SegmentSpec>} */
const specs = new Map();

/**
 * 注册或覆盖一个消息段类型
 * @param {string} type
 * @param {SegmentSpec} spec
 */
export function registerSegment(type, spec) {
    if (typeof type !== 'string' || !type) throw new TypeError('消息段类型必须是非空字符串');
    if (!spec || typeof spec.alt !== 'function') throw new TypeError(`消息段 ${type} 缺少 alt 函数`);
    specs.set(type, { required: spec.required ?? [], alt: spec.alt });
}

// ── 标准消息段 ──────────────────────────────────────────────
// 见 https://12.onebot.dev/interface/message/segments/

registerSegment('text', {
    required: ['text'],
    alt: (data) => String(data.text ?? ''),
});

registerSegment('mention', {
    required: ['user_id'],
    alt: (data) => `@${data.user_id}`,
});

registerSegment('mention_all', {
    alt: () => '@全体成员',
});

registerSegment('image', {
    required: ['file_id'],
    alt: () => '[图片]',
});

registerSegment('voice', {
    required: ['file_id'],
    alt: () => '[语音]',
});

registerSegment('audio', {
    required: ['file_id'],
    alt: () => '[音频]',
});

registerSegment('video', {
    required: ['file_id'],
    alt: () => '[视频]',
});

registerSegment('file', {
    required: ['file_id'],
    alt: (data) => (data.name ? `[文件:${data.name}]` : '[文件]'),
});

registerSegment('location', {
    // v12 规定经纬度必填；缺了当地图卡顿处理没有意义
    required: ['latitude', 'longitude'],
    alt: (data) => (data.title ? `[位置:${data.title}]` : '[位置]'),
});

registerSegment('reply', {
    required: ['message_id'],
    alt: () => '[回复]',
});

// ── 构造与校验 ──────────────────────────────────────────────

/**
 * 构造一个消息段
 * @param {string} type
 * @param {Record<string, any>} [data]
 */
export function createSegment(type, data = {}) {
    if (typeof type !== 'string' || !type) throw new TypeError('消息段类型必须是非空字符串');
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
        throw new TypeError(`消息段 ${type} 的 data 必须是对象`);
    }
    if ('type' in data) throw new TypeError(`消息段 ${type} 的 data 不得包含保留字段 type`);
    return { type, data };
}

/**
 * 校验消息段结构
 *
 * 结构（对象、type、data）对**所有**类型都检查；必填参数只对已注册类型检查，
 * 未注册的扩展消息段原样透传。
 *
 * @param {unknown} segment
 * @returns {{ ok: true, segment: { type: string, data: Record<string, any> }, registered: boolean }
 *   | { ok: false, retcode: number, message: string }}
 */
export function validateSegment(segment) {
    if (segment === null || typeof segment !== 'object' || Array.isArray(segment)) {
        return { ok: false, retcode: RetCode.BAD_SEGMENT_DATA, message: '消息段必须是对象' };
    }
    const { type, data } = /** @type {any} */ (segment);
    if (typeof type !== 'string' || !type) {
        return { ok: false, retcode: RetCode.BAD_SEGMENT_DATA, message: '消息段缺少 type 字段' };
    }
    if (data !== undefined && (data === null || typeof data !== 'object' || Array.isArray(data))) {
        return { ok: false, retcode: RetCode.BAD_SEGMENT_DATA, message: `消息段 ${type} 的 data 必须是对象` };
    }
    const payload = data ?? {};
    if ('type' in payload) {
        return { ok: false, retcode: RetCode.BAD_SEGMENT_DATA, message: `消息段 ${type} 的 data 不得包含 type` };
    }

    const spec = specs.get(type);
    if (!spec) return { ok: true, segment: { type, data: payload }, registered: false };

    for (const field of spec.required) {
        if (payload[field] === undefined || payload[field] === null) {
            return {
                ok: false,
                retcode: RetCode.BAD_SEGMENT_DATA,
                message: `消息段 ${type} 缺少必填参数 ${field}`,
            };
        }
    }
    return { ok: true, segment: { type, data: payload }, registered: true };
}

/** 消息段的替代表示 */
export function segmentAlt(segment) {
    const type = segment?.type;
    if (typeof type !== 'string' || !type) return '[未知消息段]';
    const spec = specs.get(type);
    if (!spec) return `[${type}]`;
    try {
        return spec.alt(segment.data ?? {});
    } catch {
        return `[${type}]`;
    }
}

// ── 便捷构造器 ──────────────────────────────────────────────
// 附件类支持三种写法：
// - `seg.image('file-id')`            原样作为 file_id
// - `seg.image({ file_id: '…' })`     原样透传
// - `seg.image(Buffer.from(…))`       自动转 `base64://`（渲染结果最常用）

function fileData(input) {
    // Buffer / TypedArray 转 base64（必须先判断，否则会被当成普通对象展开）
    if (ArrayBuffer.isView(input)) {
        const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
        return { file_id: `base64://${bytes.toString('base64')}` };
    }
    if (typeof input === 'string') return { file_id: input };
    if (input && typeof input === 'object') return { ...input };
    throw new TypeError('文件类消息段需要 file_id 字符串、Buffer 或对象');
}

export const seg = Object.freeze({
    text: (text) => createSegment('text', { text: String(text ?? '') }),
    mention: (userId) => createSegment('mention', { user_id: String(userId) }),
    mentionAll: () => createSegment('mention_all'),
    image: (input) => createSegment('image', fileData(input)),
    voice: (input) => createSegment('voice', fileData(input)),
    audio: (input) => createSegment('audio', fileData(input)),
    video: (input) => createSegment('video', fileData(input)),
    file: (input) => createSegment('file', fileData(input)),
    location: (data) => createSegment('location', { ...data }),
    reply: (messageId, userId) =>
        createSegment(
            'reply',
            userId === undefined
                ? { message_id: String(messageId) }
                : { message_id: String(messageId), user_id: String(userId) }
        ),
});
