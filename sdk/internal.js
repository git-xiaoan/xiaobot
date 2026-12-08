/**
 * xiaobot SDK · 内部运行时
 *
 * **不是插件作者 API。** 这里的构件是框架自己组装运行时用的
 * （`src/core/plugin/runtime.js` 走相对路径引用，不经过这里），
 * 或者需要在测试里手工搭建一个最小 ctx 时用。
 *
 * 插件包只应 import `xiaobot/sdk`——那里是稳定契约。
 * 从子路径引到这里意味着依赖实现细节，框架重构时不受兼容保证。
 *
 * @module sdk/internal
 */

export { createRuntime, normalizeExports, mergeDeclarations } from './runtime/context.js';
export { RuleTable } from './runtime/rules.js';
export { Timers } from './runtime/timers/index.js';
export { PluginStorage, StorageFile } from './runtime/storage/index.js';
export {
    PluginConfig,
    PluginConfigFile,
    backfillDefaults,
    deployDefaults,
    validateConfigDeclarations,
} from './runtime/config/index.js';
export { declarationsOf, applyPlugin } from './runtime/declarations.js';
