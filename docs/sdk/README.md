# xiaobot SDK

面向插件作者的稳定 API。插件只应从 `xiaobot/sdk` 导入，不要依赖 `xiaobot/sdk/internal` 或框架内部文件。

插件与框架之间的**数据契约**（事件、消息段、动作与响应）就是 OneBot v12，规范见 <https://12.onebot.dev/>。SDK 负责把它包装成插件好用的形状。

## 设计原则

| 原则 | 含义 |
| --- | --- |
| **稳定契约** | `xiaobot/sdk` 的导出只增不改；破坏性变更只在主版本发生 |
| **一个插件一个线程** | 插件在独立 worker 线程里运行，崩溃不拖垮框架 |
| **框架管资源** | 规则、定时器、子进程、渲染引擎由框架托管，插件不用操心结束 |
| **不做隐式回退** | 账号不可用就是不可用，不静默换号、不猜用户意图 |
| **显式优于方便** | 需额外交付的能力（补跑、超时、重试）都是显式开关 |

## 快速开始

```text
plugins/hello/
├── package.json
└── index.js
```

```json
{ "name": "hello", "version": "1.0.0", "type": "module", "main": "index.js" }
```

```js
import { Plugin } from 'xiaobot/sdk';

export default class Hello extends Plugin {
    constructor() {
        super({
            title: '打招呼',
            rule: [{ reg: '^#hello$', fnc: 'hello' }],
        });
    }

    async hello(e) {
        await e.reply('你好，我是机器人');
    }
}
```

## 能力总览

所有能力都挂在插件实例或 `this.ctx` 上，按用途分为几块：

| 能力 | 入口 | 文档 |
| --- | --- | --- |
| 插件声明与模块 | `super({ ... })` / `apps` / `loadModules` | [plugin.md](./plugin.md) |
| 规则与分发 | `rule` / `rules` / `priority` | [rules.md](./rules.md) |
| 生命周期与资源 | `onLoad` … `onStop` / `effect` / `spawn` | [lifecycle.md](./lifecycle.md) |
| 事件与会话 | `e` / `e.session` / `e.privateKey` / `Session` | [event.md](./event.md) |
| 机器人与动作 | `this.bot()` / `this.accounts()` | [bot.md](./bot.md) |
| 消息段与日志 | `seg` / `logger` | [message.md](./message.md) |
| 无 `this` 处取上下文 | `pluginContext()` | [plugin.md](./plugin.md) |
| 配置 | `this.configs` | [config.md](./config.md) |
| 数据目录与服务 | `this.ctx.storage` / `this.ctx.dataDir` / `provide` / `service` / `paths` | [storage.md](./storage.md) |
| 定时任务 | `this.timers` | [timers.md](./timers.md) |
| 图片渲染 | `this.render` | [render.md](./render.md) |
| 公开导出清单 | `xiaobot/sdk` | [exports.md](./exports.md) |

> 资源就绪时机见 [lifecycle.md](./lifecycle.md) 的「加载顺序」：框架在 `import` 插件
> **之前**就配好身份、路径、`storage`、`timers`、账号快照，插件模块顶层即可用；
> `this.configs` 要等插件类声明，`onLoad` 起可用。

## 能力全景

```mermaid
graph LR
    P[Plugin 实例]

    P --> R[规则 apps / rules]
    P --> L[生命周期]
    P --> E[事件 e / Session]
    P --> B[Bot / 账号]

    P --> C[配置 this.configs]
    P --> S[数据 this.ctx.storage]
    P --> T[定时器 this.timers]
    P --> V[渲染 this.render]
    P --> X[子进程 this.spawn]
    P --> W[跨插件服务]
```

## 一段代码看全貌

```js
import { Plugin, Session, logger, seg, loadModules } from 'xiaobot/sdk';

const apps = await loadModules('./apps', { base: import.meta.url });

export default class Demo extends Plugin {
    constructor() {
        super({
            title: '示例',
            dsc: '演示各模块用法',
            priority: 5000,
            apps,
            // 包内默认配置 → config/demo/settings.yaml（分层合并）
            configs: [{ source: 'config/default.yaml', target: 'settings.yaml' }],
            provides: ['demo.info'],
        });
    }

    async onStart() {
        // 跨插件服务
        this.ctx.provide('demo.info', { version: () => '1.0.0' });

        // 定时任务：每天 00:05，错过补跑一次
        this.timers.cron('daily', '5 0 * * *', 'runDaily', { label: '每日任务', catchUp: true });

        // 外部进程：插件停用时框架自动结束
        const child = this.spawn('python', ['-u', 'worker.py']);
        const { code, stderr } = await child.done;
        if (code !== 0) logger.warn(`worker 退出码 ${code}: ${stderr}`);
    }

    // 规则处理器：配置 + 存储 + 渲染
    async status(e) {
        const prefix = this.configs.get('settings', 'replyPrefix', '');
        const stats = this.ctx.storage.file('stats');
        const { hits } = stats.update((s) => ({ ...s, hits: (s.hits ?? 0) + 1 }));

        try {
            const png = await this.render.template('html/status', { prefix, hits });
            await e.reply(seg.image(`base64://${png.toString('base64')}`));
        } catch (err) {
            this.log.error(`渲染失败: ${err.message}`);
            await e.reply(`${prefix} 已调用 ${hits} 次`);
        }
    }

    // 定时回调：主动推送（必须指定账号）
    async runDaily() {
        for (const account of this.accounts()) {
            for (const owner of account.owners || []) {
                const key = Session.privateOf(account.self?.platform, owner);
                if (!key) continue;
                const session = this.ctx.session(key, { accountId: account.id });
                if (session.available) await session.send('每日任务完成');
            }
        }
    }
}
```

## 资源归属速查

| 资源 | 谁创建 | 谁结束 | 何时结束 |
| --- | --- | --- | --- |
| 规则登记 | 声明式 | 框架 | 插件停用 |
| 定时任务 | `this.timers.*` | 框架 | 暂停取消、恢复重建、停用取消 |
| 子进程 | `this.spawn()` | 框架 | 停用与卸载 |
| 渲染引擎 | 框架（主进程） | 框架 | 进程退出 |
| `this.effect()` | 插件 | 框架 | **仅卸载时** |
| socket / 长连接 | 插件 | **插件自己** | `onStop()` 里 |

## 阅读建议

- **第一次写插件**：先读 [plugin.md](./plugin.md)，再按需查具体模块；
- **要发消息**：[event.md](./event.md) + [bot.md](./bot.md)；
- **要出图**：[render.md](./render.md)；
- **要定时推送**：[timers.md](./timers.md) + [bot.md](./bot.md) 的「主动推送的正确姿势」；
- **不知道某个能力叫什么**：[exports.md](./exports.md) 有完整清单与索引。

## 相关文档

仓库根 `docs/` 下还有框架侧说明：[architecture.md](../architecture.md)（整体架构）、[adapter.md](../adapter.md)（适配器开发）、[account.md](../account.md)（账号与连接）、[plugin.md](../plugin.md)（插件装载与沙箱）。
