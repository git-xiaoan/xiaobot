import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { MAX_CHARS, readTail } from '../../src/command/builtin/log.js';

/** 造一个临时日志文件，返回路径 */
function makeLog(t, content) {
    const dir = path.join(os.tmpdir(), `xiaobot-log-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir, { recursive: true });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'xiaobot.log');
    writeFileSync(file, content);
    return file;
}

/** 造 n 行日志文本 */
function lines(n, prefix = '') {
    return Array.from({ length: n }, (_, i) => `[2026-11-26 16:00:00.000][INFO] ${prefix}第 ${i + 1} 行`).join('\n');
}

test('总长压在 500 字以内', (t) => {
    const file = makeLog(t, lines(300));
    const text = readTail(MAX_CHARS, file);

    assert.ok(text.length <= MAX_CHARS, `实际 ${text.length} 字，超出 ${MAX_CHARS}`);
});

test('保留最新一行', (t) => {
    const file = makeLog(t, lines(300));
    const text = readTail(MAX_CHARS, file);

    assert.match(text.split('\n').at(-1), /第 300 行/, '最后一行是文件里最新的一条');
});

test('从新往旧装，装不下就停', (t) => {
    const file = makeLog(t, lines(300));
    const text = readTail(MAX_CHARS, file);

    // 每行 42 字符，500 字能吃下 10 行左右，因此旧的（第 1 行）不应出现
    assert.doesNotMatch(text, /第 1 行/, '最旧的行应被丢掉');
    assert.ok(text.split('\n').length > 1, '应该不止一行');
});

test('不足 500 字时整份返回', (t) => {
    const file = makeLog(t, lines(3));
    const text = readTail(MAX_CHARS, file);

    assert.equal(text.split('\n').length, 3, '不应补齐');
    assert.match(text, /第 1 行/);
    assert.match(text, /第 3 行/);
    assert.ok(text.length <= MAX_CHARS);
});

test('空文件与不存在的文件都返回空串', (t) => {
    const empty = makeLog(t, '');
    assert.equal(readTail(MAX_CHARS, empty), '');
    assert.equal(readTail(MAX_CHARS, path.join(os.tmpdir(), 'no-such-log-file.log')), '');
});

test('忽略空行', (t) => {
    const file = makeLog(t, `${lines(3)}\n\n\n`);
    const text = readTail(MAX_CHARS, file);

    assert.equal(text.split('\n').length, 3);
});

test('单行超过 500 字时截断该行', (t) => {
    const file = makeLog(t, `[INFO] ${'y'.repeat(2000)}`);
    const text = readTail(MAX_CHARS, file);

    assert.equal(text.length, MAX_CHARS, '就一行且超限，应精确截到上限');
    assert.match(text, /^\[INFO\] /);
});

test('大文件只读尾部，仍能取到最新内容', (t) => {
    // 远超 8KB 读取上限：确认没有把整个文件读进来也能工作
    const file = makeLog(t, `${lines(5000)}\n[2026-11-26 16:00:01.000][INFO] 最后一行`);
    const text = readTail(MAX_CHARS, file);

    assert.ok(text.length <= MAX_CHARS);
    assert.match(text, /最后一行/);
});

test('自定义上限按传入值生效', (t) => {
    const file = makeLog(t, lines(300));

    assert.ok(readTail(100, file).length <= 100);
    assert.ok(readTail(2000, file).length <= 2000);
});
