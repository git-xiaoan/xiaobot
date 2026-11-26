import test from 'node:test';
import assert from 'node:assert/strict';
import { ActionDispatcher } from '../../src/action/dispatcher.js';
import { registerPluginActions } from '../../src/action/plugin.js';
import { AccountManager } from '../../src/core/account/manager.js';
import { RetCode } from '../../src/shared/retcode.js';
import { PluginState } from '../../src/core/plugin/instance.js';

/** 假管理器：只记录调用，返回可序列化状态 */
function fakePlugins() {
    const calls = [];
    const make = (id, state, generation = 1) => ({
        id,
        manifest: { name: `插件 ${id}`, version: '1.0.0' },
        state,
        generation,
        error: null,
        summary() {
            return { id, name: `插件 ${id}`, version: '1.0.0', state, generation, error: null };
        },
    });

    return {
        calls,
        plugins: {
            list: () => [make('alpha', PluginState.ACTIVE), make('beta', PluginState.DISABLED)],
            enable: async (id) => {
                calls.push(['enable', id]);
                return make(id, PluginState.ACTIVE, 2);
            },
            disable: async (id) => {
                calls.push(['disable', id]);
                return make(id, PluginState.DISABLED, 2);
            },
            reload: async (id) => {
                calls.push(['reload', id]);
                return make(id, PluginState.ACTIVE, 3);
            },
        },
    };
}

function setup() {
    const dispatcher = new ActionDispatcher({ accounts: new AccountManager(), adapters: new Map() });
    const fake = fakePlugins();
    registerPluginActions(dispatcher, () => fake);
    return { dispatcher, ...fake };
}

test('plugin.list 返回插件概况', async () => {
    const { dispatcher } = setup();
    const response = await dispatcher.call({ action: 'plugin.list' });

    assert.equal(response.status, 'ok');
    assert.deepEqual(
        response.data.map((item) => item.id),
        ['alpha', 'beta']
    );
    assert.equal(response.data[0].state, 'active');
});

test('plugin.enable / disable / reload 转发到管理器', async () => {
    const { dispatcher, calls } = setup();

    const enabled = await dispatcher.call({ action: 'plugin.enable', params: { id: 'alpha' } });
    assert.equal(enabled.status, 'ok');
    assert.equal(enabled.data.state, 'active');

    const disabled = await dispatcher.call({ action: 'plugin.disable', params: { id: 'alpha' } });
    assert.equal(disabled.data.state, 'disabled');

    const reloaded = await dispatcher.call({ action: 'plugin.reload', params: { id: 'alpha' } });
    assert.equal(reloaded.data.generation, 3, '重载应递增代次');

    assert.deepEqual(calls, [
        ['enable', 'alpha'],
        ['disable', 'alpha'],
        ['reload', 'alpha'],
    ]);
});

test('缺少 id 参数返回 10003 且不触达管理器', async () => {
    const { dispatcher, calls } = setup();
    for (const action of ['plugin.enable', 'plugin.disable', 'plugin.reload']) {
        const response = await dispatcher.call({ action, params: {} });
        assert.equal(response.retcode, RetCode.BAD_PARAM, `${action} 应报参数错误`);
        assert.match(response.message, /id/);
    }
    assert.equal(calls.length, 0, '参数不合法时不应调用管理器');
});

test('插件管理动作不需要账号', async () => {
    const { dispatcher } = setup();
    // 不传 accountId：内置动作走短路径，账号表为空也能工作
    const response = await dispatcher.call({ action: 'plugin.list' });
    assert.equal(response.status, 'ok');
});
