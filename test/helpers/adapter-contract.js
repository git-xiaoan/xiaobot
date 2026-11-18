import test from 'node:test';
import assert from 'node:assert/strict';
import { validateEvent } from '../../src/event/validate.js';
import { RetCode } from '../../src/shared/retcode.js';
import { captureResponse, waitFor } from './adapter-harness.js';

/**
 * 适配器契约测试
 *
 * 任何适配器（官方或第三方）都必须通过这套用例。它只依赖适配器 SPI：
 * - `type` 与 `capabilities`
 * - `start` / `stop` 生命周期
 * - `callAction` 的响应格式与错误码语义
 * - 入站事件必须符合 OneBot v12 结构
 *
 * @param {{
 *   type: string,
 *   create: () => Promise<{
 *     adapter: any,
 *     events: Array<{ event: any }>,
 *     injectEvent: (event: any) => Promise<void> | void,
 *     answer: (map: Record<string, any>) => void,
 *     dispose: () => Promise<void>,
 *   }>,
 *   sampleEvent: any,
 *   supportedAction: { action: string, params?: Record<string, any> },
 *   unsupportedAction?: { action: string },
 * }} spec
 */
export function runAdapterContract(spec) {
    const { type, create, sampleEvent, supportedAction } = spec;
    const unsupportedAction = spec.unsupportedAction ?? { action: 'xb.not_implemented' };

    const withAdapter = (fn) => async () => {
        const harness = await create();
        try {
            await fn(harness);
        } finally {
            await harness.dispose();
        }
    };

    test(`[contract:${type}] 声明了可用的 type 与 capabilities`, async () => {
        const harness = await create();
        try {
            const { adapter } = harness;
            assert.equal(adapter.type, type, '适配器 type 必须与注册名一致');

            const caps = adapter.capabilities;
            assert.ok(caps.actions instanceof Set, 'capabilities.actions 必须是 Set');
            assert.ok(caps.segments instanceof Set, 'capabilities.segments 必须是 Set');
            assert.ok(Array.isArray(caps.transports) && caps.transports.length > 0, 'capabilities.transports 不能为空');
            assert.ok(caps.supportsAction(supportedAction.action), `应当支持动作 ${supportedAction.action}`);

            const json = caps.toJSON();
            assert.ok(Array.isArray(json.actions));
            assert.ok(Array.isArray(json.transports));
        } finally {
            await harness.dispose();
        }
    });

    test(
        `[contract:${type}] 入站事件符合 OneBot v12 结构`,
        withAdapter(async (harness) => {
            const before = harness.events.length;
            await harness.injectEvent(sampleEvent);

            const record = await waitFor(() => (harness.events.length > before ? harness.events[before] : null), {
                message: '适配器未上抛事件',
            });

            const checked = validateEvent(record.event);
            assert.equal(checked.ok, true, `事件结构不合法: ${checked.errors?.join('; ')}`);
            assert.ok(record.event.id, '事件必须有 id');
            assert.ok(typeof record.event.time === 'number', '事件必须有 time');
            assert.ok(record.event.self?.platform, '非元事件必须有 self.platform');
        })
    );

    test(
        `[contract:${type}] callAction 返回合法的动作响应`,
        withAdapter(async (harness) => {
            harness.answer({
                [supportedAction.action]: { status: 'ok', retcode: 0, data: { ok: true }, message: '' },
            });

            const response = await harness.adapter.callAction({
                action: supportedAction.action,
                params: supportedAction.params ?? {},
                self: sampleEvent.self,
            });

            assert.ok(response && typeof response === 'object', '必须返回响应对象');
            assert.ok(['ok', 'failed'].includes(response.status), 'status 必须是 ok 或 failed');
            assert.equal(Number.isInteger(response.retcode), true, 'retcode 必须是整数');
            assert.equal(typeof response.message, 'string', 'message 必须是字符串');
            assert.equal(response.status, 'ok');
            assert.equal(response.retcode, RetCode.OK);
        })
    );

    test(
        `[contract:${type}] 不支持的动作返回 10002 语义`,
        withAdapter(async (harness) => {
            harness.answer({});
            const response = await captureResponse(() =>
                harness.adapter.callAction({ action: unsupportedAction.action, params: {}, self: sampleEvent.self })
            );

            assert.equal(response.status, 'failed');
            assert.equal(response.retcode, RetCode.UNSUPPORTED_ACTION, `期望 10002，实际 ${response.retcode}`);
        })
    );

    test(
        `[contract:${type}] stop 可重复调用且不抛错`,
        withAdapter(async (harness) => {
            await harness.adapter.stop();
            await harness.adapter.stop();
        })
    );
}
