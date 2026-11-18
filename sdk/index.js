/// <reference path="./types.d.ts" />
/**
 * xiaobot 插件 SDK
 *
 * 插件只支持继承写法
 *
 * ```js
 * import { Plugin } from 'xiaobot/sdk';
 *
 * export default class Demo extends Plugin {
 *     constructor() {
 *         super({ title: '示例', dsc: '演示', event: 'message', apps: [help] });
 *     }
 * }
 * ```
 *
 * 插件名（ID）取自 `package.json` 的 `name`；`title` 只是这个子类的标识，
 * 一个包可以导出多个子类：`export default [A, B, C]`。
 *
 * **这个文件是插件的稳定契约**：只导出「写插件真的会遇到」的东西。
 * 运行时内部构件（`createRuntime`、`RuleTable`、`Timers`、`WorkerStorage`…）
 * 在 `xiaobot/sdk/internal`，那里不承诺兼容。
 *
 * 插件不需要框架的任何内部模块：路径与日志是模块级单例，其余能力
 * （配置、存储、定时器、渲染、服务）在 `this.ctx` / `Plugin` 的 getter 上。
 */

// ── 写插件必需 ──────────────────────────────────────────────

export { Plugin } from './plugin.js';
export { Event } from '../src/event/event.js';
export { Bot } from '../src/core/account/bot.js';
export { seg, createSegment } from '../src/shared/message/segment.js';
export { extractText, toAltMessage } from '../src/shared/message/message.js';

// ── 全局路径 ────────────────────────────────────────────────
// 模块顶层就要算路径时用（`ctx.paths` 在 setup 之前不存在）；
// 已进入生命周期钩子的代码优先用 `this.paths`。两者是同一个对象。

export { PATHS as paths } from '../src/shared/paths.js';

// ── 日志 ────────────────────────────────────────────────────
// 模块级单例：插件在任意文件里 `import { logger } from 'xiaobot/sdk'` 就能用，
// 不需要谁把实例传进来。写入端由运行时装配，插件只管写内容 ——
// 归属（哪个插件、哪个模块）是内容的一部分，自己写进去。

export { logger } from '../src/shared/logger/logger.js';

// ── 通用工具 ────────────────────────────────────────────────

export { newId, withTimeout, messageOf, truncate, nowSeconds } from '../src/shared/util.js';
export { Semaphore } from '../src/shared/semaphore.js';

// ── 动作响应与错误 ──────────────────────────────────────────

export { ok, fail } from '../src/action/response.js';
export { RetCode } from '../src/shared/retcode.js';
export { ActionError, PluginError } from '../src/shared/errors.js';

// ── 枚举 ────────────────────────────────────────────────────

export { AccountStatus } from '../src/core/account/status.js';
