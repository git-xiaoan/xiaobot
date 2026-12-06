/// <reference path="./index.d.ts" />
/**
 * xiaobot 插件 SDK
 *
 * 插件只支持继承写法：`export default class Demo extends Plugin { ... }`。
 * 插件名（ID）取自 `package.json` 的 `name`，`title` 只是子类标识，
 * 一个包可导出多个子类（`export default [A, B, C]`）。
 *
 * **本文件是插件的稳定契约**，只导出「写插件真的会遇到」的东西。
 * 运行时内部构件在 `xiaobot/sdk/internal`，那里不承诺兼容。
 *
 * 路径与日志是模块级单例，其余能力（配置、存储、定时器、渲染、服务）
 * 在 `this.ctx` / `Plugin` 的 getter 上。
 */

// ── 写插件必需 ──────────────────────────────────────────────

export { Plugin } from './plugin.js';
export { Event } from '../src/event/event.js';
export { Session } from '../src/event/session.js';
export { Bot } from '../src/core/account/bot.js';
export { seg, createSegment } from '../src/shared/message/segment.js';
export { extractText, toAltMessage } from '../src/shared/message/message.js';

// ── 全局路径 ────────────────────────────────────────────────
// 模块顶层就要算全局路径时用（`ctx.paths` 也是同一个对象，但还得先拿到 ctx）。

export { PATHS as paths } from '../src/shared/paths.js';

// ── 插件上下文（无 `this` 的代码用） ─────────────────────────
// `apps/` 模块里导出的普通函数、`src/` 下被 import 的工具函数拿不到
// `this.ctx`，用 `pluginContext()` 取同一个对象。
// 框架在 import 插件入口之前就把身份、路径、storage、timers 备好了，所以模块
// 顶层即可用；`ctx.configs` 例外，它要等插件类的声明，`onLoad` 起可用。

export { pluginContext } from './runtime/context.js';

// ── 日志 ────────────────────────────────────────────────────
// 模块级单例：插件在任意文件里 `import { logger } from 'xiaobot/sdk'` 就能用，
// 不需要谁把实例传进来。写入端由运行时装配，插件只管写内容 ——
// 归属（哪个插件、哪个模块）是内容的一部分，自己写进去。

export { logger } from '../src/shared/logger/logger.js';

// ── 通用工具 ────────────────────────────────────────────────

export { newId, withTimeout, messageOf, truncate, nowSeconds } from '../src/shared/util.js';
export { Semaphore } from '../src/shared/semaphore.js';

// ── 目录批量导入 ────────────────────────────────────────────
// 「一个文件一个对象」的目录（`apps/` 之类）不用回入口逐个 import：
// `loadModules('./apps', { base: import.meta.url })`

export { loadModules } from './load.js';

// ── 动作响应与错误 ──────────────────────────────────────────

export { ok, fail } from '../src/action/response.js';
export { RetCode } from '../src/shared/retcode.js';
export { ActionError, PluginError, ShotiumError } from '../src/shared/errors.js';

// ── 枚举 ────────────────────────────────────────────────────

export { AccountStatus } from '../src/core/account/status.js';
