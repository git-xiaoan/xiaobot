import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Shotium, ShotiumError } from '../../sdk/runtime/shotium/index.js';

/** 仓库根目录（模板根用字符串路径，引擎的 template.js 不接受 URL 对象） */
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/**
 * shotium 渲染测试
 *
 * 引擎是 `@shotkit/shotium` 的原生内核，不依赖系统浏览器，因此没有 skip 分支——
 * 平台二进制缺失时应当直接失败（那是部署问题，不能被跳过掩盖）。
 */

/** 读 PNG 尺寸（IHDR 固定在偏移 12，宽高在 16/20） */
function sizeOf(png) {
    return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/** 共享实例：引擎启动是重活，整个文件只起一次 */
let shared = null;

test.before(() => {
    shared = new Shotium();
});

test.after(async () => {
    await shared?.close();
});

test('渲染 HTML 返回 PNG，高度按内容而非视口', async () => {
    const png = await shared.renderHtml('<div style="width:200px;height:50px;background:#000"></div>', {
        width: 200,
        deviceScaleFactor: 1,
    });
    assert.ok(Buffer.isBuffer(png), '应返回 Buffer');
    assert.equal(png.subarray(1, 4).toString('ascii'), 'PNG');

    const { width, height } = sizeOf(png);
    assert.equal(width, 200, '宽度取视口');
    // 引擎的 fullPage 会把内容补到视口高度，实现里用两趟测量避免这一点
    assert.ok(height < 200, `高度应贴内容，实际 ${height}`);
});

test('deviceScaleFactor 放大输出像素', async () => {
    const html = '<div style="width:100px;height:40px;background:#333"></div>';
    const one = await shared.renderHtml(html, { width: 100, deviceScaleFactor: 1 });
    const two = await shared.renderHtml(html, { width: 100, deviceScaleFactor: 2 });

    assert.equal(sizeOf(one).width, 100);
    assert.equal(sizeOf(two).width, 200, '二倍图宽度翻倍');
    assert.equal(sizeOf(two).height, sizeOf(one).height * 2, '二倍图高度同样翻倍');
});

test('jpeg 输出与质量参数生效', async () => {
    const jpg = await shared.renderHtml('<div style="width:100px;height:100px;background:#c00"></div>', {
        width: 100,
        type: 'jpeg',
        quality: 50,
        deviceScaleFactor: 1,
    });
    assert.equal(jpg.subarray(0, 2).toString('hex'), 'ffd8', 'JPEG SOI');
});

test('PNG 不接受 quality 参数（探针那一趟必须不带）', async () => {
    // 引擎对 png 传 quality 会直接报错，实现里探针渲染因此显式排除它
    const png = await shared.renderHtml('<h1>png</h1>', { width: 200, quality: 80, deviceScaleFactor: 1 });
    assert.equal(png.subarray(1, 4).toString('ascii'), 'PNG');
});

test('模板不存在时错误清晰', async () => {
    await assert.rejects(
        () => shared.renderTemplate([REPO_ROOT], 'no/such/template', {}),
        (error) => error instanceof ShotiumError && /找不到模板/.test(error.message)
    );
});

test('并发渲染互不干扰', async () => {
    const results = await Promise.all([
        shared.renderHtml('<div style="width:60px;height:60px"></div>', { width: 60, deviceScaleFactor: 1 }),
        shared.renderHtml('<div style="width:80px;height:80px"></div>', { width: 80, deviceScaleFactor: 1 }),
        shared.renderHtml('<div style="width:70px;height:70px"></div>', { width: 70, deviceScaleFactor: 1 }),
    ]);
    assert.deepEqual(
        results.map((buffer) => buffer.readUInt32BE(16)),
        [60, 80, 70],
        '并发时各自的宽度不能串'
    );
});

test('renderHtml 拒绝非字符串', async () => {
    await assert.rejects(() => shared.renderHtml(null), /需要 HTML 字符串/);
});
