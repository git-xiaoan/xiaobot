/**
 * `loadModules`：目录批量导入
 *
 * 「一个文件一个对象」的目录（插件的 `apps/` 之类）不必在入口里逐个 import
 * 再拼成数组——加删文件都不该回到入口改清单。清单与文件不一致是「模块忽然
 * 不生效」最常见的来源，而且它不报错。
 *
 * 这里锁住几条容易踩的语义：
 *   - 相对路径必须给 `base`：不拿 `process.cwd()` 兜底（猜错只是扫了无关目录，不报错）
 *   - 缺 `default` 直接抛错，不静默跳过
 *   - 空目录抛错，避免「插件没加载却看起来正常」
 *   - 只收 `.js` / `.mjs`，跳过隐藏目录与 `node_modules`
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { loadModules } from '../../sdk/load.js';

/** 建一个临时模块目录 */
function makeDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-load-'));
}

/** 在目录里写一个模块文件 */
function writeModule(dir, name, content) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
    return file;
}

test('批量导入各模块的 default 导出', async () => {
    const dir = makeDir();
    try {
        writeModule(dir, 'a.js', 'export default { title: "A" };');
        writeModule(dir, 'b.js', 'export default { title: "B" };');

        const mods = await loadModules(dir);
        assert.equal(mods.length, 2);
        assert.deepEqual(
            mods.map((m) => m.title),
            ['A', 'B'],
            '按路径字典序返回',
        );
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('支持相对路径 + base', async () => {
    const dir = makeDir();
    try {
        writeModule(dir, 'sub/mod.js', 'export default 42;');
        const mods = await loadModules('./sub', { base: pathToFileURL(path.join(dir, 'x.js')) });
        assert.deepEqual(mods, [42]);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('相对路径不给 base 直接拒绝，不拿 cwd 兜底', async () => {
    await assert.rejects(() => loadModules('./apps'), /必须给 base/);
});

test('缺 default 抛错，不静默跳过', async () => {
    const dir = makeDir();
    try {
        writeModule(dir, 'ok.js', 'export default 1;');
        writeModule(dir, 'bad.js', 'export const value = 2;');

        await assert.rejects(() => loadModules(dir), /bad\.js 没有 export default/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('空目录抛错（避免「插件没加载却看起来正常」）', async () => {
    const dir = makeDir();
    try {
        await assert.rejects(() => loadModules(dir), /没有可导入的模块/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('目录不存在时给出可读错误', async () => {
    const dir = path.join(makeDir(), 'not-exist');
    await assert.rejects(() => loadModules(dir), /目录不存在/);
});

test('只收 .js / .mjs，跳过隐藏目录与 node_modules', async () => {
    const dir = makeDir();
    try {
        writeModule(dir, 'keep.js', 'export default "js";');
        writeModule(dir, 'keep2.mjs', 'export default "mjs";');
        writeModule(dir, 'skip.txt', 'not a module');
        writeModule(dir, '.hidden/h.js', 'export default "hidden";');
        writeModule(dir, 'node_modules/pkg/i.js', 'export default "dep";');

        const mods = await loadModules(dir);
        assert.deepEqual(mods.sort(), ['js', 'mjs']);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('recursive: false 时不进入子目录', async () => {
    const dir = makeDir();
    try {
        writeModule(dir, 'top.js', 'export default "top";');
        writeModule(dir, 'sub/inner.js', 'export default "inner";');

        const mods = await loadModules(dir, { recursive: false });
        assert.deepEqual(mods, ['top']);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('filter 按绝对路径排除文件', async () => {
    const dir = makeDir();
    try {
        writeModule(dir, 'a.js', 'export default "a";');
        writeModule(dir, 'b.js', 'export default "b";');

        const mods = await loadModules(dir, { filter: (file) => !file.endsWith('b.js') });
        assert.deepEqual(mods, ['a']);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('也接受 URL 形式的目录', async () => {
    const dir = makeDir();
    try {
        writeModule(dir, 'u.js', 'export default "url";');
        const mods = await loadModules(pathToFileURL(dir));
        assert.deepEqual(mods, ['url']);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
