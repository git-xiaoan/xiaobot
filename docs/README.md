# xiaobot 项目文档

本目录按运行时主链路组织文档，描述代码当前实现，而不是抽象设计目标。

## 阅读顺序

1. [主流程](./main-flow.md)：从 `index.js` 启动到 `App.start()`、运行和退出。
2. [配置模块](./config.md)：配置初始化、校验、回退和归一化。
3. [适配器模块](./adapter.md)：协议接入、连接、能力声明和 SPI 上下文。
4. [账号模块](./account.md)：账号索引、状态、连接绑定和自动发现。
5. [插件模块](./plugin.md)：发现、依赖、Worker 宿主和生命周期。
6. [框架 ↔ 插件数据契约](./protocol.md)：事件、消息段、动作与响应的正式定义。
7. [Event 模块](./event.md)：事件校验、去重、全局触发表分发与并发控制。
8. [数据进站](./inbound.md)：外部协议到 OneBot v12 事件，再到插件。
9. [数据出站](./outbound.md)：插件/指令产生动作，经账号和适配器发送到外部平台。

## 模块关系

```mermaid
flowchart LR
    Config[配置模块] --> App[App 装配]
    App --> Adapter[适配器模块]
    App --> Account[账号模块]
    App --> Event[Event 模块]
    App --> Plugin[插件模块]
    Plugin --> Event
    Plugin --> Action[动作分发]
    Adapter --> Inbound[数据进站]
    Action --> Outbound[数据出站]
    Outbound --> Adapter
```

## 代码约定

- 外部协议在适配器边界转换为 OneBot v12 事件或动作，不让插件感知协议差异。
- 插件与框架之间同样用 OneBot v12 交互，定义见 [数据契约](./protocol.md)。
- `self = { platform, user_id }` 是事件和动作路由身份；账号 `id` 是配置与运维别名。
- 消息之间互不阻塞（只受全局并发上限约束）；动作处理受账号限流和全局并发限制。
- 可预期错误通过 `ConfigError`、`ActionError`、`PluginError` 等类型返回或记录。
