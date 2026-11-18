import { ActionError } from '../shared/errors.js';
import { RetCode } from '../shared/retcode.js';
import { ok } from './response.js';

/**
 * 插件管理元动作
 *
 * 内核级动作，与具体平台无关，不需要 `self` / `accountId`。
 * 命名用 `plugin.` 前缀。
 *
 * ```js
 * await bot.call('plugin.list');
 * await bot.call('plugin.disable', { id: 'example' });
 * await bot.call('plugin.enable', { id: 'example' });
 * await bot.call('plugin.pause', { id: 'example' });
 * await bot.call('plugin.resume', { id: 'example' });
 * await bot.call('plugin.reload', { id: 'example' });
 * ```
 *
 * 只做转发与参数校验。
 *
 * @param {import('./dispatcher.js').ActionDispatcher} dispatcher
 * @param {() => any} getApp 惰性取 App
 */
export function registerPluginActions(dispatcher, getApp) {
    /** 从参数里取插件 ID，缺失直接报 10003 */
    const requireId = (params) => {
        const id = params?.id;
        if (typeof id !== 'string' || !id) {
            throw new ActionError('缺少参数 id（插件 ID）', RetCode.BAD_PARAM);
        }
        return id;
    };

    /** 简要状态，只输出可序列化字段 */
    const summaryOf = (instance) => ({
        id: instance.id,
        name: instance.manifest.name,
        version: instance.manifest.version,
        state: instance.state,
        generation: instance.generation,
        error: instance.error,
    });

    dispatcher.register('plugin.list', () => ok(getApp().plugins.list()));

    dispatcher.register('plugin.enable', async ({ params }) => {
        const id = requireId(params);
        const app = getApp();
        const instance = await app.plugins.enable(id);
        return ok(summaryOf(instance));
    });

    dispatcher.register('plugin.disable', async ({ params }) => {
        const id = requireId(params);
        const app = getApp();
        const instance = await app.plugins.disable(id);
        return ok(summaryOf(instance));
    });

    dispatcher.register('plugin.pause', ({ params }) => {
        const id = requireId(params);
        return ok(summaryOf(getApp().plugins.pause(id)));
    });

    dispatcher.register('plugin.resume', async ({ params }) => {
        const id = requireId(params);
        // 恢复要等 `onResume` 跑完、闸门打开才返回
        const instance = await getApp().plugins.resume(id);
        return ok(summaryOf(instance));
    });

    dispatcher.register('plugin.reload', async ({ params }) => {
        const id = requireId(params);
        const app = getApp();
        const instance = await app.plugins.reload(id);
        return ok(summaryOf(instance));
    });

    return dispatcher;
}
