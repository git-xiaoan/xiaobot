import test from 'node:test';
import assert from 'node:assert/strict';
import { MockAdapter } from '../../src/adapters/mock/index.js';
import { makeFakeContext, waitFor } from '../helpers/adapter-harness.js';
import { runAdapterContract } from '../helpers/adapter-contract.js';

const ACCOUNT = { id: 'mock-bot', self: { platform: 'mock', user_id: '10000' }, online: true };

async function createHarness() {
    const { context, events } = makeFakeContext();
    context.accounts = () => [ACCOUNT];

    const adapter = new MockAdapter({ id: 'mock', config: { demo: false, persist: false }, context });
    adapter.accounts = context.accounts;
    await adapter.start();

    return {
        adapter,
        events,
        injectEvent: (event) => {
            adapter.simulateMessage({ text: event.alt_message ?? 'hi', self: ACCOUNT.self });
        },
        answer: () => {},
        async dispose() {
            await adapter.stop();
        },
    };
}

runAdapterContract({
    type: 'mock',
    create: createHarness,
    sampleEvent: {
        type: 'message',
        detail_type: 'private',
        alt_message: 'hi',
        self: ACCOUNT.self,
    },
    supportedAction: { action: 'send_message', params: { detail_type: 'private', user_id: '1', message: 'hi' } },
});

test('[mock] simulateMessage 可注入群消息', async () => {
    const { context, events } = makeFakeContext();
    context.accounts = () => [ACCOUNT];
    const adapter = new MockAdapter({ id: 'mock', config: { demo: false, persist: false }, context });
    adapter.accounts = context.accounts;
    await adapter.start();

    const event = adapter.simulateMessage({ detail_type: 'group', group_id: '30003', text: '/ping' });
    assert.equal(event.detail_type, 'group');
    assert.equal(event.group_id, '30003');
    // 上抛是异步的（要先缓存媒体），等一拍再断言
    await waitFor(() => events.length === 1, { message: '事件应被上抛' });

    await adapter.stop();
});
