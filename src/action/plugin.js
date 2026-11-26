import { ActionError } from '../shared/errors.js';
import { RetCode } from '../shared/retcode.js';
import { ok } from './response.js';

/**
 * 插件管理元动作
 *
 * 内核级、与平台无关，不需要 `self` / `accountId`，命名统一 `plugin.` 前缀：
 * `list` / `enable` / `disable` / `pause` / `resume` / `reload`。
 * 只做转发与参数校验，返回形状统一为插件快照。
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

    /** 统一快照：与 `plugin.list` 的元素同形 */
    const summaryOf = (instance) => instance.summary();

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
