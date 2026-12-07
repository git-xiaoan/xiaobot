import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { readTail, readLatest, matchLines, maxCharsOf } from '../../src/command/builtin/log.js';

/** 用例用的预算，取一个与平台无关的值，验证「上限生效」而不验证具体数字 */
const BUDGET = 4000;

/** 造一个临时日志目录，返回目录路径 */
function makeDir(t) {
    const dir = path.join(os.tmpdir(), `xiaobot-log-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}

/** 造一个临时日志文件，返回路径 */
function makeLog(t, content, name = 'xiaobot.log') {
    const dir = makeDir(t);
    const file = path.join(dir, name);
    writeFileSync(file, content);
    return file;
}

/** 造 n 行日志文本 */
function lines(n, prefix = '') {
    return Array.from({ length: n }, (_, i) => `[2026-11-26 16:00:00.000][INFO] ${prefix}第 ${i + 1} 行`).join('\n');
}

test('总长压在上限以内', (t) => {
    const file = makeLog(t, lines(300));
    const text = readTail(BUDGET, file);

    assert.ok(text.length <= BUDGET, `实际 ${text.length} 字，超出 ${BUDGET}`);
});

test('保留最新一行', (t) => {
    const file = makeLog(t, lines(300));
    const text = readTail(BUDGET, file);

    assert.match(text.split('\n').at(-1), /第 300 行/, '最后一行是文件里最新的一条');
});

test('从新往旧装，装不下就停', (t) => {
    const file = makeLog(t, lines(300));
    const text = readTail(BUDGET, file);

    // 每行 42 字符，上限内能吃下 10 行左右，因此旧的（第 1 行）不应出现
    assert.doesNotMatch(text, /第 1 行/, '最旧的行应被丢掉');
    assert.ok(text.split('\n').length > 1, '应该不止一行');
});

test('不足上限时整份返回', (t) => {
    const file = makeLog(t, lines(3));
    const text = readTail(BUDGET, file);

    assert.equal(text.split('\n').length, 3, '不应补齐');
    assert.match(text, /第 1 行/);
    assert.match(text, /第 3 行/);
    assert.ok(text.length <= BUDGET);
});

test('空文件与不存在的文件都返回空串', (t) => {
    const empty = makeLog(t, '');
    assert.equal(readTail(BUDGET, empty), '');
    assert.equal(readTail(BUDGET, path.join(os.tmpdir(), 'no-such-log-file.log')), '');
});

test('文件末尾的空行丢掉', (t) => {
    const file = makeLog(t, `${lines(3)}\n\n\n`);
    const text = readTail(BUDGET, file);

    assert.equal(text.split('\n').length, 3);
});

test('日志正文里的空行原样保留', (t) => {
    const file = makeLog(t, '[INFO] 第一行\n\n[INFO] 第三行\n');
    const text = readTail(BUDGET, file);

    assert.equal(text, '[INFO] 第一行\n\n[INFO] 第三行');
});

test('单行超过上限时截断该行', (t) => {
    const file = makeLog(t, `[INFO] ${'y'.repeat(BUDGET * 2)}`);
    const text = readTail(BUDGET, file);

    assert.equal(text.length, BUDGET, '就一行且超限，应精确截到上限');
    assert.match(text, /^\[INFO\] /);
});

test('大文件只读尾部，仍能取到最新内容', (t) => {
    // 远超 8KB 读取上限：确认没有把整个文件读进来也能工作
    const file = makeLog(t, `${lines(5000)}\n[2026-11-26 16:00:01.000][INFO] 最后一行`);
    const text = readTail(BUDGET, file);

    assert.ok(text.length <= BUDGET);
    assert.match(text, /最后一行/);
});

test('单行比读取窗口还长时仍返回内容，不误报为空', (t) => {
    // 日志不再截断，一条超长正文可能超过 64KB 的尾部读取窗口
    const file = makeLog(t, `[INFO] ${'y'.repeat(200 * 1024)}`);
    const text = readTail(BUDGET, file);

    assert.equal(text.length, BUDGET, '应给出这半行并截到上限');
});

test('自定义上限按传入值生效', (t) => {
    const file = makeLog(t, lines(300));

    assert.ok(readTail(100, file).length <= 100);
    assert.ok(readTail(2000, file).length <= 2000);
});

test('上限配得很大时读取窗口跟着变大，不会被字节数卡住', (t) => {
    // 每行 100 个汉字（300 字节），取 30000 字需要约 90KB，超过保底的 64KB 窗口
    const body = Array.from({ length: 400 }, (_, i) => `${'甲'.repeat(90)}${String(i).padStart(2, '0')}`).join('\n');
    const file = makeLog(t, body);

    const text = readTail(30000, file);

    assert.ok(text.length > 22000, `实际 ${text.length} 字，窗口没有随上限放大`);
});

test('按关键字只取命中行，保持文件内由旧到新', async (t) => {
    const file = makeLog(t, `${lines(3)}\n[INFO] 闹钟已挂上\n${lines(3, '之后')}\n[INFO] 闹钟触发`);

    const hits = await matchLines(file, '闹钟');

    assert.equal(hits.length, 2);
    assert.match(hits[0], /闹钟已挂上/);
    assert.match(hits[1], /闹钟触发/);
});

test('关键字忽略大小写', async (t) => {
    const file = makeLog(t, '[INFO] SendText 成功\n[INFO] sendtext 再次');

    assert.equal((await matchLines(file, 'sendtext')).length, 2);
});

test('没有命中时返回空数组', async (t) => {
    const file = makeLog(t, lines(5));

    assert.deepEqual(await matchLines(file, '不存在的关键字'), []);
});

test('文件不存在时返回空数组而不抛错', async () => {
    assert.deepEqual(await matchLines(path.join(os.tmpdir(), 'no-such-log-file.log'), 'x'), []);
});

test('limit 只保留最新的若干条命中，不在内存里堆全量', async (t) => {
    const body = Array.from({ length: 500 }, (_, i) => `[INFO] 命中第 ${i + 1} 条`).join('\n');
    const file = makeLog(t, body);

    const hits = await matchLines(file, '命中', 10);

    assert.equal(hits.length, 10);
    assert.match(hits.at(-1), /第 500 条/, '留下的是文件末尾（最新）的那批');
    assert.doesNotMatch(hits[0], /第 1 条/, '最旧的命中被丢弃');
});

test('命中数不足 limit 时全部返回', async (t) => {
    const file = makeLog(t, [lines(2), '[INFO] 命中一', '[INFO] 命中二'].join('\n'));

    assert.equal((await matchLines(file, '命中', 50)).length, 2);
});

test('上限取自所属适配器的 message_max_chars', () => {
    const session = {
        account: { adapterId: 'qq' },
        app: { config: { instances: { qq: { message_max_chars: 1000 } } } },
    };

    assert.equal(maxCharsOf(session), 1000);
});

test('实例已被摘掉时回落到保守上限，不抛 TypeError', () => {
    // 账号仍在表里但实例启动失败被删：/log 不该直接崩
    const session = {
        account: { adapterId: 'ghost' },
        app: { config: { instances: {} } },
    };

    assert.equal(maxCharsOf(session), 4000);
});

test('当天文件为空时回退到最近的滚动文件', (t) => {
    const dir = makeDir(t);
    const today = path.join(dir, 'xiaobot.log');
    const older = path.join(dir, 'xiaobot.2026-11-30.log');
    const oldest = path.join(dir, 'xiaobot.2026-11-29.log');
    writeFileSync(today, '');
    writeFileSync(older, '[INFO] 昨天的内容');
    writeFileSync(oldest, '[INFO] 前天的内容');
    // 修改时间：前天 < 昨天 < 今天（今天虽空但最新）
    const at = (days) => new Date(Date.now() - days * 86_400_000);
    utimesSync(oldest, at(2), at(2));
    utimesSync(older, at(1), at(1));

    assert.equal(readLatest(BUDGET, dir), '[INFO] 昨天的内容', '跳过空的当天文件，取最近有内容的');
});

test('只有当天文件有内容时直接用当天', (t) => {
    const dir = makeDir(t);
    writeFileSync(path.join(dir, 'xiaobot.log'), '[INFO] 今天的内容');
    writeFileSync(path.join(dir, 'xiaobot.2026-11-30.log'), '[INFO] 昨天的内容');
    const past = new Date(Date.now() - 86_400_000);
    utimesSync(path.join(dir, 'xiaobot.2026-11-30.log'), past, past);

    assert.equal(readLatest(BUDGET, dir), '[INFO] 今天的内容');
});

test('目录下没有任何日志时返回空串', (t) => {
    assert.equal(readLatest(BUDGET, makeDir(t)), '');
    assert.equal(readLatest(BUDGET, path.join(os.tmpdir(), 'no-such-log-dir')), '');
});

test('回退时只认 xiaobot*.log，不碰其它文件', (t) => {
    const dir = makeDir(t);
    writeFileSync(path.join(dir, 'xiaobot.log'), '');
    writeFileSync(path.join(dir, 'service.log'), '[INFO] 不该被读到');

    assert.equal(readLatest(BUDGET, dir), '', 'service.log 不在检索范围内');
});
