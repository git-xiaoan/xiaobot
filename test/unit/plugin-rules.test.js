import test from 'node:test';
import assert from 'node:assert/strict';
import { RuleTable } from '../../sdk/runtime/rules.js';

const handler = () => {};

test('priority 只认数字，其它类型按默认 5000', () => {
    const table = new RuleTable();

    table.add({ reg: '^a$', handler, priority: 100 });
    table.add({ reg: '^b$', handler, priority: null });
    table.add({ reg: '^c$', handler, priority: '200' });
    table.add({ reg: '^d$', handler, priority: Number.NaN });

    const priorities = table.describe().map((item) => item.priority);
    // `Number(null)` 是 0，若不校验就会排到所有默认规则之前
    assert.deepEqual(priorities, [100, 5000, 5000, 5000]);
});

test('省略 priority 时用 5000', () => {
    const table = new RuleTable();
    table.add({ reg: '^a$', handler });

    assert.equal(table.describe().at(0).priority, 5000);
});

test('处理函数不是函数时直接报错', () => {
    const table = new RuleTable();
    assert.throws(() => table.add({ reg: '^a$', handler: 'nope' }), /处理函数必须是函数/);
});

test('byIndex 按宿主带回的 index 找回实现，注销后失效', () => {
    const table = new RuleTable();
    const off = table.add({ reg: '^a$', handler });
    const [entry] = table.describe();

    assert.equal(table.byIndex(entry.index).handler, handler);

    off();
    assert.equal(table.byIndex(entry.index), null);
});
