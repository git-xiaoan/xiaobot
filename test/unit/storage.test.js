import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { makeTempDir } from '../helpers/temp-dir.js';
import { PluginStorage } from '../../sdk/runtime/storage/index.js';
import { logger } from '../../src/shared/logger/logger.js';

/**
 * 插件数据目录与 JSON 文件
 *
 * 核心约束：一份数据一个文件，路径相对数据目录且必须留在目录内；
 * 写盘原子、损坏不覆盖、读写都走副本。
 */

/** 静默日志，避免测试输出污染 */
test.before(() => logger.use({ write: () => {} }));

/** 建一个隔离的数据目录，用完自己删 */
async function makeStorage(t) {
    const dir = await makeTempDir('storage-');
    t.after(() => rm(dir, { recursive: true, force: true }));
    return { dir, storage: new PluginStorage({ dir }) };
}

test('平铺文件：读写与删除', async (t) => {
    const { dir, storage } = await makeStorage(t);
    const file = storage.file('accounts');

    assert.equal(file.file, path.join(dir, 'accounts.json'));
    assert.equal(file.name, 'accounts');
    assert.equal(file.exists(), false);
    assert.deepEqual(file.read(), {}, '文件不存在时给空表');
    assert.equal(file.exists(), false, '读取不该顺手建文件');

    file.write({ u1: { ltuid: '1' } });
    assert.equal(file.exists(), true);
    assert.deepEqual(JSON.parse(readFileSync(file.file, 'utf8')), { u1: { ltuid: '1' } });

    file.remove();
    assert.equal(file.exists(), false);
});

test('多级路径：中间目录自动创建', async (t) => {
    const { dir, storage } = await makeStorage(t);
    const file = storage.file('messages/10001');

    assert.equal(file.file, path.join(dir, 'messages', '10001.json'), '多级路径应落到子目录');
    assert.equal(file.name, 'messages/10001');

    file.write({ text: 'hi' });
    assert.deepEqual(JSON.parse(readFileSync(file.file, 'utf8')), { text: 'hi' }, '写入时应自动建中间目录');
    assert.deepEqual(storage.file('messages/10001').read(), { text: 'hi' });
});

test('多级路径：同名叶子文件互不干扰', async (t) => {
    const { storage } = await makeStorage(t);
    storage.file('a/x').write({ where: 'a' });
    storage.file('b/x').write({ where: 'b' });

    assert.deepEqual(storage.file('a/x').read(), { where: 'a' }, '不同目录下的同名文件必须各自独立');
    assert.deepEqual(storage.file('b/x').read(), { where: 'b' });
});

test('名字归一：剥 .json、剪尾随点、兼容反斜杠', async (t) => {
    const { storage } = await makeStorage(t);
    const file = storage.file('  messages\\10001.json  ');
    assert.equal(file.name, 'messages/10001');
    assert.ok(file.file.endsWith(path.join('messages', '10001.json')));
});

test('名字统一转小写：大小写不同拿到同一个句柄', async (t) => {
    const { dir, storage } = await makeStorage(t);
    const upper = storage.file('Messages/ABC');
    assert.equal(upper.name, 'messages/abc', '归一后应是小写');
    assert.equal(upper.file, path.join(dir, 'messages', 'abc.json'));

    upper.write({ v: 'first' });
    const lower = storage.file('messages/abc');
    assert.equal(lower, upper, '大小写不同应视为同一份文件');
    assert.deepEqual(lower.read(), { v: 'first' }, '不该读到陈旧值');

    lower.write({ v: 'second' });
    assert.deepEqual(upper.read(), { v: 'second' });
    assert.deepEqual(storage.names(), ['messages/abc'], '同一份文件只应列一次');
});

test('整份写成 null / undefined 直接拒绝，清空要用 remove()', async (t) => {
    const { storage } = await makeStorage(t);
    const file = storage.file('state');
    file.write({ keep: 1 });

    assert.throws(() => file.write(null), /不能把整份数据写成 null/, '顶层 null 没有意义，应拒绝');
    assert.throws(() => file.write(undefined), /不能存储 undefined/);
    assert.throws(() => storage.file('state').update(() => null), /不能把整份数据写成 null/);
    assert.deepEqual(file.read(), { keep: 1 }, '被拒绝的写入不该动已有内容');

    // 嵌套的 null 是完全正常的（删某个字段就是把它设为 null）
    file.write({ keep: 1, nested: null, list: [null, 1] });
    assert.deepEqual(file.read(), { keep: 1, nested: null, list: [null, 1] });
});

test('文件被手工写成 null 时按「没有数据」处理', async (t) => {
    const { dir, storage } = await makeStorage(t);
    writeFileSync(path.join(dir, 'manual.json'), 'null', 'utf8');

    const file = storage.file('manual');
    assert.deepEqual(file.read(), {}, '内容为 null 与文件不存在等价');
    assert.deepEqual(file.read({ fallback: true }), { fallback: true });

    file.write({ ok: 1 });
    assert.deepEqual(file.read(), { ok: 1 }, '正常写入应覆盖掉手工写的 null');
});

test('dirOf：目录被外部删掉后重新创建', async (t) => {
    const { storage } = await makeStorage(t);
    const first = storage.dirOf('logs/2026');
    rmSync(first, { recursive: true, force: true });
    assert.equal(existsSync(first), false);

    const second = storage.dirOf('logs/2026');
    assert.equal(second, first, '路径应一致');
    assert.ok(existsSync(second), '第二次调用必须重建目录');
});

test('深层嵌套：不限层级，逐级建目录', async (t) => {
    const { dir, storage } = await makeStorage(t);
    const name = 'history/qq-10001/2026/12/06';
    const file = storage.file(name);

    assert.equal(file.file, path.join(dir, 'history', 'qq-10001', '2026', '12', '06.json'));
    assert.equal(file.name, name);

    file.write({ ok: true });
    assert.deepEqual(file.read(), { ok: true });
    assert.deepEqual(storage.names(), [name], 'names() 应与 file() 入参同形');
});

test('同一名字取到同一句柄，不同名字互不复用', async (t) => {
    const { storage } = await makeStorage(t);
    assert.equal(storage.file('a/x'), storage.file('a/x'), '同名应复用句柄');
    assert.notEqual(storage.file('a/x'), storage.file('b/x'), '同名叶子在不同目录下不能共用句柄');
});

test('尾部斜杠与大写 .JSON 同样归一', async (t) => {
    const { storage } = await makeStorage(t);
    assert.equal(storage.file('messages/10001/').name, 'messages/10001');
    assert.equal(storage.file('messages/10001.JSON').name, 'messages/10001');
});

test('目录与同名文件可以共存', async (t) => {
    const { dir, storage } = await makeStorage(t);
    const dirPath = storage.dirOf('messages');
    const file = storage.file('messages');

    assert.equal(dirPath, path.join(dir, 'messages'));
    assert.equal(file.file, path.join(dir, 'messages.json'), '文件落在目录旁边，不落到目录里');

    file.write({ ok: 1 });
    assert.ok(existsSync(dirPath), '写文件不该把同名目录变掉');
    assert.deepEqual(file.read(), { ok: 1 });
});

test('remove 只删文件，不回收留下的空目录', async (t) => {
    const { dir, storage } = await makeStorage(t);
    const file = storage.file('messages/10001');
    file.write({ a: 1 });

    file.remove();
    assert.equal(file.exists(), false);
    assert.ok(existsSync(path.join(dir, 'messages')), '空目录留着，下次写入直接复用');
});

test('越界与非法名字一律抛错', async (t) => {
    const { storage } = await makeStorage(t);
    const cases = [
        ['', '空名字'],
        ['   ', '纯空白'],
        ['../x', '上级目录'],
        ['a/../../b', '中间越界'],
        ['a//b', '空路径段'],
        ['a/./b', '当前目录段'],
        ['/etc/passwd', '绝对路径'],
        ['..//x', '越界 + 空段'],
        [`nul${String.fromCharCode(0)}char`, 'NUL 字符'],
    ];
    for (const [name, why] of cases) {
        assert.throws(() => storage.file(name), /非法的文件/, `${why}应被拒绝: ${JSON.stringify(name)}`);
        assert.throws(() => storage.dirOf(name), /非法的目录/, `${why}（目录）应被拒绝: ${JSON.stringify(name)}`);
    }
});

/** Windows 独有的「静默丢数据」名字，其它平台无意义 */
test('Windows 保留名与数据流写法被拒绝', { skip: process.platform !== 'win32' }, async (t) => {
    const { storage } = await makeStorage(t);
    assert.throws(() => storage.file('a:b'), /冒号/);
    assert.throws(() => storage.file('dir/a:b'), /冒号/);
    for (const name of ['con', 'nul', 'com1', 'LPT9', 'con.json']) {
        assert.throws(() => storage.file(name), /保留设备名/, `${name} 应被拒绝`);
    }
    // 只是包含保留名、不等于保留名，可以正常用
    assert.equal(storage.file('console').name, 'console');
    assert.equal(storage.file('my-nul').name, 'my-nul');
});

test('dirOf：多级目录逐级创建', async (t) => {
    const { dir, storage } = await makeStorage(t);
    const logs = storage.dirOf('logs/2026/12');
    assert.equal(logs, path.join(dir, 'logs', '2026', '12'));
    assert.ok(existsSync(logs), '目录应已创建');
});

test('names：递归列出，不含 .tmp', async (t) => {
    const { dir, storage } = await makeStorage(t);
    storage.file('accounts').write({});
    storage.file('messages/10001').write({});
    storage.file('messages/20002').write({});
    storage.dirOf('logs');
    writeFileSync(path.join(dir, 'messages', '10001.json.tmp'), '{}', 'utf8');

    assert.deepEqual(storage.names(), ['accounts', 'messages/10001', 'messages/20002'], '临时文件不该出现');
});

test('names：不下钻点目录，也不返回空名', async (t) => {
    const { dir, storage } = await makeStorage(t);
    storage.file('state').write({});

    // 数据目录里放一个 git 仓库是常见做法（引擎安装目录），递归进去既慢又无意义
    const gitObjects = path.join(dir, '.git', 'objects', 'ab');
    mkdirSync(gitObjects, { recursive: true });
    writeFileSync(path.join(gitObjects, 'cdef.json'), '{}', 'utf8');
    // 恰好叫 `.json` 的文件归一后是空名，`file()` 永远读不到
    writeFileSync(path.join(dir, '.json'), '{}', 'utf8');

    assert.deepEqual(storage.names(), ['state']);
});

test('快照隔离：读写都走副本', async (t) => {
    const { storage } = await makeStorage(t);
    const file = storage.file('state');

    const written = file.write({ hits: 1 });
    written.hits = 99;
    assert.equal(file.read().hits, 1, '改 write 的返回值不该影响存储');

    const read = file.read();
    read.hits = 42;
    assert.equal(file.read().hits, 1, '改 read 的返回值不该影响存储');
});

test('update：同步读改写，返回 undefined 视为删除', async (t) => {
    const { storage } = await makeStorage(t);
    const file = storage.file('stats');

    file.update((s) => ({ ...s, hits: (s.hits ?? 0) + 1 }));
    file.update((s) => ({ ...s, hits: s.hits + 1 }));
    assert.equal(file.read().hits, 2);

    file.update(() => undefined);
    assert.equal(file.exists(), false, '返回 undefined 应删除文件');
});

test('update：异步 updater 直接拒绝', async (t) => {
    const { storage } = await makeStorage(t);
    assert.throws(() => storage.file('state').update(async (s) => s), /必须是同步函数/);
});

test('names：统一返回小写，大小写重复的归并', async (t) => {
    const { dir, storage } = await makeStorage(t);
    // 手工放进去的文件（人工排查/旧数据）不一定符合小写约定
    writeFileSync(path.join(dir, 'Accounts.json'), '{}', 'utf8');
    mkdirSync(path.join(dir, 'Messages'), { recursive: true });
    writeFileSync(path.join(dir, 'Messages', 'A.json'), '{}', 'utf8');

    assert.deepEqual(storage.names(), ['accounts', 'messages/a'], '要能直接交给 file() 读');
    assert.deepEqual(storage.file('accounts').read(), {});
});

test('写盘失败时以内存为准（dirty）', async (t) => {
    const { dir, storage } = await makeStorage(t);
    // 占位：目标路径是个目录，rename 会失败
    mkdirSync(path.join(dir, 'state.json'), { recursive: true });

    const file = storage.file('state');
    file.write({ a: 1 });
    assert.equal(file.dirty, true, '落盘失败应标脏');
    assert.deepEqual(file.read(), { a: 1 }, '内存里是最新值');

    // 磁盘上那份被外部删掉，也不该把内存里的值带丢
    rmSync(path.join(dir, 'state.json'), { recursive: true, force: true });
    assert.deepEqual(file.read(), { a: 1 }, '有未落盘改动时，读取不能回落磁盘');

    // 障碍物消失后再写一次就能落盘
    file.write({ a: 2 });
    assert.equal(file.dirty, false);
    assert.deepEqual(JSON.parse(readFileSync(file.file, 'utf8')), { a: 2 });
});

test('不可 JSON 化的值写入时抛错，且不破坏已有内容', async (t) => {
    const { storage } = await makeStorage(t);
    const file = storage.file('state');
    file.write({ ok: 1 });

    assert.throws(() => file.write({ fn: () => {} }), /不能存储 function/);
    assert.throws(() => file.write({ n: Number.NaN }), /不能存储 NaN/);
    assert.throws(() => file.write({ re: /x/ }), /不能存储 RegExp/, 'RegExp 会变成空对象');
    assert.throws(() => file.write({ e: new Error('x') }), /不能存储 Error/, 'Error 会变成空对象');
    assert.deepEqual(file.read(), { ok: 1 }, '失败的写入不该动已有内容');
});

test('损坏保护：坏文件不覆盖，修好后恢复读写', async (t) => {
    const { dir, storage } = await makeStorage(t);
    const target = path.join(dir, 'broken.json');
    writeFileSync(target, '{ 这不是 JSON', 'utf8');

    const file = storage.file('broken');
    assert.deepEqual(file.read({ fallback: true }), { fallback: true }, '解析失败时给兜底值');
    assert.equal(file.corrupted, true);

    file.write({ fresh: 1 });
    assert.equal(readFileSync(target, 'utf8'), '{ 这不是 JSON', '损坏期间不该覆盖原文件');
    assert.deepEqual(file.read(), { fresh: 1 }, '写入仍应更新内存');
    assert.equal(file.dirty, true, '损坏期间的写入也是「未落盘」，必须能经 dirty 感知');

    // 人工修好文件后，下一次读取要重新解析并恢复可写
    // （显式改 mtime：同一毫秒内的两次写入在部分文件系统上分不出先后）
    writeFileSync(target, '{"fixed":true}', 'utf8');
    utimesSync(target, new Date(), new Date(Date.now() + 1000));
    assert.deepEqual(file.read(), { fixed: true });
    assert.equal(file.corrupted, false);

    file.write({ after: 1 });
    assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), { after: 1 });
    assert.equal(file.dirty, false, '成功落盘后 dirty 应清零');
});

test('损坏文件被人工修好后，不调用 read 也能重新写入', async (t) => {
    const { dir, storage } = await makeStorage(t);
    const target = path.join(dir, 'broken.json');
    writeFileSync(target, '{ 坏的', 'utf8');

    const file = storage.file('broken');
    file.read();
    assert.equal(file.corrupted, true);

    // 直接写入（没先 read）：损坏期间只进内存
    file.write({ v: 1 });
    assert.equal(file.dirty, true);

    // 人工修好文件后直接再写一次，不该再被判成损坏
    writeFileSync(target, '{}', 'utf8');
    utimesSync(target, new Date(), new Date(Date.now() + 1000));
    file.write({ v: 2 });

    assert.equal(file.corrupted, false);
    assert.equal(file.dirty, false, '文件已可写，这次应成功落盘');
    assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), { v: 2 });
});

test('目录不可用时拒绝创建文件', async () => {
    const storage = new PluginStorage();
    assert.equal(storage.available, false);
    assert.equal(storage.path, null);
    assert.throws(() => storage.file('x'), /数据目录不可用/);
    assert.throws(() => storage.dirOf('x'), /数据目录不可用/);
});

test('configure 换目录后清空句柄缓存', async (t) => {
    const a = await makeTempDir('storage-a-');
    const b = await makeTempDir('storage-b-');
    t.after(async () => {
        await rm(a, { recursive: true, force: true });
        await rm(b, { recursive: true, force: true });
    });

    const storage = new PluginStorage({ dir: a });
    storage.file('state').write({ from: 'a' });

    storage.configure({ dir: b });
    assert.equal(storage.file('state').exists(), false, '旧目录的内容不该带进新目录');
    assert.deepEqual(storage.file('state').read(), {});
});
