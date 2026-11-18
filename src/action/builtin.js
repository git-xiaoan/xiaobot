import { IMPL, ONEBOT_VERSION, VERSION } from '../shared/version.js';
import { ok } from './response.js';

/**
 * 注册内核元动作
 *
 * 元动作不需要 self，与具体机器人平台无关。
 * @param {import('./dispatcher.js').ActionDispatcher} dispatcher
 * @param {() => any} getApp 惰性取 App
 */
export function registerBuiltinActions(dispatcher, getApp) {
    dispatcher.register('get_version', () =>
        ok({
            impl: IMPL,
            version: VERSION,
            onebot_version: ONEBOT_VERSION,
        })
    );

    /** 实现端整体状态 */
    dispatcher.register('get_status', () => {
        const app = getApp();
        const bots = app.accounts.list().map((account) => ({
            self: { ...account.self },
            online: account.online,
            status: account.status,
        }));
        return ok({ good: bots.some((bot) => bot.online), bots });
    });

    dispatcher.register('get_supported_actions', () => ok(getApp().supportedActions()));

    return dispatcher;
}
