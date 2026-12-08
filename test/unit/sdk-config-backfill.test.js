/**
 * SDK 插件配置：用户文件缺字段时补齐默认层字段
 *
 * 场景：用户层 `config/<插件>/global.yaml` 是旧版本复制的快照，默认层后来新增了
 * `providers`。读盘靠合并能补上值，但用户看不见这个字段存在。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';
import { backfillDefaults, deployDefaults, missingDefaults } from '../../sdk/runtime/config/index.js';
import { makeTempDir } from '../helpers/temp-dir.js';

const tempDirs = [];

test.after(async () => {
    for (const dir of tempDirs) {
        await rm(dir, { recursive: true, force: true });
    }
});

async function tempFile(name, content) {
    const dir = await makeTempDir('sdk-cfg-backfill-');
    tempDirs.push(dir);
    const file = path.join(dir, name);
    await writeFile(file, content);
    return file;
}

const DEFAULTS = [
    '# 文件说明',
    '# 第二行说明',
    '',
    '# 接口列表',
    '# 换行后第二行说明',
    'providers: []',
    '',
    '# 预设索引',
    'presets: []',
    '',
].join('\n');

test('只报缺失的顶层键，已有的不算', () => {
    const { missing } = missingDefaults('providers: []\n', DEFAULTS);
    assert.deepEqual(missing, ['presets']);
});

test('用户层写了全部键时不需要补齐', () => {
    const text = 'providers: []\npresets: []\n';
    const { missing, appended } = missingDefaults(text, DEFAULTS);
    assert.deepEqual(missing, []);
    assert.equal(appended, '');
});

test('补写内容带该字段自己的注释，且不带上文件头说明', () => {
    const { appended } = missingDefaults('providers: []\n', DEFAULTS);
    assert.match(appended, /# 预设索引/);
    assert.match(appended, /presets: \[\]/);
    assert.doesNotMatch(appended, /文件说明/, '文件头注释不属于该字段');
});

test('行尾注释一并带上', () => {
    const { appended } = missingDefaults('zzz: 9\n', 'x: 1 # 行尾说明\ny: 2\n');
    assert.match(appended, /x: 1 # 行尾说明/);
});

test('追加只增不改：旧字段与用户已有的值都保留', async () => {
    const file = await tempFile('global.yaml', '# 用户自己的注释\napis:\n  - name: 旧格式\n');
    const added = backfillDefaults(file, await tempFile('default.yaml', DEFAULTS));

    assert.deepEqual(added, ['providers', 'presets']);
    const text = await readFile(file, 'utf8');
    assert.match(text, /apis:/, '旧字段不能删');
    assert.match(text, /- name: 旧格式/, '旧字段的内容不能动');
    assert.match(text, /# 用户自己的注释/, '用户注释不能动');
    assert.match(text, /providers: \[\]/);
});

test('用户已写的值不被默认值覆盖', async () => {
    const file = await tempFile('global.yaml', 'providers:\n  - name: 我的接口\n');
    backfillDefaults(file, await tempFile('default.yaml', DEFAULTS));

    const parsed = parse(await readFile(file, 'utf8'));
    assert.equal(parsed.providers[0].name, '我的接口');
    assert.deepEqual(parsed.presets, [], '缺失的字段被补上');
});

test('deployDefaults：目标已存在时补齐并报告，已有文件不重写', async () => {
    const pluginDir = await makeTempDir('sdk-plugin-');
    tempDirs.push(pluginDir);
    const configDir = await makeTempDir('sdk-config-');
    tempDirs.push(configDir);

    const source = path.join(pluginDir, 'config');
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, 'global.yaml'), DEFAULTS);
    await writeFile(path.join(configDir, 'global.yaml'), 'apis: []\n');

    const result = deployDefaults({
        pluginDir,
        configDir,
        configs: [{ source: 'config/global.yaml', target: 'global.yaml' }],
    });

    assert.deepEqual(result.copied, []);
    assert.deepEqual(result.skipped, ['global.yaml']);
    assert.deepEqual(result.backfilled, ['global.yaml']);

    const parsed = parse(await readFile(path.join(configDir, 'global.yaml'), 'utf8'));
    assert.deepEqual(parsed.apis, [], '旧字段保留');
    assert.deepEqual(parsed.providers, [], '缺失字段补上');
});

test('deployDefaults：首次拷贝时文件就是完整的，不算补齐', async () => {
    const pluginDir = await makeTempDir('sdk-plugin-');
    tempDirs.push(pluginDir);
    const configDir = await makeTempDir('sdk-config-');
    tempDirs.push(configDir);

    const source = path.join(pluginDir, 'config');
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, 'global.yaml'), DEFAULTS);

    const result = deployDefaults({
        pluginDir,
        configDir,
        configs: [{ source: 'config/global.yaml', target: 'global.yaml' }],
    });

    assert.deepEqual(result.copied, ['global.yaml']);
    assert.deepEqual(result.backfilled, []);
});
