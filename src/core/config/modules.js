/**
 * 框架配置模块清单
 *
 * `resources/config/<模块>.yaml` 是各模块的默认配置，启动时会补到
 * 项目 `config/<模块>.yaml`；运行时正常只读取项目配置目录。
 *
 * 模块只有三个：`kernel.yaml` / `accounts.yaml` / `plugin.yaml`。
 * 适配器不走这里：`adapters/<type>.yaml` 是该类适配器的启动参数默认值。
 *
 * 注意区分：
 * - `plugin.yaml` 里的 `plugins` 映射：框架对单个插件的启用开关
 * - `config/<插件 ID>/` 目录：插件的业务配置
 */
export const CONFIG_MODULES = Object.freeze([
    { name: 'kernel', kind: 'object', desc: '内核：日志、动作超时、并发、去重、主人账号' },
    { name: 'accounts', kind: 'array', desc: '适配器实例与账号：一个元素 = 一个实例' },
    { name: 'plugin', kind: 'object', desc: '框架对插件的全局策略（默认启用、默认权限）' },
]);

/** 模块名集合，用于保留字校验 */
export const MODULE_NAMES = Object.freeze(CONFIG_MODULES.map((item) => item.name));

/**
 * config/ 下被框架占用的目录名
 *
 * 插件数据目录是 `config/<插件 ID>/`，因此插件 ID 不能与这些名字冲突。
 */
export const RESERVED_CONFIG_DIRS = Object.freeze([...MODULE_NAMES, 'adapters']);

/**
 * 模块的空值：列表模块给 `[]`，其余给 `{}`
 * @param {'object' | 'array'} kind
 */
export function emptyModuleValue(kind) {
    return kind === 'array' ? [] : {};
}
