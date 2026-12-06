# SDK 公开导出

`xiaobot/sdk` 是插件的**稳定契约**，只导出「写插件真的会遇到」的东西。运行时内部构件在 `xiaobot/sdk/internal`，那里不承诺兼容。

```text
Plugin
Event / Bot / Session
seg / createSegment / extractText / toAltMessage
paths
pluginContext
logger
newId / withTimeout / messageOf / truncate / nowSeconds / Semaphore
ok / fail
RetCode / ActionError / PluginError / ShotiumError
AccountStatus
loadModules
```

| 导出 | 说明 | 文档 |
| --- | --- | --- |
| `Plugin` | 插件基类 | [plugin.md](./plugin.md) |
| `Event` | 事件对象 | [event.md](./event.md) |
| `Session` | 会话与标识构造 | [event.md](./event.md) |
| `Bot` | 机器人动作门面 | [bot.md](./bot.md) |
| `seg` / `createSegment` | 消息段构造 | [message.md](./message.md) |
| `extractText` / `toAltMessage` | 文本提取 | [message.md](./message.md) |
| `paths` | 全局路径 | [storage.md](./storage.md) |
| `logger` | 模块级日志器 | [message.md](./message.md) |
| `pluginContext` | 取当前线程的 `ctx`（无 `this` 的代码用） | [plugin.md](./plugin.md) |
| `loadModules` | 目录批量导入模块 | [plugin.md](./plugin.md) |
| `Semaphore` | 并发限流 | [message.md](./message.md) |
| `ok` / `fail` | 动作响应包装 | [bot.md](./bot.md) |
| `RetCode` | 返回码常量 | [bot.md](./bot.md) |
| `ActionError` / `PluginError` / `ShotiumError` | 异常类型 | 见下 |
| `AccountStatus` | 账号状态枚举 | [bot.md](./bot.md) |

## 实例上的能力

不进导入，通过 `this.xxx` 或 `this.ctx.xxx` 使用：

| 能力 | 位置 | 文档 |
| --- | --- | --- |
| 配置 | `this.configs` | [config.md](./config.md) |
| 数据目录与文件 | `this.ctx.storage` / `this.ctx.dataDir` | [storage.md](./storage.md) |
| 定时器 | `this.timers` | [timers.md](./timers.md) |
| 渲染 | `this.render` | [render.md](./render.md) |
| 子进程 | `this.spawn()` | [lifecycle.md](./lifecycle.md) |
| 托管清理 | `this.effect()` | [lifecycle.md](./lifecycle.md) |
| 取会话 | `this.ctx.session(key, opts)` | [event.md](./event.md) |
| 跨插件服务 | `this.ctx.provide` / `service` / `hasService` | [storage.md](./storage.md) |

## 异常类型

| 类型 | 何时抛 |
| --- | --- |
| `PluginError` | 插件自身配置/数据问题（配置解析失败、字段非法） |
| `ActionError` | 动作调用失败 |
| `ShotiumError` | 渲染引擎错误 |

`ActionError` / `RetCode` 是与内核交互的边界，插件通常只需要判断动作响应的 `status`，不需要自己抛。

## 版本与稳定性

- `xiaobot/sdk` 的导出**只增不改**，删除或改签名属于破坏性变更；
- `xiaobot/sdk/internal` 随时可能变化，插件不应依赖；
- 插件间通过 `provide` / `inject` 通信，不直接 import 对方的文件。
