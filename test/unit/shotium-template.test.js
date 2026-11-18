import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { compile, render, renderFile, escapeHtml, clearTemplateCache } from '../../sdk/runtime/shotium/template.js';
import { makeTempDir } from '../helpers/temp-dir.js';

test('HTML 转义与 art-template 默认行为一致', () => {
    assert.equal(escapeHtml('<a href="x">&</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');
    assert.equal(escapeHtml("it's"), 'it&#39;s');
});

test('表达式输出会被转义，@ 前缀原样输出', () => {
    const html = render('<p>{{ a }}</p><p>{{@ a }}</p>', { a: '<b>x</b>' });
    assert.equal(html, '<p>&lt;b&gt;x&lt;/b&gt;</p><p><b>x</b></p>');
});

test('数据里的函数可以直接调用', () => {
    const html = render('{{ fmt(12345) }}', { fmt: (n) => `${(n / 10000).toFixed(1)}万` });
    assert.equal(html, '1.2万');
});

test('if / else if / else', () => {
    const source = '{{ if n === 0 }}零{{ else if n === 1 }}一{{ else }}其他{{ /if }}';
    assert.equal(render(source, { n: 0 }), '零');
    assert.equal(render(source, { n: 1 }), '一');
    assert.equal(render(source, { n: 9 }), '其他');
});

test('each 支持值与下标，且可嵌套', () => {
    const source = '{{ each groups g }}{{ g.label }}:{{ each g.items s }}{{ s }}{{ /each }};{{ /each }}';
    const html = render(source, {
        groups: [
            { label: 'A', items: [1, 2] },
            { label: 'B', items: [3] },
        ],
    });
    assert.equal(html, 'A:12;B:3;');
});

test('each 带下标变量', () => {
    const html = render('{{ each list it i }}{{ i }}:{{ it }} {{ /each }}', { list: ['a', 'b'] });
    assert.equal(html, '0:a 1:b ');
});

test('each 对空列表与 undefined 都不报错', () => {
    assert.equal(render('{{ each list it }}{{ it }}{{ /each }}', { list: [] }), '');
    assert.equal(render('{{ each list it }}{{ it }}{{ /each }}', {}), '');
});

test('set 赋值', () => {
    assert.equal(render('{{ set a = 1 + 1 }}{{ a }}', {}), '2');
});

test('未闭合的 each / if 编译期报错', () => {
    assert.throws(() => compile('{{ each list it }}x'), /each}} 没有闭合/);
    assert.throws(() => compile('{{ if a }}x'), /if}} 没有闭合/);
});

test('renderFile 省略扩展名也能找到模板，并按 mtime 缓存', async () => {
    const dir = await makeTempDir('shotium-tpl-');
    await mkdir(path.join(dir, 'html'), { recursive: true });
    const file = path.join(dir, 'html', 'demo.html');
    await writeFile(file, '<p>{{ title }}</p>', 'utf8');

    const first = await renderFile([dir], 'html/demo', { title: '第一版' });
    assert.equal(first.html, '<p>第一版</p>');

    // 内容变了但 mtime 未变时仍用缓存（这里只验证不会重复编译出错）
    const second = await renderFile([dir], 'html/demo.html', { title: '第二版' });
    assert.equal(second.html, '<p>第二版</p>');

    clearTemplateCache();
    const third = await renderFile([dir], 'html/demo', { title: '清缓存后' });
    assert.equal(third.html, '<p>清缓存后</p>');
});

test('模板名不能越出模板根目录', async () => {
    const dir = await makeTempDir('shotium-escape-');
    await writeFile(path.join(dir, 'a.html'), 'x', 'utf8');
    await assert.rejects(() => renderFile([dir], '../a'), /找不到模板/);
});
