> Current version: v2.0.0  
> Source: `src/event/validate.js`, `filter.js`, `event.js`, `bus.js`

# Event 模块

## 事件结构

事件必须包含非空 `id`、数字 `time`、`type` 和 `detail_type`。`type` 只能是 `meta`、`message`、`notice`、`request`；非元事件必须有合法 `self`。消息事件的 `message` 必须是消息段数组。

`Event` 包装器提供 `text`、`alt`、`isMentioned`、`isPrivate`、`isGroup`、`isChannel` 和 `replyTarget`，并将 `reply()` 交给当前账号对应的 Bot。

## 发布与分发

1. `validateEvent()` 失败：记录 warning，返回 `{ ok: false }`，不进入订阅者。
2. 以 `event.id` 在 TTL + max 容量窗口去重；重复事件返回 `{ ok: true, skipped: 'duplicate' }`。
3. 用过滤器匹配 `type`、`detail_type`、`sub_type`、`platform` 或自定义谓词。
4. 以 `conversationKey()` 将同一账号同一会话串行排队，不同会话可并行。
5. 按 priority 分组，组间串行，组内并行；内核命令 `KERNEL=-1000` 可用 `ctx.stop()` 拦截插件组。
6. 每个 handler 受 `handlerTimeout` 限制；单个失败只增加 `failed` 并记录归属，不阻塞同组其它 handler。

EventBus 采用**最多处理一次**语义：事件 ID 在 handler 执行前进入去重表。即使 handler 抛错、超时或回复失败，相同 ID 的再次投递也会返回 `skipped: 'duplicate'`，不会自动重试。需要可靠重试的业务应在插件内部实现幂等键和业务级重试。

```mermaid
flowchart TD
    A["AdapterContext.emit(event)"] --> B["validateEvent"]
    B -->|非法| C["warning + ok:false"]
    B -->|合法| D{"event.id 已在去重窗口?"}
    D -->|是| E["跳过 duplicate"]
    D -->|否| F["记录入站日志"]
    F --> G["过滤器匹配订阅者"]
    G --> H["conversationKey 会话排队"]
    H --> I["Semaphore 全局并发限制"]
    I --> J["priority 分组"]
    J --> K["组内并行执行 handler"]
    K --> L{"ctx.stop?"}
    L -->|是| M["停止后续优先级组"]
    L -->|否| N["继续下一组"]
```

