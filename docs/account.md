> Current version: v2.0.0  
> Source: `src/core/account/account.js`, `manager.js`, `activation.js`, `status.js`

# 账号模块

## 身份模型

- `id`：配置和日志使用的运维别名，例如 `mock` 或 `qq-123`。
- `self`：规范路由身份 `{ platform, user_id }`，键为 `platform:user_id`。
- `adapterId`：账号承载的适配器实例。
- `connectionId`：账号当前绑定的连接。
- `status`：注册、在线、离线、降级等状态；`online` 对 `ONLINE` 和 `DEGRADED` 为真。

`AccountManager` 同时维护 `id` 和 `self` 两个索引，所有注册都会检查重复。动作按 `id` 找账号，事件和适配器状态按 `self` 找账号。

## 激活与发现

1. `App` 先把配置展开后的账号注册为 `REGISTERED`。
2. 适配器连接成功后，`AccountActivation.activate()` 调用 `listAccounts()` 获取快照。
3. 账号绑定 `${adapterId}-${platform}-${user_id}`，按快照设置 `ONLINE`、`OFFLINE` 或 `DEGRADED`。
4. 声明式账号只做存在性校验；未提供发现接口时保留配置值。
5. 自动发现模式下，适配器上报新 `self` 时注册账号并继承实例级 owner、limits、features。
6. 同一身份不能挂在两个实例；声明了 `accounts` 的实例会忽略未声明身份。

```mermaid
flowchart TD
    A["accounts.yaml 归一账号"] --> B["AccountManager.register"]
    B --> C["REGISTERED"]
    C --> D["适配器 start 完成"]
    D --> E["listAccounts 快照"]
    E --> F{"发现结果"}
    F -->|找到且 online| G["绑定连接 + ONLINE"]
    F -->|找到但 offline| H["绑定连接 + OFFLINE"]
    F -->|查询失败| I["绑定连接 + DEGRADED"]
    F -->|未发现| H
    D --> J["适配器运行时 discover(self)"]
    J --> K{"声明式还是自动发现?"}
    K -->|声明式| L["告警并忽略未声明账号"]
    K -->|自动发现| M["注册账号、继承实例配置、ONLINE"]
```

