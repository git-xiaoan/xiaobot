/**
 * 用户配置的默认字段补齐
 *
 * 场景：用户层 `config/adapters/onebot11.yaml` 是 11 月复制的快照，默认层后来新增了
 * `message_max_chars`。读盘能靠合并补上值，但用户看不见这个字段存在。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';
import { backfillDefaults, missingDefaults } from '../../src/core/config/backfill.js';
import { makeTempDir } from '../helpers/temp-dir.js';

const tempDirs = [];

test.after(async () => {
    for (const dir of tempDirs) {
        await rm(dir, { recursive: true, force: true });
    }
});

async function tempFile(name, content) {
    const dir = await makeTempDir('cfg-backfill-');
    tempDirs.push(dir);
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, name);
    await writeFile(file, content);
    return file;
}

const DEFAULTS = [
    '# 文件说明',
    '# 第二行说明',
    '',
    '# 通信方式',
    'transport: ws-client',
    '',
    '# 单条消息的字符上限',
    '# 平台各异，取保守值',
    'message_max_chars: 4000',
    '',
    '# 重连间隔',
    'interval: 5000',
    '',
].join('\n');

// ── 缺失检测 ────────────────────────────────────────────────

test('只报缺失的顶层键，已有的不算', () => {
    const { missing } = missingDefaults('transport: http\n', DEFAULTS);
    assert.deepEqual(missing, ['message_max_chars', 'interval']);
});

test('用户层写了全部键时不需要补齐', () => {
    const text = 'transport: http\nmessage_max_chars: 1000\ninterval: 1\n';
    const { missing, appended } = missingDefaults(text, DEFAULTS);
    assert.deepEqual(missing, []);
    assert.equal(appended, '');
});

test('补写内容带该字段自己的注释，且不带上文件头说明', () => {
    const { appended } = missingDefaults('transport: http\n', DEFAULTS);
    assert.match(appended, /# 单条消息的字符上限/);
    assert.match(appended, /# 平台各异，取保守值/);
    assert.match(appended, /message_max_chars: 4000/);
    assert.doesNotMatch(appended, /文件说明/, '文件头注释不属于该字段');
});

test('行尾注释一并带上（`key: 1 # 说明` 不能被截掉）', () => {
    const defaults = 'x: 1 # 行尾说明\ny: 2\n';
    const { appended } = missingDefaults('zzz: 9\n', defaults);
    assert.match(appended, /x: 1 # 行尾说明/);
});

test('块状值（列表 / 嵌套对象）完整搬运，不越到下一个键', () => {
    const defaults = 'actions:\n    - one\n    - two\n\n# 下一个\nx: 1\n';
    const { appended } = missingDefaults('zzz: 9\n', defaults);
    assert.match(appended, /actions:\n {4}- one\n {4}- two/);
    assert.doesNotMatch(appended.slice(0, appended.indexOf('x: 1')), /x: 1/, '列表块不应包含后面的键');
});

test('用户文件语法错误时不动它（交给读盘报错）', () => {
    const { missing, appended } = missingDefaults('transport: [1, 2\n', DEFAULTS);
    assert.deepEqual(missing, []);
    assert.equal(appended, '');
});

test('用户文件只剩注释（没有键）时，所有默认键都要补齐', () => {
    const onlyComments = '# 我只留了说明\n# 配置被删光了\n';
    const { missing } = missingDefaults(onlyComments, DEFAULTS);
    assert.deepEqual(missing, ['transport', 'message_max_chars', 'interval'], '纯注释文件视为空配置');
});

test('用户文件为空（0 字节）时，同样补齐全部默认键', () => {
    const { missing } = missingDefaults('', DEFAULTS);
    assert.deepEqual(missing, ['transport', 'message_max_chars', 'interval']);
});

test('只比顶层：嵌套对象缺子键不参与补齐', () => {
    const defaults = 'reconnect:\n    enabled: true\n    interval: 5000\n';
    const { missing } = missingDefaults('reconnect:\n    enabled: false\n', defaults);
    assert.deepEqual(missing, [], '顶层键都在，嵌套的缺字段由读盘合并补');
});

// ── 根节点类型防护 ──────────────────────────────────────────

test('用户文件根是列表时不补（追加键值会把列表写坏）', () => {
    const { missing, appended } = missingDefaults('- a\n- b\n', DEFAULTS);
    assert.deepEqual(missing, [], '类型错交给读盘报错，补齐不能掩盖它');
    assert.equal(appended, '');
});

test('用户文件根是标量时不补', () => {
    const { missing } = missingDefaults('123', DEFAULTS);
    assert.deepEqual(missing, []);
});

test('默认层根是列表时不补（列表没有顶层键）', () => {
    const { missing } = missingDefaults('a: 1\n', '- x\n');
    assert.deepEqual(missing, []);
});

test('默认层解析失败时不补', () => {
    const { missing } = missingDefaults('a: 1\n', 'x: [1');
    assert.deepEqual(missing, []);
});

// ── 实际写盘 ────────────────────────────────────────────────

test('backfillDefaults 追加到文件末尾，原有内容一字不动', async () => {
    const original = '# 我的配置\ntransport: http\n';
    const user = await tempFile('user.yaml', original);
    const defaults = await tempFile('default.yaml', DEFAULTS);

    const keys = await backfillDefaults(user, defaults);
    assert.deepEqual(keys, ['message_max_chars', 'interval']);

    const after = await readFile(user, 'utf8');
    assert.ok(after.startsWith(original), '原有内容保留');
    assert.match(after, /升级后新增的默认配置/);
    assert.match(after, /message_max_chars: 4000/);
    assert.match(after, /interval: 5000/);
});

test('补齐后的文件仍是合法 YAML，且新字段生效', async () => {
    const user = await tempFile('user.yaml', 'transport: http\n');
    const defaults = await tempFile('default.yaml', DEFAULTS);

    await backfillDefaults(user, defaults);

    const parsed = parse(await readFile(user, 'utf8'));
    assert.equal(parsed.transport, 'http', '原有值不变');
    assert.equal(parsed.message_max_chars, 4000, '新字段可被读出');
    assert.equal(parsed.interval, 5000);
});

test('重复执行不会重复追加', async () => {
    const user = await tempFile('user.yaml', 'transport: http\n');
    const defaults = await tempFile('default.yaml', DEFAULTS);

    await backfillDefaults(user, defaults);
    const once = await readFile(user, 'utf8');
    const second = await backfillDefaults(user, defaults);

    assert.deepEqual(second, [], '第二次无需补齐');
    assert.equal(await readFile(user, 'utf8'), once, '文件不再变化');
});

test('用户文件不存在时不抛错（新建失败只影响补齐）', async () => {
    const defaults = await tempFile('default.yaml', DEFAULTS);
    const keys = await backfillDefaults(path.join(path.dirname(defaults), 'missing.yaml'), defaults);
    assert.deepEqual(keys, []);
});

test('只剩注释的用户文件补齐后能读出完整默认值', async () => {
    const user = await tempFile('user.yaml', '# 配置被我删光了\n');
    const defaults = await tempFile('default.yaml', DEFAULTS);

    const keys = await backfillDefaults(user, defaults);
    assert.deepEqual(keys, ['transport', 'message_max_chars', 'interval']);

    const parsed = parse(await readFile(user, 'utf8'));
    assert.equal(parsed.transport, 'ws-client');
    assert.equal(parsed.message_max_chars, 4000);
    assert.equal(parsed.interval, 5000);

    const after = await readFile(user, 'utf8');
    assert.ok(after.startsWith('# 配置被我删光了\n'), '原有注释保留');
});
