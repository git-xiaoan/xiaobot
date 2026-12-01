> Current version: v2.0.0  
> Source: `src/event/validate.js`, `filter.js`, `event.js`, `bus.js`, `trigger-table.js`

# Event 模块

## 事件结构

事件必须包含非空 `id`、数字 `time`、`type` 和 `detail_type`。`type` 只能是 `meta`、`message`、`notice`、`request`；非元事件必须有合法 `self`。消息事件的 `message` 必须是消息段数组。

`Event` 包装器提供 `text`、`alt`、`isMentioned`、`isPrivate`、`isGroup`、`isChannel` 和 `replyTarget`，并将 `reply()` 交给当前账号对应的 Bot。

## 发布与分发

1. `validateEvent()` 失败：记录 warning，返回 `{ ok: false }`，不交给分发者。
2. 以 `event.id` 在 TTL + max 容量窗口去重；重复事件返回 `{ ok: true, skipped: 'duplicate' }`。
3. 交给全局触发表，由它按 `event` 过滤与正则做匹配（总线本身不筛事件）。
4. 每条消息独立分发，互不排队：一条消息的插件处理再慢，也不影响后面的消息。
5. 分发回调受 `timeoutMs` 限制（取 `kernel.handler_timeout`，默认 120 秒）；超时按「不传递」处理，插件线程里的执行不受影响。

### 全局触发表

事件总线只有一个分发者：`PluginManager` 持有 `TriggerTable`，内核指令与插件的每条规则都登记在里面。
总线自身只做三件事：结构校验、去重、交给分发者。

- 匹配：`event` 过滤（字符串 / 字符串数组）+ 正则，全部在内核完成；未命中不惊动插件线程。
- 顺序：`priority` 升序 → 同 priority 按插件 ID 字典序 → 登记顺序。
- 传递：命中后下发给插件并等它返回 —— `true` 允许继续交给下一条，其余（含不返回、超时、抛错）都停止。
- 插件没有 `ctx.on` 之类的旁路订阅：一切靠规则声明。

EventBus 采用**最多处理一次**语义：事件 ID 在交给分发者前进入去重表。即使分发抛错、超时或回复失败，相同 ID 的再次投递也会返回 `skipped: 'duplicate'`，不会自动重试。需要可靠重试的业务应在插件内部实现幂等键和业务级重试。

```mermaid
flowchart TD
    A["AdapterContext.emit(event)"] --> B["validateEvent"]
    B -->|非法| C["warning + ok:false"]
    B -->|合法| D{"event.id 已在去重窗口?"}
    D -->|是| E["跳过 duplicate"]
    D -->|否| F["记录入站日志"]
    F --> H["Semaphore 全局并发限制"]
    H --> I["触发表分发（唯一）"]
    I --> J["按 priority 逐条匹配"]
    J --> K{"命中?"}
    K -->|否| J
    K -->|是| L["下发给插件并等待返回"]
    L --> M{"返回 true?"}
    M -->|是| J
    M -->|否| N["停止后续"]
```

