/**
 * 示例插件入口
 *
 * 一个插件包 = **一个 `Plugin` 子类** + 若干功能模块（`apps`）。
 *
 * - 插件 ID 来自 `package.json` 的 `name`，代码里不声明
 * - 模块由本文件 **自己 import**，放进 `super({ apps: [...] })`；数组顺序即装配顺序
 * - 模块放在哪个目录由你自己决定（这里用 `apps/`，纯属习惯）
 * - 每个模块用自己的 `title` 标识（`消息回复` / `定时任务`）
 * - `provides` / `inject` 会取并集参与依赖排序
 * - 模块没有独立生命周期；需要初始化时在模块里写 `onLoad` / `onStart` / `onStop`，
 *   由框架驱动（`onStop` 逆序），插件类无需 `super.onLoad()`
 */
import { Plugin } from 'xiaobot/sdk';
import echo from './apps/echo.js';
import tasks from './apps/tasks.js';

export default class Example extends Plugin {
    constructor() {
        super({
            title: '示例插件',
            dsc: '演示指令、定时任务与默认配置',
            // 规则默认监听的事件与优先级（模块里的规则可各自覆盖）
            event: 'message',
            priority: 5000,
            apps: [echo, tasks],
        });
    }

    async onLoad() {
        // 不需要 super.onLoad()：模块钩子由框架驱动。
        // 加载与启动的日志由框架统一打（`已加载插件 example` / `example 已初始化完毕`），
        // 插件自己不重复打，否则每个插件会占好几行。
    }

    async onStop() {
        this.logger.info('示例插件已停止');
    }
}