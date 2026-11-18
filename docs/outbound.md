> Current version: v2.0.0  
> Source: `src/action/dispatcher.js`, `src/action/response.js`, `src/adapters/onebot11/mapping/outbound.js`, `src/core/account/rate-limit.js`

# 数据出站

## 动作入口

动作可以来自插件、内核命令或适配器内部调用。`ActionDispatcher.call()` 先处理不需要账号的内核动作：`get_version`、`get_status`、`get_supported_actions` 和 `plugin.*`。平台动作必须提供 `accountId`。

## 标准动作链路

1. 检查动作名是否为空。
2. 通过 `AccountManager.require(accountId)` 找到账号，要求账号在线。
3. 找到账号绑定的适配器，并检查 `capabilities.supportsAction(action)`。
4. 校验标准参数；`send_message` 按 `detail_type` 要求 `user_id`、`group_id` 或 `channel_id`，并归一化消息段。
5. 执行账号级限流，再进入全局动作并发信号量。
6. `adapter.callAction({ action, params, self, echo, origin })` 执行协议映射和外部请求。
7. 将结果归一为 `{ status, retcode, data, message, echo? }`；成功发送消息时记录出站日志。

## OneBot v11 示例

`send_message` 按目标转换为 `send_private_msg`、`send_group_msg` 或 `send_guild_channel_msg`；`mention` 转成 `at`，`image` 转成 `image.file`，不支持的段返回 `UNSUPPORTED_SEGMENT`。v11 的 `status=async` 按已提交成功处理，并在响应中保留 `qq.async=true`。

```mermaid
flowchart TD
    A["插件 / 命令调用 action"] --> B{"内核动作?"}
    B -->|是| C["内置 handler + 超时"]
    B -->|否| D["要求 accountId"]
    D --> E["查账号并检查 online"]
    E --> F["检查适配器能力"]
    F --> G["校验参数与消息段"]
    G --> H["账号限流"]
    H --> I["全局动作并发限制"]
    I --> J["Adapter.callAction"]
    J --> K["协议动作与消息段映射"]
    K --> L["外部平台响应"]
    L --> M["归一 v12 response + echo"]
    E -. 账号不存在/离线 .-> X["ActionError / retcode"]
    F -. 不支持 .-> X
    G -. 参数或段非法 .-> X
    J -. 超时或平台错误 .-> X
```

