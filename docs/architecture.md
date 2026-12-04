# 架构

xiaobot 是基于 OneBot v12 的机器人框架。适配器把各平台消息归一为 v12 事件，内核统一匹配后分发给插件；插件产生的动作经内核路由回适配器发出。每个插件跑在独立 worker 线程，框架只负责校验、匹配、路由与生命周期。

```mermaid
flowchart TB
    subgraph 外部平台
        U["QQ / Telegram / Discord / QQ频道"]
    end

    subgraph 适配器层
        A["Adapter<br/>onebot11 · onebot12 · telegram · discord · qqguild · mock"]
    end

    subgraph 内核 App
        EB["EventBus<br/>校验 · 去重 · 并发闸门"]
        TT["TriggerTable<br/>priority 排序 · 匹配 · 传递仲裁"]
        KC["内核指令<br/>/plugin · /update"]
        DP["ActionDispatcher<br/>动作 → 账号 → 适配器"]
        AM["AccountManager<br/>账号 · 主人 · 在线状态"]
        PM["PluginManager<br/>发现 · 依赖 · 生命周期"]
    end

    subgraph 插件线程
        H["PluginHost"] --> W["worker<br/>SDK 运行时"]
        W --> R["规则 handler"]
    end

    U -->|原始事件| A
    A -->|v12 事件| EB
    EB --> TT
    TT -->|命中| KC
    TT -->|命中即下发| H
    KC -->|动作| DP
    R -->|动作| DP
    DP --> AM
    DP --> A
    A -->|发送| U
    PM --> H
```

## 两条链路

**入站**：适配器收到平台消息 → 归一为 v12 事件 → `EventBus` 校验去重 → `TriggerTable` 按优先级逐条匹配 → 命中则下发到插件线程执行。插件返回 `true` 才继续问下一条，其余（不返回、超时、抛错）都停止。

**出站**：插件或指令调用 `session.send(...)` 或 `bot.send(...)` → `ActionDispatcher` 按 `accountId` 找账号 → 交给该账号的适配器 → 适配器转换后发往平台。

## 会话标识

一条事件属于哪个会话由 `平台 + 类型 + 原生 ID` 决定，key 形如 `group-qq-123`、`channel-qq-g1_c1`、`private-qq-456`（字符集只有字母数字与 `-` `_` `.`，可直接做文件名）。key 不含机器人身份：同一个群里两个机器人算同一个会话，避免同一条消息被回两次。

三条生成约束，不满足就是 `null`，不做静默改写：

- 平台名只能是小写字母开头的字母数字串（`-` 是分隔符，含 `-` 的平台名无法无歧义解析）
- 原生 ID 必须是文件名字符，含 `/`、空格等一律不产出会话；也不许以 `.` 打头（`..` 这类不能直接当文件名）
- `channel` 必须带 `guild_id`，且两段都不含 `_`、不以 `.` 打头（否则分不清边界）

事件路径用 `e.session`（已绑好本次事件的发送账号）；定时提醒、主动发言这类没有事件的路径用 `ctx.session(key, { accountId })`。后者**必须给出账号**：不给、离线或平台不符都是 `available === false`，落不到别的账号上。

## 模块

| 模块 | 目录 | 职责 |
|---|---|---|
| 配置 | `src/core/config` | 加载、校验、回退、归一化 |
| 适配器 | `src/adapters` | 协议接入与事件归一 |
| 账号 | `src/core/account` | 索引、状态、连接绑定 |
| 事件 | `src/event` | 校验、去重、触发表、分发 |
| 插件 | `src/core/plugin` | 发现、依赖、Worker 宿主 |
| 渲染 | `src/core/render` | 进程内唯一 shotium 引擎，供插件经 RPC 借用 |
| 动作 | `src/action` | 动作注册与路由 |
| 指令 | `src/command` | 内核指令注册与内置指令 |

## 实现细节

- [适配器模块](./adapter.md)：协议接入、连接、能力声明
- [账号模块](./account.md)：索引、状态、连接绑定、自动发现
- [插件模块](./plugin.md)：发现、依赖、Worker 宿主与生命周期

事件、消息段、动作与响应就是 OneBot v12，规范见 <https://12.onebot.dev/>。
