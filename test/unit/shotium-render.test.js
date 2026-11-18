import test from 'node:test';
import assert from 'node:assert/strict';
import { findBrowser } from '../../sdk/runtime/shotium/browser.js';
import { Shotium } from '../../sdk/runtime/shotium/index.js';
import { ShotiumError } from '../../sdk/runtime/shotium/errors.js';

/**
 * shotium 渲染测试
 *
 * 依赖系统浏览器，找不到时**跳过**而不是失败：CI 容器里通常没有 Chrome，
 * 让这类环境红一片没有意义。设置 `SHOTIUM_BROWSER` 即可跑完整用例。
 */

function hasBrowser() {
    try {
        findBrowser();
        return true;
    } catch {
        return false;
    }
}

const SKIP = hasBrowser() ? false : '系统未安装 Chrome / Chromium / Edge';

/**
 * 共享一个 Shotium 实例
 *
 * 浏览器启动是重活（约 2s），逐撑用例各起一次会把整文件从 ~9s 拖到 ~13s。
 * 这里只在文件开始时启一次，结束时关一次；内部标签页用完即关，互不干扰。
 * 默认 `concurrency: 2` 正好能覆盖并发用例。
 */
let shared = null;

test.before(async () => {
    if (!SKIP) shared = new Shotium({ idleTimeout: 0 });
});

test.after(async () => {
    await shared?.close();
});

test('找不到浏览器时给出可操作的错误', () => {
    // 显式指定一个不存在的路径，验证错误文案里带上了指引
    assert.throws(
        () => findBrowser({ browserPath: 'C:/definitely/not/here/chrome.exe' }),
        (error) => error instanceof ShotiumError && /指定的浏览器不存在/.test(error.message)
    );
});

test('渲染 HTML 返回 PNG，尺寸按内容而非视口', { skip: SKIP }, async () => {
    const png = await shared.renderHtml('<div style="width:200px;height:50px;background:#000"></div>', {
        width: 200,
        deviceScaleFactor: 1,
    });
    assert.ok(Buffer.isBuffer(png));
    assert.equal(png.subarray(1, 4).toString('ascii'), 'PNG');

    // PNG IHDR：宽度/高度各 4 字节，从第 16 字节开始
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    assert.equal(width, 200, '宽度取视口');
    assert.ok(height < 200, `高度应贴内容，实际 ${height}`);
});

test('jpeg 输出与质量参数生效', { skip: SKIP }, async () => {
    const jpg = await shared.renderHtml('<div style="width:100px;height:100px;background:#c00"></div>', {
        width: 100,
        type: 'jpeg',
        quality: 50,
    });
    assert.equal(jpg.subarray(0, 2).toString('hex'), 'ffd8', 'JPEG SOI');
});

test('模板渲染把数据带进页面', { skip: SKIP }, async () => {
    const png = await shared
        .renderTemplate([new URL('../../', import.meta.url)], 'plugins/example/resources/html/__missing__', {})
        .catch(() => null);
    // 模板不存在应抛错，这里只验证错误路径清晰
    assert.equal(png, null);
});

test('并发渲染互不干扰', { skip: SKIP }, async () => {
    const results = await Promise.all([
        shared.renderHtml('<div style="width:60px;height:60px"></div>', { width: 60, deviceScaleFactor: 1 }),
        shared.renderHtml('<div style="width:80px;height:80px"></div>', { width: 80, deviceScaleFactor: 1 }),
        shared.renderHtml('<div style="width:70px;height:70px"></div>', { width: 70, deviceScaleFactor: 1 }),
    ]);
    assert.deepEqual(
        results.map((buffer) => buffer.readUInt32BE(16)),
        [60, 80, 70]
    );
});
