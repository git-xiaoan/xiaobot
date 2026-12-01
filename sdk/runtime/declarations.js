import { PluginError } from '../../src/shared/errors.js';

/**
 * 插件声明落地
 *
 * `Plugin` 子类在 `super()` 里声明的规则，由这里翻译成框架注册。
 * 方法名（`fnc`）在这里解析并绑定到插件实例。
 */

/**
 * 读取插件的静态声明
 * @param {any} plugin Plugin 实例
 * @returns {{ title: string, titles: string[], dsc: string, provides: string[], inject: string[],
 *   injectOptional: string[] }}
 */
export function declarationsOf(plugin) {
    const spec = plugin?.spec ?? {};
    return {
        title: typeof spec.title === 'string' ? spec.title : '',
        // 一个类可以携带多个功能单元，各自有子标题
        titles: Array.isArray(spec.titles) ? spec.titles : [],
        dsc: typeof spec.dsc === 'string' ? spec.dsc : '',
        provides: unique(spec.provides),
        inject: unique(spec.inject),
        injectOptional: unique(spec.injectOptional),
    };
}

/**
 * 注册插件声明的全部触发源
 *
 * 只在装配期调用一次：规则写死在插件代码里，运行期不可增删。
 * @param {{ add: (options: any) => any }} table 规则表
 * @param {any} plugin Plugin 实例
 */
export function applyPlugin(table, plugin) {
    if (!plugin) return;
    const spec = plugin.spec ?? {};

    for (const [index, rule] of (spec.rule ?? []).entries()) {
        const label = `rule[${index}]`;
        const handler = bindMethod(plugin, rule?.fnc, label);
        const wrapped = async (session) => {
            plugin.e = session;
            return handler(session);
        };
        table.add({
            reg: rule?.reg,
            handler: wrapped,
            event: rule?.event ?? spec.event,
            priority: rule?.priority ?? spec.priority,
        });
    }
}

/**
 * 把 `fnc` 解析成绑定到插件实例的方法
 *
 * 两种写法：直接给函数，或给方法名（类方法与单元处理器同名同权）。
 * 两条路径都 `bind(plugin)`，处理器内 `this` 恒为插件实例。
 * @param {any} plugin
 * @param {string | Function} fnc
 * @param {string} label
 */
function bindMethod(plugin, fnc, label) {
    if (typeof fnc === 'function') return fnc.bind(plugin);
    if (typeof fnc === 'string' && fnc) {
        const method = plugin[fnc];
        if (typeof method === 'function') return method.bind(plugin);
        throw new PluginError(`${label} 的 fnc 指向不存在的处理函数: ${fnc}`);
    }
    throw new PluginError(`${label} 的 fnc 必须是方法名或函数`);
}

function unique(list) {
    return Array.isArray(list) ? [...new Set(list.filter((item) => typeof item === 'string' && item))] : [];
}
