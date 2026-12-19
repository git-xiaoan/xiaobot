import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeTempDir } from '../helpers/temp-dir.js';
import { MediaCache } from '../../src/shared/media/cache.js';
import { decodeInline, localPathOf } from '../../src/shared/media/download.js';
import { sniffExt } from '../../src/shared/media/sniff.js';
import { Adapter } from '../../src/core/adapter/adapter.js';
import { toLogText, relativePathOf } from '../../src/shared/message/message.js';
import { CACHE_DIR, ROOT } from '../../src/shared/paths.js';
import { logger } from '../../src/shared/logger/logger.js';

test.before(() => logger.use({ write: () => {} }));

/** 1x1 PNG 的最小字节 */
const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
);

/** 造一个内容唯一的缓冲（用于去重与 LRU 区分） */
const uniqueBuffer = (tag) => Buffer.concat([PNG, Buffer.from(tag.repeat(4))]);

async function makeCache(options = {}) {
    const dir = await makeTempDir('media-cache-');
    return { dir, cache: new MediaCache({ dir, ...options }) };
}

// ── 缓存本体 ────────────────────────────────────────────────

test('resolver 返回的字节落盘，file_path 指向可读文件', async () => {
    const { dir, cache } = await makeCache();
    const event = { type: 'message', message: [{ type: 'image', data: { file_id: 'platform-id' } }] };
    await cache.attach(event, async () => PNG);

    const data = event.message[0].data;
    assert.ok(data.file_path.startsWith(dir), '应落在缓存目录内');
    assert.ok(existsSync(data.file_path), '文件应真实存在');
    assert.equal(readFileSync(data.file_path).length, PNG.length, '内容应完整');
    assert.equal(data.file_size, PNG.length, '应记录体积');
    assert.match(data.file_path, /\.png$/, `应按内容识别为 png：${data.file_path}`);
    assert.match(path.basename(data.file_path, '.png'), /^[0-9a-f]{64}$/, '文件名应为 sha256');
});

test('相同内容只产生一个文件', async () => {
    const { dir, cache } = await makeCache();
    const a = { type: 'message', message: [{ type: 'image', data: { file_id: 'a' } }] };
    const b = { type: 'message', message: [{ type: 'image', data: { file_id: 'b' } }] };
    await cache.attach(a, async () => PNG);
    await cache.attach(b, async () => PNG);

    assert.equal(a.message[0].data.file_path, b.message[0].data.file_path, '相同内容应指向同一文件');
    assert.equal(readdirSync(dir).length, 1, '只应产生一个文件');
});

// ── 出站模式（target: 'file_id'） ────────────────────────────

test('出站把插件给的路径 / URL / base64 统一成本地路径', async () => {
    const { dir, cache } = await makeCache();
    // 插件自有的文件，在缓存目录**之外**（模拟 temp/aichat-plugin/render/）
    const ownDir = await makeTempDir('plugin-owned-');
    const outside = path.join(ownDir, 'plugin-owned.png');
    writeFileSync(outside, PNG);

    const message = [
        { type: 'image', data: { file_id: outside } },
        { type: 'image', data: { file_id: `base64://${PNG.toString('base64')}` } },
    ];
    await cache.attach({ type: 'message', message }, null, { target: 'file_id' });

    // 缓存目录外的文件被拷入统一目录
    assert.ok(message[0].data.file_id.startsWith(dir), '应落到缓存目录');
    assert.ok(existsSync(message[0].data.file_id));
    // base64 解码后落盘，与上面同内容 → 同一文件
    assert.equal(message[1].data.file_id, message[0].data.file_id, '同内容应命中同一文件');
    assert.equal(message[0].data.file_path, message[0].data.file_id, 'file_path 同步写入，日志可显示');
});

test('出站不传 resolver 时用内置解析', async () => {
    const { cache } = await makeCache();
    const message = [{ type: 'image', data: { file_id: `data:image/png;base64,${PNG.toString('base64')}` } }];
    await cache.attach({ type: 'message', message }, null, { target: 'file_id' });

    assert.ok(message[0].data.file_id, 'data URL 应被解码并落盘');
    assert.ok(existsSync(message[0].data.file_id));
});

test('已在缓存目录内的文件不重复拷贝', async () => {
    const { dir, cache } = await makeCache();
    // 先入站缓存一份
    const inbound = { type: 'message', message: [{ type: 'image', data: { file_id: 'x' } }] };
    await cache.attach(inbound, async () => PNG);
    const cached = inbound.message[0].data.file_path;

    // 出站转发同一段落：直接复用，不新增文件
    const outbound = { type: 'message', message: [{ type: 'image', data: { file_id: cached } }] };
    await cache.attach(outbound, null, { target: 'file_id' });
    assert.equal(outbound.message[0].data.file_id, cached);
    assert.equal(readdirSync(dir).length, 1, '不应新增副本');
});

test('出站拿不到字节时保留插件原值', async () => {
    const { cache } = await makeCache();
    const message = [{ type: 'image', data: { file_id: 'platform-file-id' } }];
    await cache.attach({ type: 'message', message }, null, { target: 'file_id' });
    assert.equal(message[0].data.file_id, 'platform-file-id', '无法解析时原样保留');
});

test('resolver 拿不到字节时保持原样', async () => {
    const { cache } = await makeCache();
    const event = { type: 'message', message: [{ type: 'image', data: { file_id: 'platform-id' } }] };
    await cache.attach(event, async () => null);

    const data = event.message[0].data;
    assert.equal(data.file_id, 'platform-id', 'file_id 不应被改写');
    assert.equal(data.file_path, undefined, '拿不到字节就不写 file_path');
});

test('resolver 抛错不阻断，其它段照常处理', async () => {
    const { cache } = await makeCache();
    const event = {
        type: 'message',
        message: [
            { type: 'image', data: { file_id: 'boom' } },
            { type: 'image', data: { file_id: 'ok' } },
        ],
    };
    await cache.attach(event, async (segment) => {
        if (segment.data.file_id === 'boom') throw new Error('下载失败');
        return PNG;
    });

    assert.equal(event.message[0].data.file_path, undefined, '失败段应降级');
    assert.ok(event.message[1].data.file_path, '成功段应落盘');
});

test('已有的本地路径直接复用，不再拷贝', async () => {
    const { dir, cache } = await makeCache();
    const abs = path.join(dir, 'already.png');
    writeFileSync(abs, PNG);

    const plain = { type: 'message', message: [{ type: 'image', data: { file_id: abs } }] };
    await cache.attach(plain, async () => PNG);
    assert.equal(plain.message[0].data.file_path, abs);

    const withScheme = { type: 'message', message: [{ type: 'image', data: { file_id: `file://${abs}` } }] };
    await cache.attach(withScheme, async () => PNG);
    assert.equal(withScheme.message[0].data.file_path, abs);
    assert.equal(readdirSync(dir).length, 1, '不应新增副本');
});

test('非消息事件、非媒体段、已缓存段都跳过', async () => {
    const { cache } = await makeCache();
    let calls = 0;
    const resolver = async () => {
        calls += 1;
        return PNG;
    };

    await cache.attach({ type: 'notice', detail_type: 'friend_increase' }, resolver);
    await cache.attach({ type: 'message', message: [{ type: 'text', data: { text: 'hi' } }] }, resolver);
    await cache.attach({ type: 'message', message: [{ type: 'image', data: { file_path: '/x.png' } }] }, resolver);
    assert.equal(calls, 0, '这些情况不应调用 resolver');
});

test('超出单文件上限时不缓存', async () => {
    const { cache } = await makeCache({ maxFileMb: 0.000001 });
    const event = { type: 'message', message: [{ type: 'image', data: { file_id: 'x' } }] };
    await cache.attach(event, async () => PNG);
    assert.equal(event.message[0].data.file_path, undefined, '超过上限应跳过');
});

test('超过总上限时按最久未使用淘汰', async () => {
    const { dir, cache } = await makeCache({ maxMb: 10 });
    const files = [];
    for (const tag of ['A', 'B', 'C']) {
        const event = { type: 'message', message: [{ type: 'image', data: { file_id: tag } }] };
        await cache.attach(event, async () => uniqueBuffer(tag));
        files.push(event.message[0].data.file_path);
    }
    assert.equal(readdirSync(dir).length, 3, '写入阶段不应误删');

    // A 最旧、C 最新，让 LRU 顺序可判定
    const now = Date.now();
    utimesSync(files[0], new Date(now - 3000), new Date(now - 3000));
    utimesSync(files[1], new Date(now - 2000), new Date(now - 2000));
    utimesSync(files[2], new Date(now), new Date(now));

    const small = new MediaCache({ dir, maxMb: 0.0002 });
    assert.ok(small.prune() >= 1, '应至少淘汰一个文件');
    const left = readdirSync(dir);
    assert.ok(!left.includes(path.basename(files[0])), '最久未使用的应先被删除');
    assert.ok(left.includes(path.basename(files[2])), '最新写入的应保留');
});

test('未超上限时不删除；目录不存在时修剪返回 0', async () => {
    const { dir, cache } = await makeCache({ maxMb: 100 });
    const event = { type: 'message', message: [{ type: 'image', data: { file_id: 'x' } }] };
    await cache.attach(event, async () => PNG);
    assert.equal(cache.prune(), 0);
    assert.equal(readdirSync(dir).length, 1);

    const missing = new MediaCache({ dir: path.join(dir, 'not-exists') });
    assert.equal(missing.prune(), 0);
});

test('不启用时是无操作', async () => {
    const dir = await makeTempDir('media-cache-off-');
    const cache = new MediaCache({ dir, enabled: false });
    const event = { type: 'message', message: [{ type: 'image', data: { file_id: 'x' } }] };
    await cache.attach(event, async () => PNG);
    assert.equal(event.message[0].data.file_path, undefined);
});

// ── 工具函数 ────────────────────────────────────────────────

test('decodeInline 解码 base64:// 与 data: URL', () => {
    const payload = PNG.toString('base64');
    assert.equal(decodeInline(`base64://${payload}`)?.length, PNG.length);
    assert.equal(decodeInline(`data:image/png;base64,${payload}`)?.length, PNG.length);
    assert.equal(decodeInline('https://x/a.png'), null, '非内嵌形态返回 null');
    assert.equal(decodeInline(''), null);
});

test('file:// URL 按平台还原成本地路径', () => {
    const target = path.join(ROOT, 'temp', 'cache', 'a.png');
    // pathToFileURL 生成标准形式：Windows 是 file:///D:/...，不能手工切掉前缀
    const url = pathToFileURL(target).href;

    assert.equal(path.resolve(localPathOf(url)), path.resolve(target), '往返必须一致');
    assert.equal(localPathOf(path.join(ROOT, 'a.png')), path.join(ROOT, 'a.png'), '绝对路径原样返回');
    assert.equal(localPathOf('rel/a.png'), null, '相对路径不认');
    assert.equal(localPathOf('file://'), null, '非法 URL 返回 null');
});

test('sniffExt 按魔数识别常见类型', () => {
    assert.equal(sniffExt(PNG), '.png');
    assert.equal(sniffExt(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), '.jpg');
    assert.equal(sniffExt(Buffer.from([0x47, 0x49, 0x46, 0x38])), '.gif');
    assert.equal(sniffExt(Buffer.from([1, 2, 3])), '');
});

test('toLogText 把媒体段换成可点开的来源', () => {
    const root = path.join(ROOT, 'temp', 'cache', 'a.png');
    // 有 file_path：显示相对项目根的路径
    assert.equal(toLogText([{ type: 'image', data: { file_path: root } }]), '[temp/cache/a.png]');
    // 插件直接给绝对路径
    assert.equal(toLogText([{ type: 'image', data: { file_id: root } }]), '[temp/cache/a.png]');
    // file:// 前缀
    assert.equal(toLogText([{ type: 'image', data: { file_id: `file://${root}` } }]), '[temp/cache/a.png]');
    // 远程直链原样给出
    assert.equal(toLogText([{ type: 'image', data: { file_id: 'https://x/a.png' } }]), '[https://x/a.png]');
    // 拿不到来源时退回占位
    assert.equal(toLogText([{ type: 'image', data: { file_id: 'platform-id' } }]), '[图片]');
    // 文本段照常
    assert.equal(toLogText([{ type: 'text', data: { text: '你好' } }]), '你好');
    // 多段拼接保持顺序
    assert.equal(
        toLogText([
            { type: 'text', data: { text: '看图' } },
            { type: 'image', data: { file_path: root } },
        ]),
        '看图[temp/cache/a.png]'
    );
});

test('relativePathOf 项目外保持绝对路径', () => {
    const inside = path.join(ROOT, 'data', 'a.json');
    assert.equal(relativePathOf(inside), 'data/a.json');
    assert.equal(relativePathOf('D:/outside/a.json'), 'D:/outside/a.json');
});

// ── 适配器基类 ──────────────────────────────────────────────

/** 构造一个最小可用的适配器，上下文只记事件 */
function makeAdapter(mediaOptions = {}, config = {}) {
    /** @type {any[]} */
    const emitted = [];
    const context = { emit: async (event) => emitted.push(event) };
    const adapter = new Adapter({
        id: 'test',
        config,
        context,
        cacheConfig: { enabled: true, maxMb: 64, maxFileMb: 8, ...mediaOptions },
    });
    return { adapter, emitted };
}

test('基类 downloadMedia 处理内嵌与 data URL', async () => {
    const { adapter } = makeAdapter();
    const payload = PNG.toString('base64');
    assert.equal(
        (await adapter.downloadMedia({ type: 'image', data: { file_id: `base64://${payload}` } }))?.length,
        PNG.length
    );
    assert.equal(
        (await adapter.downloadMedia({ type: 'image', data: { file_id: `data:image/png;base64,${payload}` } }))?.length,
        PNG.length
    );
});

test('基类 downloadMedia 对平台编号返回 null', async () => {
    const { adapter } = makeAdapter();
    assert.equal(await adapter.downloadMedia({ type: 'image', data: { file_id: 'AgACAgIAAToken' } }), null);
});

test('基类 downloadMedia 读取本地路径的媒体并拷入缓存', async () => {
    const { adapter, emitted } = makeAdapter();
    const source = await makeTempDir('local-media-');
    const local = path.join(source, 'uigf.json');
    writeFileSync(local, '{"info":{}}');

    const event = { type: 'message', message: [{ type: 'file', data: { file_id: local } }] };
    await adapter.emit(event);

    const data = emitted[0].message[0].data;
    assert.ok(data.file_path, '应拷入缓存并回填 file_path');
    assert.ok(
        path.resolve(data.file_path).startsWith(path.resolve(CACHE_DIR) + path.sep),
        `应落在缓存目录内：${data.file_path}`
    );
    assert.notEqual(data.file_path, local, '应使用缓存副本而不是原始路径');
    assert.equal(readFileSync(data.file_path, 'utf8'), '{"info":{}}');
});

test('adapter.emit 落盘后再上抛，插件拿到 file_path', async () => {
    const { adapter, emitted } = makeAdapter();
    const event = {
        type: 'message',
        message: [{ type: 'image', data: { file_id: `base64://${PNG.toString('base64')}` } }],
    };
    await adapter.emit(event);

    assert.equal(emitted.length, 1, '应上抛一次');
    assert.ok(emitted[0].message[0].data.file_path, '上抛的事件应带本地路径');
    assert.equal(emitted[0].message[0].data.file_id, `base64://${PNG.toString('base64')}`, 'file_id 保持原样');
});

test('缓存关闭时 adapter.emit 直接上抛', async () => {
    const { adapter, emitted } = makeAdapter({ enabled: false });
    const event = {
        type: 'message',
        message: [{ type: 'image', data: { file_id: `base64://${PNG.toString('base64')}` } }],
    };
    await adapter.emit(event);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].message[0].data.file_path, undefined);
});
