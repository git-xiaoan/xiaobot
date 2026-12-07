import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { parse } from 'yaml';
import { Adapter } from '../../src/core/adapter/adapter.js';
import { AdapterCapabilities } from '../../src/core/adapter/capabilities.js';
import { AdapterRegistry } from '../../src/core/adapter/registry.js';
import { createAdapterContext } from '../../src/core/adapter/context.js';
import { connectionIdOf } from '../../src/core/account/account.js';
import { registerBuiltinAdapters } from '../../src/adapters/index.js';
import { WsClient } from '../../src/adapters/shared/ws-client.js';
import { waitFor } from '../helpers/adapter-harness.js';
import { ConfigError } from '../../src/shared/errors.js';
import { RetCode } from '../../src/shared/retcode.js';
import { DEFAULTS_DIR } from '../../src/shared/paths.js';
import { logger } from '../../src/shared/logger/logger.js';

const ADAPTER_DEFAULTS_DIR = path.join(DEFAULTS_DIR, 'adapters');

/** 接管日志写入端，返回收集到的行 */
function captureLogs(t) {
    /** @type {string[]} */
    const lines = [];
    logger.use({ write: (level, message) => lines.push(message) });
    t.after(() => logger.use({ write: () => {} }));
    return lines;
}

/** 造一个只声明给定能力的最小适配器 */
function stubAdapter(capabilities = {}) {
    const registry = new AdapterRegistry().register('stub', (options) => {
        const adapter = new Adapter(options);
        adapter.setCapabilities(capabilities);
        return adapter;
    });
    return registry.create('stub', { id: 'stub', config: {}, context: null });
}

// ── 能力声明 ───────────────────────────────────────────────

test('actions 的 * 表示透传全部动作', () => {
    const caps = new AdapterCapabilities({ actions: ['*'] });
    assert.equal(caps.supportsAction('send_message'), true);
    assert.equal(caps.supportsAction('anything_else'), true);

    const narrow = new AdapterCapabilities({ actions: ['send_message'] });
    assert.equal(narrow.supportsAction('send_message'), true);
    assert.equal(narrow.supportsAction('get_group_list'), false);
});

test('detailTypes 为空表示不限制', () => {
    assert.equal(new AdapterCapabilities().supportsDetailType('group'), true);
    const declared = new AdapterCapabilities({ detailTypes: ['private'] });
    assert.equal(declared.supportsDetailType('private'), true);
    assert.equal(declared.supportsDetailType('group'), false);
});

test('transports 未声明时为空集，supportsTransport 一律为假', () => {
    const caps = new AdapterCapabilities();
    assert.deepEqual(caps.transports, []);
    assert.equal(caps.supportsTransport('native'), false);
});

test('toJSON 输出副本，改它不影响能力对象', () => {
    const caps = new AdapterCapabilities({ actions: ['send_message'], features: { 'message.delete': true } });
    const json = caps.toJSON();
    json.actions.push('injected');
    json.features['message.delete'] = false;

    assert.deepEqual([...caps.actions], ['send_message']);
    assert.equal(caps.features['message.delete'], true);
});

// ── 基类默认实现 ──────────────────────────────────────────

test('transportKind 默认取 transports 的第一项', () => {
    const adapter = stubAdapter({ transports: ['ws-client', 'http'] });
    assert.equal(adapter.transportKind, 'ws-client');

    const configured = new Adapter({ id: 'x', config: { transport: 'http' }, context: null });
    configured.setCapabilities({ transports: ['ws-client', 'http'] });
    assert.equal(configured.transportKind, 'http');
});

test('listAccounts 默认返回 null（表示不提供查询）', async () => {
    assert.equal(await stubAdapter().listAccounts(), null);
});

test('未实现 callAction 时抛 20002', async () => {
    await assert.rejects(
        () => stubAdapter().callAction({ action: 'send_message', params: {} }),
        (error) => error.retcode === RetCode.UNSUPPORTED_ACTION
    );
});

// ── 注册表 ─────────────────────────────────────────────────

test('注册表接受工厂函数与 { create } 两种形态', () => {
    const registry = new AdapterRegistry();
    registry.register('fn', (options) => new Adapter(options));
    registry.register('obj', { create: (options) => new Adapter(options) });

    assert.ok(registry.create('fn', { id: 'a', context: null }) instanceof Adapter);
    assert.ok(registry.create('obj', { id: 'b', context: null }) instanceof Adapter);
});

test('重复注册与未知类型都抛错', () => {
    const registry = new AdapterRegistry().register('once', (options) => new Adapter(options));
    assert.throws(
        () => registry.register('once', (options) => new Adapter(options)),
        (error) => error instanceof ConfigError && /重复注册/.test(error.message)
    );
    assert.throws(() => registry.create('missing', { id: 'x', context: null }), ConfigError);
});

test('能力对象不与传入的数组/对象共享引用', () => {
    const transports = ['ws-client'];
    const features = { 'message.delete': true };
    const caps = new AdapterCapabilities({ transports, features });

    transports.push('ws-server');
    features['message.delete'] = false;

    assert.deepEqual(caps.transports, ['ws-client'], '外部改数组不应影响能力声明');
    assert.equal(caps.features['message.delete'], true, '外部改对象不应影响能力声明');
});

// ── SPI 上下文 ─────────────────────────────────────────────

test('reportStatus 在账号未注册时返回 false', () => {
    const context = createAdapterContext({
        adapterId: 'a',
        storage: { namespaceOf: () => ({}) },
        accounts: { list: () => [], getBySelf: () => null, setStatus: () => assert.fail('不应被调用') },
        adapters: new Map(),
        eventBus: { publish: () => {} },
        discoverAccount: () => {},
    });
    assert.equal(context.reportStatus({ platform: 'mock', user_id: '1' }, 'online'), false);
});

test('emit 对未声明的 detail_type 只告警一次', async (t) => {
    const lines = captureLogs(t);
    const caps = new AdapterCapabilities({ detailTypes: ['private'] });
    const published = [];

    const context = createAdapterContext({
        adapterId: 'demo',
        storage: { namespaceOf: () => ({}) },
        accounts: { list: () => [], getBySelf: () => null, setStatus: () => {} },
        adapters: new Map([['demo', { capabilities: caps }]]),
        eventBus: { publish: (event, meta) => published.push({ event, meta }) },
        discoverAccount: () => {},
    });

    const group = { id: 'e1', type: 'message', detail_type: 'group' };
    await context.emit(group);
    await context.emit({ ...group, id: 'e2' });

    const warned = lines.filter((line) => line.includes('未声明的 detail_type'));
    assert.equal(warned.length, 1, '同一 detail_type 只提示一次');
    assert.equal(published.length, 2, '告警不影响投递');
    assert.equal(published[0].meta.adapterId, 'demo');
    assert.equal(published[0].meta.connectionId, 'demo-default', '无 self 的事件退回实例默认值');
});

test('emit 的连接标识与账号侧一致（按 self 生成）', async () => {
    const published = [];
    const context = createAdapterContext({
        adapterId: 'demo',
        storage: { namespaceOf: () => ({}) },
        accounts: { list: () => [], getBySelf: () => null, setStatus: () => {} },
        adapters: new Map(),
        eventBus: { publish: (event, meta) => published.push({ event, meta }) },
        discoverAccount: () => {},
    });

    await context.emit({
        id: 'e1',
        type: 'message',
        detail_type: 'group',
        self: { platform: 'qq', user_id: '111' },
    });

    // 与 AccountActivation 绑定时生成的 connectionId 相同
    assert.equal(published[0].meta.connectionId, connectionIdOf('demo', { platform: 'qq', user_id: '111' }));
    assert.equal(published[0].meta.connectionId, 'demo-qq-111');
});

test('emit 允许 meta.connectionId 覆盖推导值', async () => {
    const published = [];
    const context = createAdapterContext({
        adapterId: 'demo',
        storage: { namespaceOf: () => ({}) },
        accounts: { list: () => [], getBySelf: () => null, setStatus: () => {} },
        adapters: new Map(),
        eventBus: { publish: (event, meta) => published.push({ event, meta }) },
        discoverAccount: () => {},
    });

    await context.emit(
        { id: 'e1', type: 'message', detail_type: 'group', self: { platform: 'qq', user_id: '111' } },
        { connectionId: 'custom-1' }
    );

    assert.equal(published[0].meta.connectionId, 'custom-1');
});

// ── 出厂配置与能力声明必须自洽 ────────────────────────────

test('出厂 adapters/*.yaml 里的 transport 必须被对应适配器声明', async (t) => {
    const registry = registerBuiltinAdapters(new AdapterRegistry());
    const entries = await readdir(ADAPTER_DEFAULTS_DIR);

    let checked = 0;
    for (const entry of entries) {
        if (!entry.endsWith('.yaml')) continue;
        const type = path.basename(entry, '.yaml');
        const config = parse(await readFile(path.join(ADAPTER_DEFAULTS_DIR, entry), 'utf8')) ?? {};
        if (typeof config.transport !== 'string') continue;

        const adapter = registry.create(type, { id: type, config, context: null });
        assert.equal(
            adapter.capabilities.supportsTransport(config.transport),
            true,
            `${type}.yaml 写了 transport=${config.transport}，但适配器只声明了 ${JSON.stringify(
                adapter.capabilities.transports
            )}`
        );
        checked += 1;
    }

    assert.ok(checked >= 5, `应至少校验 5 个适配器，实际 ${checked}`);
});

test('每个内置适配器的默认 transportKind 都落在自己的声明内', () => {
    const registry = registerBuiltinAdapters(new AdapterRegistry());
    for (const type of ['mock', 'onebot12', 'onebot11', 'telegram', 'discord', 'qqguild']) {
        const adapter = registry.create(type, { id: type, config: {}, context: null });
        const caps = adapter.capabilities;
        assert.ok(caps.transports.length > 0, `${type} 没有声明 transport`);
        assert.equal(
            caps.supportsTransport(adapter.transportKind),
            true,
            `${type} 的默认 transportKind=${adapter.transportKind} 不在声明内`
        );
    }
});

test('onebot12 的 endpoint：服务端报监听地址，客户端报目标地址', () => {
    const registry = registerBuiltinAdapters(new AdapterRegistry());

    const server = registry.create('onebot12', {
        id: 'ob12',
        config: { transport: 'ws-server', host: '0.0.0.0', port: 6700, path: '/onebot' },
        context: null,
    });
    assert.equal(server.endpoint, '0.0.0.0:6700/onebot');

    const client = registry.create('onebot12', {
        id: 'ob12',
        config: { transport: 'ws-client', url: 'ws://127.0.0.1:3001' },
        context: null,
    });
    assert.equal(client.endpoint, 'ws://127.0.0.1:3001');
});

// ── 连接日志分工 ───────────────────────────────────────────

function plainAdapter() {
    const registry = new AdapterRegistry().register('plain', (options) => new Adapter(options));
    return registry.create('plain', { id: 'plain', config: {}, context: null });
}

test('reportConnected 只标账号在线，不打印日志（日志归传输层）', (t) => {
    const lines = captureLogs(t);
    const adapter = plainAdapter();
    adapter.reportConnected();
    assert.equal(lines.length, 0);
});

test('reportReady 打一行「已就绪」，带端点与传输方式', (t) => {
    const lines = captureLogs(t);
    const adapter = plainAdapter();
    adapter.reportReady();
    assert.equal(lines.length, 1);
    assert.match(lines[0], /适配器 plain 已就绪/);
});

test('基类 connected 恒为 true（无长连接的适配器据此判定）', () => {
    assert.equal(plainAdapter().connected, true);
});

// ── 传输层连接日志 ─────────────────────────────────────────

test('WsClient：连上打「连接成功」，断开后按次数打「正在重连」，重连成功计数清零', async (t) => {
    const lines = captureLogs(t);
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address();

    const client = new WsClient({
        url: `ws://127.0.0.1:${port}`,
        name: 'ob11-test',
        reconnect: { interval: 20 },
    });
    t.after(async () => {
        await client.stop();
        server.close();
    });

    await client.start({ onEvent: () => {} });
    assert.ok(
        lines.some((line) => line.includes('适配器 ob11-test 连接成功')),
        '首次连接成功要打日志'
    );

    /** 踢掉当前所有连接，模拟服务端断开 */
    const kick = () => {
        for (const socket of server.clients) {
            socket.terminate();
        }
    };
    const countReconnect = (n) => lines.filter((line) => line.includes(`（第 ${n} 次）`)).length;

    kick();
    await waitFor(() => countReconnect(1) >= 1, { message: '未打印第 1 次重连' });
    assert.match(
        lines.find((line) => line.includes('（第 1 次）')),
        /连接失败，正在重连（第 1 次），20ms 后重试/
    );

    // 重连成功后次数清零：再断开一次仍然报「第 1 次」
    await waitFor(() => server.clients.size > 0, { message: '重连未成功' });
    kick();
    await waitFor(() => countReconnect(1) >= 2, { message: '重连成功后计数未清零' });
});

test('WsClient：首连还没成功就 stop()，start() 不会永久挂起', async () => {
    // 用一个必然连不上的端口：start() 会一直等首连
    const client = new WsClient({
        url: 'ws://127.0.0.1:1',
        name: 'unreachable',
        reconnect: { interval: 20 },
    });

    const started = client.start({ onEvent: () => {} }).then(
        () => 'resolved',
        (error) => (error?.message ? 'rejected' : 'rejected')
    );

    // 不 await start()，直接停；它必须自行结束
    await client.stop();
    const outcome = await Promise.race([
        started,
        new Promise((resolve) => setTimeout(() => resolve('hung'), 1000)),
    ]);
    assert.equal(outcome, 'rejected', 'stop() 应当让等待中的 start() 结束');
});
