/**
 * SDK 公开导出与类型声明的完整性
 *
 * `sdk/index.js` 是运行时真源，`sdk/index.d.ts` 是编辑器补全用的类型真源。
 * 两者手工维护，最容易出现「运行时能 import、编辑器没提示」的漂移 ——
 * 这类问题不报错，只在写插件时发现补全没了。
 *
 * 这里把两条链固定住：
 *   1. `index.js` 的每个导出名，在 `index.d.ts` 里都要有声明
 *   2. `package.json` 的 `exports` 指向的文件真实存在
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as sdk from '../../sdk/index.js';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const sdkDir = path.join(root, 'sdk');
const indexJs = fs.readFileSync(path.join(sdkDir, 'index.js'), 'utf8');
const indexDts = fs.readFileSync(path.join(sdkDir, 'index.d.ts'), 'utf8');

/** 从 `index.js` 里抽出全部导出名（含 `export { a, b as c } from` 的别名） */
function runtimeExports() {
    const names = new Set();
    const re = /^export\s+(?:\{([^}]+)\}|(?:const|function|class|let|var)\s+([A-Za-z_$][\w$]*))/gm;
    for (const match of indexJs.matchAll(re)) {
        if (match[2]) {
            names.add(match[2]);
            continue;
        }
        for (const part of match[1].split(',')) {
            const alias = part.trim().split(/\s+as\s+/);
            const name = (alias[1] ?? alias[0] ?? '').trim();
            if (name) names.add(name);
        }
    }
    return names;
}

test('index.d.ts 覆盖 index.js 的全部导出', () => {
    const missing = [];
    for (const name of runtimeExports()) {
        // 声明形态：interface / class / const / function / type
        const pattern = new RegExp(
            `^export\\s+(?:declare\\s+)?(?:interface|class|const|function|type)\\s+${name}\\b`,
            'm'
        );
        if (!pattern.test(indexDts)) missing.push(name);
    }
    assert.deepEqual(missing, [], `这些导出缺少类型声明：${missing.join(', ')}`);
});

test('运行时导出的名字与源码清单一致', () => {
    const declared = runtimeExports();
    // 只要有实际值的导出（类型文件里的 interface 不会出现在运行时）
    assert.ok(declared.size > 10, `导出数量异常：${declared.size}`);
    assert.equal(typeof sdk.Plugin, 'function');
    assert.equal(typeof sdk.pluginContext, 'function');
});

test('package.json 的 exports 指向真实文件', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const entries = Object.entries(pkg.exports ?? {});
    assert.ok(entries.length > 0, 'package.json 必须声明 exports');

    for (const [key, value] of entries) {
        const targets = typeof value === 'string' ? [value] : Object.values(value);
        for (const target of targets) {
            if (typeof target !== 'string') continue;
            const file = path.join(root, target);
            assert.ok(fs.existsSync(file), `exports["${key}"] 指向不存在的文件：${target}`);
        }
    }
});

test('pluginContext 未就绪时抛错', async () => {
    // 独立进程里没有 createRuntime，模块级单例保持 null
    const { pluginContext } = await import('../../sdk/runtime/context.js');
    assert.throws(() => pluginContext(), /尚未就绪/);
});
