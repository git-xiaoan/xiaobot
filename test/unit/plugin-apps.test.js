/**
 * 功能模块（`apps`）装配
 *
 * 覆盖三件事：
 *   ① 模块的规则继承模块级 `event` / `priority`，再退回插件级默认值
 *   ② 模块的业务方法挂到插件实例上，与类方法同权；重名在构造期报错
 *   ③ 规则 `fnc` 指向不存在的处理函数时，构造期立刻报错（不做两段式校验）
 *
 * 没有目录扫描：模块由插件类自己 `import` 后放进 `super({ apps })`。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Plugin } from '../../sdk/plugin.js';

test('模块规则继承模块的 event / priority，再退回插件级默认值', () => {
    const plugin = new Plugin({
        title: '测试插件',
        event: 'message',
        priority: 5000,
        apps: [
            {
                title: 'A',
                event: 'notice',
                priority: 4000,
                rules: [{ reg: '^a$', fnc: 'a' }],
                a() {},
            },
            { title: 'B', rules: [{ reg: '^b$', fnc: 'b', priority: 3000 }], b() {} },
        ],
    });

    const [a, b] = plugin.spec.rule;
    assert.equal(a.event, 'notice', '规则未写 event 时用模块的');
    assert.equal(a.priority, 4000, '规则未写 priority 时用模块的');
    assert.equal(b.event, 'message', '模块未写 event 时退回插件级');
    assert.equal(b.priority, 3000, '规则自己写的 priority 优先级最高');
});

test('模块业务方法挂到实例上，可以直接当方法调用', () => {
    let called = null;
    const plugin = new Plugin({
        title: '测试插件',
        apps: [
            {
                title: 'A',
                rules: [{ reg: '^a$', fnc: 'a' }],
                a() {
                    called = this;
                    return 'ok';
                },
            },
        ],
    });

    assert.equal(typeof plugin.a, 'function');
    assert.equal(plugin.a(), 'ok');
    assert.equal(called, plugin, 'this 必须是插件实例');
});

test('子标题按声明顺序收集并去重', () => {
    const plugin = new Plugin({ title: '测试插件', apps: [{ title: 'A' }, { title: 'B' }, { title: 'A' }] });
    assert.deepEqual(plugin.spec.titles, ['测试插件', 'A', 'B']);
});

test('两个模块写同名方法时构造期报错', () => {
    assert.throws(
        () =>
            new Plugin({
                title: '测试插件',
                apps: [
                    { title: 'A', x() {} },
                    { title: 'B', x() {} },
                ],
            }),
        /处理函数重名: x/
    );
});

test('模块方法与类方法撞名时报错，而不是静默覆盖', () => {
    class WithRun extends Plugin {
        constructor() {
            super({ title: '测试插件', apps: [{ title: 'A', run() {} }] });
        }
        run() {}
    }
    assert.throws(() => new WithRun(), /处理函数重名: run/);
});

test('模块字段既不是元数据也不是方法时明确报错', () => {
    assert.throws(() => new Plugin({ title: '测试插件', apps: [{ title: 'A', rule: [] }] }), /既不是元数据也不是方法/);
});

test('规则的 fnc 指向不存在的处理函数时构造期即报错', () => {
    assert.throws(
        () => new Plugin({ title: '测试插件', apps: [{ title: 'A', rules: [{ reg: '^a$', fnc: 'missing' }] }] }),
        /不存在的处理函数: missing/
    );
});

test('super({ rule }) 可以引用模块提供的方法', () => {
    const plugin = new Plugin({
        title: '测试插件',
        rule: [{ reg: '^a$', fnc: 'fromModule' }],
        apps: [{ title: 'A', fromModule() {} }],
    });
    assert.equal(typeof plugin.fromModule, 'function');
    assert.equal(plugin.spec.rule.length, 1);
});

test('super({ rule }) 与模块规则按声明顺序合并：类的在前', () => {
    const plugin = new Plugin({
        title: '测试插件',
        rule: [{ reg: '^x$', fnc: 'x' }],
        apps: [{ title: '模块', rules: [{ reg: '^y$', fnc: 'y' }], x() {}, y() {} }],
    });

    assert.deepEqual(
        plugin.spec.rule.map((rule) => String(rule.reg)),
        ['^x$', '^y$']
    );
});

test('boundHandlers 列出模块贡献的方法名（不含类方法）', () => {
    class WithClassMethod extends Plugin {
        constructor() {
            super({
                title: '测试插件',
                apps: [{ title: 'A', fromModule() {} }],
            });
        }
        fromClass() {}
    }
    const plugin = new WithClassMethod();

    assert.deepEqual(plugin.boundHandlers, ['fromModule']);
    assert.equal(typeof plugin.fromClass, 'function', '类方法本来就在实例上');
    assert.ok(!plugin.boundHandlers.includes('fromClass'));
});

test('模块里的 onLoad / onStart / onStop 不被当成业务方法绑定', () => {
    const plugin = new Plugin({
        title: '测试插件',
        apps: [{ title: 'A', onStart() {}, work() {} }],
    });

    assert.deepEqual(plugin.boundHandlers, ['work'], '钩子由框架驱动，不进 boundHandlers');
});

test('模块可声明 provides / inject / configs，合并进 spec', () => {
    const plugin = new Plugin({
        title: '测试插件',
        apps: [
            { title: 'A', provides: ['a'], inject: ['b'], configs: [{ source: 'a.yaml', target: 'a.yaml' }] },
            { title: 'B', provides: ['a', 'c'] },
        ],
    });

    assert.deepEqual(plugin.spec.provides, ['a', 'c'], 'provides 取并集');
    assert.deepEqual(plugin.spec.inject, ['b']);
    assert.equal(plugin.spec.configs.length, 1);
});

test('没有 apps 时 spec 仍然是完整形状', () => {
    const plugin = new Plugin({ title: '空插件' });

    assert.deepEqual(plugin.spec.apps, []);
    assert.deepEqual(plugin.spec.rule, []);
    assert.deepEqual(plugin.spec.titles, ['空插件']);
    assert.deepEqual(plugin.boundHandlers, []);
});
