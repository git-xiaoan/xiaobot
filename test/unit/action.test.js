import test from 'node:test';
import assert from 'node:assert/strict';
import { ActionDispatcher } from '../../src/action/dispatcher.js';
import { registerBuiltinActions } from '../../src/action/builtin.js';
import { ok, fail, fromError } from '../../src/action/response.js';
import { RetCode } from '../../src/shared/retcode.js';
import { AccountManager } from '../../src/core/account/manager.js';
import { AccountStatus } from '../../src/core/account/status.js';
import { seg } from '../../src/shared/message/segment.js';
import { ActionError } from '../../src/shared/errors.js';
import { logger } from '../../src/shared/logger/logger.js';

// 用例结束后摘掉写入端，避免影响同进程内的其它文件
test.after(() => logger.use({ write: () => {} }));

function setup() {
    const accounts = new AccountManager();
    accounts.register({ id: 'bot', self: { platform: 'mock', user_id: '1' }, adapterId: 'a1' });
    accounts.setStatus('bot', AccountStatus.ONLINE);

    const adapters = new Map();
    adapters.set('a1', {
        type: 'fake',
        capabilities: {
            supportsAction: (action) => ['send_message', 'get_self_info'].includes(action),
            supportsDetailType: () => true,
            segments: new Set(['text']),
        },
        callAction: async ({ action }) => (action === 'send_message' ? ok({ message_id: 'm1' }) : ok({})),
    });

    const dispatcher = new ActionDispatcher({ accounts, adapters, timeoutMs: 1000 });
    registerBuiltinActions(dispatcher, () => ({
        accounts,
        supportedActions: () => ['send_message', 'get_version'],
    }));
    return { accounts, adapters, dispatcher };
}

test('响应构造与异常映射', () => {
    assert.deepEqual(ok({ a: 1 }), { status: 'ok', retcode: 0, data: { a: 1 }, message: '' });
    assert.equal(fail(10002, 'no').status, 'failed');

    const mapped = fromError(new ActionError('boom', RetCode.BAD_PARAM));
    assert.equal(mapped.retcode, RetCode.BAD_PARAM);
    assert.equal(fromError(new Error('x')).retcode, RetCode.INTERNAL_HANDLER_ERROR);
});

test('内置元动作不需要账号', async () => {
    const { dispatcher } = setup();
    const version = await dispatcher.call({ action: 'get_version' });
    assert.equal(version.status, 'ok');
    assert.equal(version.data.onebot_version, '12');

    const status = await dispatcher.call({ action: 'get_status' });
    assert.equal(status.data.bots[0].self.user_id, '1');
});

test('未指定账号返回 10101', async () => {
    const { dispatcher } = setup();
    const response = await dispatcher.call({ action: 'send_message', params: {} });
    assert.equal(response.retcode, RetCode.WHO_AM_I);
});

test('silent 的回复只显示不落盘', async () => {
    const { dispatcher } = setup();
    const lines = [];
    logger.use({ write: (level, message, options) => lines.push({ level, message, file: options?.file !== false }) });

    const params = { detail_type: 'private', user_id: '2', message: 'hello' };
    await dispatcher.call({ accountId: 'bot', action: 'send_message', params, origin: 'Command' });
    await dispatcher.call({ accountId: 'bot', action: 'send_message', params, origin: 'Command', silent: true });

    assert.equal(lines.length, 2);
    assert.equal(lines[0].file, true, '普通回复照常落盘');
    assert.equal(lines[1].file, false, 'silent 的回复不写文件');
    assert.match(lines[1].message, /hello/, '内容仍交给控制台显示');
});

test('未知账号返回 10102', async () => {
    const { dispatcher } = setup();
    const response = await dispatcher.call({ accountId: 'nope', action: 'send_message', params: {} });
    assert.equal(response.retcode, RetCode.UNKNOWN_SELF);
});

test('适配器不支持的动作返回 10002', async () => {
    const { dispatcher } = setup();
    const response = await dispatcher.call({ accountId: 'bot', action: 'get_group_list', params: {} });
    assert.equal(response.retcode, RetCode.UNSUPPORTED_ACTION);
});

test('参数缺失返回 10003，且校验在调用适配器之前', async () => {
    const { dispatcher } = setup();
    const response = await dispatcher.call({ accountId: 'bot', action: 'send_message', params: {} });
    assert.equal(response.retcode, RetCode.BAD_PARAM);
});

test('不支持的消息段返回 10005', async () => {
    const { dispatcher } = setup();
    const response = await dispatcher.call({
        accountId: 'bot',
        action: 'send_message',
        params: { detail_type: 'private', user_id: '9', message: [seg.image('f')] },
    });
    assert.equal(response.retcode, RetCode.UNSUPPORTED_SEGMENT);
});

test('成功调用会原样回传 echo', async () => {
    const { dispatcher } = setup();
    const response = await dispatcher.call({
        accountId: 'bot',
        action: 'send_message',
        params: { detail_type: 'private', user_id: '9', message: 'hi' },
        echo: 'e-1',
    });
    assert.equal(response.status, 'ok');
    assert.equal(response.echo, 'e-1');
});

test('账号离线时拒绝调用', async () => {
    const { accounts, dispatcher } = setup();
    accounts.setStatus('bot', AccountStatus.OFFLINE);
    const response = await dispatcher.call({
        accountId: 'bot',
        action: 'send_message',
        params: { detail_type: 'private', user_id: '9', message: 'hi' },
    });
    assert.equal(response.retcode, RetCode.PLATFORM_ERROR);
});

test('出站也校验 detail_type：未声明的直接在框架侧拒绝', async () => {
    const accounts = new AccountManager();
    accounts.register({ id: 'bot', self: { platform: 'mock', user_id: '1' }, adapterId: 'a1' });
    accounts.setStatus('bot', AccountStatus.ONLINE);

    let entered = 0;
    const adapters = new Map();
    adapters.set('a1', {
        type: 'fake',
        capabilities: {
            supportsAction: () => true,
            // 与 discord / qqguild 一致：只支持私聊与频道
            supportsDetailType: (detailType) => ['private', 'channel'].includes(detailType),
            segments: new Set(['*']),
        },
        callAction: async () => {
            entered += 1;
            return ok({ message_id: 'm1' });
        },
    });

    const dispatcher = new ActionDispatcher({ accounts, adapters, timeoutMs: 1000 });
    const response = await dispatcher.call({
        accountId: 'bot',
        action: 'send_message',
        params: { detail_type: 'group', group_id: '9', message: 'hi' },
    });

    assert.equal(response.status, 'failed');
    assert.equal(response.retcode, RetCode.UNSUPPORTED_PARAM);
    assert.match(response.message, /不支持 detail_type=group/);
    assert.equal(entered, 0, '校验在进适配器之前完成，不该白跑一次');
});

/** 支持任意声明动作的适配器，用于验证参数契约表 */
function setupWithActions(actions) {
    const accounts = new AccountManager();
    accounts.register({ id: 'bot', self: { platform: 'mock', user_id: '1' }, adapterId: 'a1' });
    accounts.setStatus('bot', AccountStatus.ONLINE);

    const calls = [];
    const adapters = new Map();
    adapters.set('a1', {
        type: 'fake',
        capabilities: {
            supportsAction: (action) => actions.includes(action),
            supportsDetailType: () => true,
            segments: new Set(['text']),
        },
        callAction: async ({ action, params }) => {
            calls.push({ action, params });
            return ok({});
        },
    });

    const dispatcher = new ActionDispatcher({ accounts, adapters, timeoutMs: 1000 });
    return { accounts, adapters, dispatcher, calls };
}

test('标准动作按参数表校验，缺失返回 10003 且不进适配器', async () => {
    const { dispatcher, calls } = setupWithActions(['delete_message', 'set_group_name']);

    const noId = await dispatcher.call({ accountId: 'bot', action: 'delete_message', params: {} });
    assert.equal(noId.retcode, RetCode.BAD_PARAM);
    assert.match(noId.message, /message_id/);

    const noName = await dispatcher.call({
        accountId: 'bot',
        action: 'set_group_name',
        params: { group_id: '1' },
    });
    assert.equal(noName.retcode, RetCode.BAD_PARAM);
    assert.match(noName.message, /group_name/);

    assert.equal(calls.length, 0, '参数不合法时不应调用适配器');
});

test('标准动作参数齐全时正常下发', async () => {
    const { dispatcher, calls } = setupWithActions(['delete_message']);
    const response = await dispatcher.call({
        accountId: 'bot',
        action: 'delete_message',
        params: { message_id: 'm-1' },
    });
    assert.equal(response.status, 'ok');
    assert.equal(calls[0].params.message_id, 'm-1');
});

test('无参数的标准动作不做参数校验', async () => {
    const { dispatcher, calls } = setupWithActions(['get_group_list', 'get_self_info']);
    assert.equal((await dispatcher.call({ accountId: 'bot', action: 'get_group_list', params: {} })).status, 'ok');
    assert.equal((await dispatcher.call({ accountId: 'bot', action: 'get_self_info', params: {} })).status, 'ok');
    assert.equal(calls.length, 2);
});

test('扩展动作不套用标准参数表，交由适配器判断', async () => {
    const { dispatcher, calls } = setupWithActions(['qq.set_group_ban']);
    const response = await dispatcher.call({ accountId: 'bot', action: 'qq.set_group_ban', params: {} });
    assert.equal(response.status, 'ok', '扩展动作的契约属于适配器，内核不预判');
    assert.equal(calls.length, 1);
});

test('send_message 的目标字段随 detail_type 变化', async () => {
    const { dispatcher } = setupWithActions(['send_message']);
    const base = { accountId: 'bot', action: 'send_message' };

    const noType = await dispatcher.call({ ...base, params: { message: 'hi' } });
    assert.equal(noType.retcode, RetCode.BAD_PARAM);
    assert.match(noType.message, /detail_type/);

    const badType = await dispatcher.call({ ...base, params: { detail_type: 'topic', message: 'hi' } });
    assert.equal(badType.retcode, RetCode.BAD_PARAM);
    assert.match(badType.message, /不支持 detail_type/);

    const groupNoId = await dispatcher.call({ ...base, params: { detail_type: 'group', message: 'hi' } });
    assert.equal(groupNoId.retcode, RetCode.BAD_PARAM);
    assert.match(groupNoId.message, /group_id/);

    const channelPartial = await dispatcher.call({
        ...base,
        params: { detail_type: 'channel', guild_id: 'g', message: 'hi' },
    });
    assert.equal(channelPartial.retcode, RetCode.BAD_PARAM);
    assert.match(channelPartial.message, /channel_id/);
});

test('channel 允许省略 guild_id（平台无 guild 概念时）', async () => {
    const { dispatcher, calls } = setupWithActions(['send_message']);

    const response = await dispatcher.call({
        accountId: 'bot',
        action: 'send_message',
        params: { detail_type: 'channel', channel_id: '555', message: 'hi' },
    });

    assert.equal(response.status, 'ok', '与 Bot.sendChannel(null, …) 的契约一致');
    assert.equal(calls[0].params.channel_id, '555');
    assert.equal(calls[0].params.guild_id, undefined, '不传就不带这个字段');
});

test('params 为 null 时按空参数处理，报 10003 而不是 20002', async () => {
    const { dispatcher } = setupWithActions(['delete_message']);

    const response = await dispatcher.call({ accountId: 'bot', action: 'delete_message', params: null });
    assert.equal(response.status, 'failed');
    assert.equal(response.retcode, RetCode.BAD_PARAM, '不是处理器错误');
    assert.match(response.message, /message_id/);
    assert.doesNotMatch(response.message, /Cannot read properties/);
});

test('message 为 null 时拒绝，不静默发出空消息', async () => {
    const { dispatcher, calls } = setupWithActions(['send_message']);

    const response = await dispatcher.call({
        accountId: 'bot',
        action: 'send_message',
        params: { detail_type: 'private', user_id: '1', message: null },
    });

    assert.equal(response.status, 'failed');
    assert.equal(response.retcode, RetCode.BAD_PARAM);
    assert.match(response.message, /缺少 message/);
    assert.equal(calls.length, 0, '不该进适配器');
});

test('send_message 的归一化结果不改写调用方的 params', async () => {
    const { dispatcher, calls } = setupWithActions(['send_message']);
    const params = { detail_type: 'private', user_id: '9', message: 'hi' };

    const response = await dispatcher.call({ accountId: 'bot', action: 'send_message', params });
    assert.equal(response.status, 'ok');

    assert.equal(params.message, 'hi', '调用方对象保持原样');
    assert.deepEqual(calls[0].params.message, [{ type: 'text', data: { text: 'hi' } }], '适配器拿到归一化后的数组');
    assert.notEqual(calls[0].params, params, '下发给适配器的是新对象');
});

test('出站媒体缓存不改写调用方持有的消息段', async () => {
    // 1x1 像素 PNG，base64 编码
    const png =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const message = [{ type: 'image', data: { file_id: `base64://${png}` } }];
    const original = `base64://${png}`;

    const accounts = new AccountManager();
    accounts.register({ id: 'bot', self: { platform: 'mock', user_id: '1' }, adapterId: 'a1' });
    accounts.setStatus('bot', AccountStatus.ONLINE);
    const calls = [];
    const adapters = new Map([
        [
            'a1',
            {
                type: 'fake',
                capabilities: {
                    supportsAction: () => true,
                    supportsDetailType: () => true,
                    segments: new Set(['image']),
                },
                callAction: async ({ params }) => {
                    calls.push(params);
                    return ok({});
                },
            },
        ],
    ]);
    const dispatcher = new ActionDispatcher({
        accounts,
        adapters,
        timeoutMs: 5000,
        cacheConfig: { enabled: true, maxMb: 64, maxFileMb: 8 },
    });

    const response = await dispatcher.call({
        accountId: 'bot',
        action: 'send_message',
        params: { detail_type: 'private', user_id: '1', message },
    });

    assert.equal(response.status, 'ok');
    assert.equal(message[0].data.file_id, original, '调用方的消息段不被改写');
    assert.equal(message[0].data.file_path, undefined, '也不该多出缓存字段');
    assert.match(String(calls[0].message[0].data.file_id), /cache/, '适配器拿到的才是缓存后的本地路径');
});

test('动作超时返回 20002（处理器错误），不是网络错误', async () => {
    const accounts = new AccountManager();
    accounts.register({ id: 'bot', self: { platform: 'mock', user_id: '1' }, adapterId: 'a1' });
    accounts.setStatus('bot', AccountStatus.ONLINE);

    const dispatcher = new ActionDispatcher({
        accounts,
        adapters: new Map([
            [
                'a1',
                {
                    type: 'fake',
                    capabilities: {
                        supportsAction: () => true,
                        supportsDetailType: () => true,
                        segments: new Set(['*']),
                    },
                    callAction: () => new Promise(() => {}), // 永不 resolve
                },
            ],
        ]),
        timeoutMs: 20,
    });

    const response = await dispatcher.call({ accountId: 'bot', action: 'get_group_list' });
    assert.equal(response.status, 'failed');
    assert.equal(response.retcode, RetCode.INTERNAL_HANDLER_ERROR, '超时是处理器卡住，不应当当作网络错误重试');
    assert.match(response.message, /超时/);
});

test('内置动作同样受超时约束', async () => {
    const accounts = new AccountManager();
    const dispatcher = new ActionDispatcher({ accounts, adapters: new Map(), timeoutMs: 20 });
    dispatcher.register('slow_op', () => new Promise(() => {}));

    const response = await dispatcher.call({ action: 'slow_op' });
    assert.equal(response.status, 'failed');
    assert.equal(response.retcode, RetCode.INTERNAL_HANDLER_ERROR);
});

test('get_status 的 good 反映「有没有在线账号」', async () => {
    const { accounts, dispatcher } = setup();

    const online = await dispatcher.call({ action: 'get_status' });
    assert.equal(online.data.good, true);
    assert.equal(online.data.bots[0].online, true);

    accounts.setStatus('bot', AccountStatus.OFFLINE);
    const offline = await dispatcher.call({ action: 'get_status' });
    assert.equal(offline.data.good, false, '全部离线时 good 必须为 false');
    assert.equal(offline.data.bots[0].online, false);
});

test('重复注册动作抛 ConfigError', () => {
    const dispatcher = new ActionDispatcher({ accounts: new AccountManager(), adapters: new Map() });
    dispatcher.register('dup', () => ok());
    assert.throws(() => dispatcher.register('dup', () => ok()), /动作重复注册/);
});

test('适配器返回 failed 但没给 retcode 时用 20002', async () => {
    const accounts = new AccountManager();
    accounts.register({ id: 'bot', self: { platform: 'mock', user_id: '1' }, adapterId: 'a1' });
    accounts.setStatus('bot', AccountStatus.ONLINE);

    const dispatcher = new ActionDispatcher({
        accounts,
        adapters: new Map([
            [
                'a1',
                {
                    type: 'fake',
                    capabilities: {
                        supportsAction: () => true,
                        supportsDetailType: () => true,
                        segments: new Set(['*']),
                    },
                    callAction: async () => ({ status: 'failed', message: '上游拒绝' }),
                },
            ],
        ]),
        timeoutMs: 1000,
    });

    const response = await dispatcher.call({ accountId: 'bot', action: 'get_group_list' });
    assert.equal(response.status, 'failed');
    assert.equal(response.retcode, RetCode.INTERNAL_HANDLER_ERROR);
    assert.equal(response.message, '上游拒绝');
});
