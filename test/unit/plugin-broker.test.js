import test from 'node:test';
import assert from 'node:assert/strict';
import { ServiceBroker } from '../../src/core/plugin/broker.js';
import { PluginError } from '../../src/shared/errors.js';

test('同名插件服务不能被不同插件静默覆盖', () => {
    const first = { pluginId: 'first' };
    const second = { pluginId: 'second' };
    const broker = new ServiceBroker(async () => null);

    broker.register(first, 'shared', ['read']);
    assert.throws(
        () => broker.register(second, 'shared', ['write']),
        (error) => error instanceof PluginError && error.code === 'ERR_SERVICE_CONFLICT'
    );
    assert.deepEqual(broker.resolve('shared'), { pluginId: 'first', methods: ['read'] });
});

test('同一服务重复声明的方法名去重', () => {
    const host = { pluginId: 'first' };
    const broker = new ServiceBroker(async () => null);

    broker.register(host, 'shared', ['read', 'read', 'write']);
    assert.deepEqual(broker.resolve('shared'), { pluginId: 'first', methods: ['read', 'write'] });
});

test('同一插件可更新自己的服务方法', () => {
    const host = { pluginId: 'first' };
    const broker = new ServiceBroker(async () => null);

    broker.register(host, 'shared', ['read']);
    broker.register(host, 'shared', ['read', 'write']);
    assert.deepEqual(broker.resolve('shared'), { pluginId: 'first', methods: ['read', 'write'] });
});

test('蓝绿重载时新代次接管同名服务', () => {
    const previous = { pluginId: 'first' };
    const next = { pluginId: 'first' };
    const broker = new ServiceBroker(async () => null);

    broker.register(previous, 'shared', ['read']);
    broker.register(next, 'shared', ['read', 'write']);
    assert.deepEqual(broker.resolve('shared'), { pluginId: 'first', methods: ['read', 'write'] });

    // 旧代次释放时不能把新代次的注册摘掉
    broker.unregisterOwner(previous);
    assert.deepEqual(broker.resolve('shared'), { pluginId: 'first', methods: ['read', 'write'] });
});
