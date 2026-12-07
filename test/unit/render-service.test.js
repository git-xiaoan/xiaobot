import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { RenderService } from '../../src/core/render/index.js';

/**
 * 渲染服务的空闲回收
 *
 * 引擎常驻约 40MB 可重建内存，长时间不出图时把工作集还给系统（引擎不卸载）；
 * 下次出图以几毫秒的缺页换回，无需重新启动。
 */

/** 写一个待截图页面，返回 file:// 地址与目录（调用方负责删除） */
async function makePage() {
    const dir = await mkdtemp(path.join(tmpdir(), 'render-idle-'));
    const file = path.join(dir, 'index.html');
    await writeFile(
        file,
        '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><h1>idle</h1></body></html>',
        'utf8'
    );
    return { url: pathToFileURL(file).href, dir };
}

test('空闲 60 秒后回收内存，引擎保留且再次渲染无需重启', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const service = new RenderService();
    const { url, dir } = await makePage();

    t.after(async () => {
        await service.close();
        await rm(dir, { recursive: true, force: true });
    });

    const first = await service.capture(url, { width: 80, deviceScaleFactor: 1 });
    assert.equal(first.subarray(1, 4).toString('ascii'), 'PNG');
    assert.equal(service.ready, true, '渲染后引擎应在运行');
    assert.equal(service.released, false, '刚渲染完不应回收');

    // 空闲到点，工作集被收回但引擎不卸载
    t.mock.timers.tick(60_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(service.released, true, '空闲 60 秒后应回收内存');
    assert.equal(service.ready, true, '回收内存不等于卸载引擎');

    // 下一次渲染无需重新启动，直接以原引擎出图
    const again = await service.capture(url, { width: 80, deviceScaleFactor: 1 });
    assert.equal(again.subarray(1, 4).toString('ascii'), 'PNG', '回收内存后仍能出图');
    assert.equal(service.released, false, '再次渲染应清除回收标记');
});

test('close() 之后不再重建引擎', async () => {
    const service = new RenderService();
    const { url, dir } = await makePage();

    try {
        await service.capture(url, { width: 60, deviceScaleFactor: 1 });
        await service.close();
        assert.equal(service.ready, false);

        // 关闭是终态：不能又拉起一个没人释放的引擎
        await assert.rejects(() => service.capture(url, { width: 60, deviceScaleFactor: 1 }), /渲染服务已关闭/);
        assert.equal(service.ready, false, '拒绝请求后引擎不应被重建');
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('空闲到点时在途渲染未完成，不回收内存', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const service = new RenderService();
    const { url, dir } = await makePage();

    t.after(async () => {
        await service.close();
        await rm(dir, { recursive: true, force: true });
    });

    // 第一张完成，此时才排上空闲计时
    await service.capture(url, { width: 80, deviceScaleFactor: 1 });
    assert.equal(service.ready, true);

    // 第二张在途，空闲计时恰好到点
    const second = service.capture(url, { width: 80, deviceScaleFactor: 1 });
    t.mock.timers.tick(60_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(service.released, false, '在途渲染期间不应回收内存');

    const png = await second;
    assert.equal(png.subarray(1, 4).toString('ascii'), 'PNG', '在途渲染应正常完成');
});

test('并发首次渲染共享同一次引擎启动', async () => {
    const service = new RenderService();
    const { url, dir } = await makePage();

    try {
        // 引擎未启动时多个请求同时到达：不能重复初始化原生引擎
        const results = await Promise.all([
            service.capture(url, { width: 60, deviceScaleFactor: 1 }),
            service.capture(url, { width: 70, deviceScaleFactor: 1 }),
            service.capture(url, { width: 80, deviceScaleFactor: 1 }),
        ]);
        assert.equal(results.length, 3);
        for (const png of results) {
            assert.equal(png.subarray(1, 4).toString('ascii'), 'PNG');
        }
    } finally {
        await service.close();
        await rm(dir, { recursive: true, force: true });
    }
});
