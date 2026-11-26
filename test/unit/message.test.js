import test from 'node:test';
import assert from 'node:assert/strict';
import { createSegment, seg, validateSegment, segmentAlt } from '../../src/shared/message/segment.js';
import {
    assertSupportedSegments,
    extractText,
    normalizeMessage,
    toAltMessage,
} from '../../src/shared/message/message.js';
import { ActionError } from '../../src/shared/errors.js';
import { RetCode } from '../../src/shared/retcode.js';

test('seg.text 生成标准消息段', () => {
    assert.deepEqual(seg.text('你好'), { type: 'text', data: { text: '你好' } });
});

test('seg.image 支持字符串与对象两种写法', () => {
    assert.deepEqual(seg.image('file-1'), { type: 'image', data: { file_id: 'file-1' } });
    assert.deepEqual(seg.image({ file_id: 'file-2', url: 'https://x' }), {
        type: 'image',
        data: { file_id: 'file-2', url: 'https://x' },
    });
});

test('seg.image 接受 Buffer / TypedArray，自动转 base64', () => {
    const buffer = Buffer.from('PNGDATA');
    assert.deepEqual(seg.image(buffer), {
        type: 'image',
        data: { file_id: `base64://${buffer.toString('base64')}` },
    });

    // 只取视图窗口内的字节：前面多余的部分不能混进结果
    const typed = new Uint8Array([0, 0, 65, 66]).subarray(2);
    assert.deepEqual(seg.image(typed), { type: 'image', data: { file_id: 'base64://QUI=' } });

    // 转换后的段能通过校验（Buffer 形态以前会抛「缺少 file_id」）
    assert.doesNotThrow(() => normalizeMessage([seg.image(buffer)]));
});

test('seg.image 拒绝非字符串非 Buffer', () => {
    assert.throws(() => seg.image(123), /需要 file_id 字符串、Buffer 或对象/);
    assert.throws(() => seg.image(null), /需要 file_id 字符串、Buffer 或对象/);
});

test('消息段 data 不得包含保留字段 type', () => {
    assert.throws(() => createSegment('text', { type: 'x' }), /保留字段 type/);
});

test('校验必填参数', () => {
    const bad = validateSegment({ type: 'text', data: {} });
    assert.equal(bad.ok, false);
    assert.equal(bad.retcode, RetCode.BAD_SEGMENT_DATA);

    const good = validateSegment({ type: 'text', data: { text: 'hi' } });
    assert.equal(good.ok, true);
    assert.equal(good.registered, true);
});

test('location 的经纬度必填（v12 标准段）', () => {
    const missing = validateSegment({ type: 'location', data: { title: '某地' } });
    assert.equal(missing.ok, false, '缺经纬度不应放行');
    assert.match(missing.message, /latitude/);

    const onlyLat = validateSegment({ type: 'location', data: { latitude: 30 } });
    assert.equal(onlyLat.ok, false, '只给纬度也不够');
    assert.match(onlyLat.message, /longitude/);

    const good = validateSegment({ type: 'location', data: { latitude: 30, longitude: 120 } });
    assert.equal(good.ok, true);
});

test('扩展消息段原样透传，不报错', () => {
    const result = validateSegment({ type: 'qq.face', data: { id: '1' } });
    assert.equal(result.ok, true);
    assert.equal(result.registered, false);
});

test('normalizeMessage 支持字符串、单段、数组', () => {
    assert.deepEqual(normalizeMessage('abc'), [seg.text('abc')]);
    assert.deepEqual(normalizeMessage(seg.text('a')), [seg.text('a')]);
    assert.deepEqual(normalizeMessage([seg.text('a'), seg.image('f')]), [seg.text('a'), seg.image('f')]);
    assert.deepEqual(normalizeMessage(undefined), []);
});

test('alt_message 文本原样拼接，其它段降级为占位', () => {
    const message = [seg.text('看图'), seg.image('f'), seg.mention('42')];
    assert.equal(toAltMessage(message), '看图[图片]@42');
    assert.equal(extractText(message), '看图');
});

test('segmentAlt 对未知类型有兜底', () => {
    assert.equal(segmentAlt({ type: 'unknown.seg', data: {} }), '[unknown.seg]');
});

test('能力校验：不支持的消息段抛 10005', () => {
    const message = [seg.text('hi'), seg.image('f')];
    assert.throws(
        () => assertSupportedSegments(message, new Set(['text'])),
        (error) => error instanceof ActionError && error.retcode === RetCode.UNSUPPORTED_SEGMENT
    );
    assert.doesNotThrow(() => assertSupportedSegments(message, new Set(['*'])));
});
