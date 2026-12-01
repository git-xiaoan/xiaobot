> Current version: v2.0.0  
> Source: `src/core/adapter/context.js`, `src/event/bus.js`, `src/adapters/onebot11/mapping/inbound.js`, `src/adapters/onebot12/normalize.js`

# 数据进站

## 目标

所有平台的入站数据在进入内核前统一为 OneBot v12 事件。插件只消费统一事件，不读取 OneBot v11、Telegram、Discord 等平台的原始字段；平台扩展字段保留平台前缀。

## 主链路

1. 外部连接收到原始事件。
2. 适配器按协议解析：例如 OneBot v11 将 `post_type` 映射为 v12 的 `type/detail_type/sub_type`。
3. 消息段转换：`at → mention`、`record → voice`、`raw CQ → 段数组`，并生成 `alt_message`。
4. OneBot v12 适配器补齐缺失 `id`、`time`、`sub_type` 和 `alt_message`。
5. `AdapterContext.emit()` 附带 `adapterId`、`connectionId` 交给 `EventBus.publish()`。
6. EventBus 校验、去重，然后交给全局触发表匹配；插件通过 `Event` 包装器读取字段并决定是否回复。

## 事件字段

消息事件常用 `self`、`user_id`、`message_id`、`message`、`alt_message`、`group_id`、`guild_id`、`channel_id`。`replyTarget` 优先选择 group，再选择 channel，最后选择 private。

```mermaid
flowchart LR
    A["外部平台原始事件"] --> B["协议适配器解析"]
    B --> C["消息段与字段映射"]
    C --> D["归一为 OneBot v12 event"]
    D --> E["AdapterContext.emit"]
    E --> F["EventBus 校验/去重"]
    F --> FT["全局触发表匹配/仲裁"]
    FT --> G["PluginHost 下发"]
    G --> H["Event 包装器：text、alt、replyTarget"]
```

