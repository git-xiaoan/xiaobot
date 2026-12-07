# 账号模块

## 身份模型

- `id`：配置和日志使用的运维别名，例如 `mock` 或 `qq-123`。
- `self`：规范路由身份 `{ platform, user_id }`，键为 `platform:user_id`。
- `adapterId`：账号承载的适配器实例。
- `connectionId`：账号当前绑定的连接，格式 `${adapterId}-${platform}-${user_id}`。
  事件 `meta.connectionId` 由 `event.self` 按同一规则生成，因此插件可据此把事件与账号对上；
  无 `self` 的事件退回 `${adapterId}-default`。
- `status`：`registered` / `online` / `offline` / `degraded`；`online` 属性对 `online` 与 `degraded` 为真。

`AccountManager` 同时维护 `id` 和 `self` 两个索引，所有注册都会检查重复。动作按 `id` 找账号，事件和适配器状态按 `self` 找账号。

## 激活与发现

1. `App` 先把配置展开后的账号注册为 `registered`。
2. 适配器连接成功后，`AccountActivation.activate()` 调用 `listAccounts()` 取快照，账号绑定 `${adapterId}-${platform}-${user_id}`。
3. 定状态：查询失败 → `degraded`；快照里没有该身份 → `offline`；找到且在线 → `online`；没有发现接口或发现未完成 → 视为 `online`（采用配置值）。
4. 适配器运行时上报新 `self`（`discover`）：`auto_discover: false` 不注册；已被别的实例承载则报错拒绝；本实例声明了 `accounts` 则告警忽略；其余才注册并继承实例级 owner / limits / features。
5. 同一身份不能挂在两个实例。

## 限流

账号可在 `accounts.yaml` 里用 `limits` 控制限流（`qps` / `min_interval`，间隔单位毫秒）；**实例级与账号级都不写才完全不限流**。

`limits` 与 `features` 都是「实例级 ⊕ 账号级」逐字段合并：账号没写的字段沿用实例级，写了的覆盖。`owner` 则是整体替换（账号写了就不再继承，写 `[]` 表示无主人）。

- `qps`：令牌桶，账号整体动作速率，桶容量等于 `qps`（允许 1 秒突发）。
- `min_interval`：同一目标两次动作之间的最小间隔。

两者都只接受非负数字（`0` 表示关闭该项），写错（如 `2s`、负数、字段名拼错）在启动时报配置错误，不会被静默当成「不限流」。

排队粒度是**目标**（如 `group:10001`、`private:20001`），不是账号。同一目标上的所有动作——发送、撤回、查询——共用一条队列和同一个间隔；不同目标互不等待。

```mermaid
flowchart TD
    A["accounts.yaml 归一账号"] --> B["AccountManager.register"]
    B --> C["registered"]
    C --> D["适配器 start 完成"]
    D --> E["listAccounts 快照"]
    E --> F{"发现结果"}
    F -->|找到且在线| G["绑定连接 + online"]
    F -->|找到但离线| H["绑定连接 + offline"]
    F -->|快照里没有该身份| H
    F -->|查询失败| I["绑定连接 + degraded"]
    F -->|无发现接口/未完成| J["绑定连接 + online<br/>采用配置值"]
    D --> K["适配器运行时 discover(self)"]
    K --> L{"分支"}
    L -->|auto_discover 关闭| M1["不注册"]
    L -->|已被别的实例承载| M2["报错拒绝"]
    L -->|本实例声明了 accounts| M3["告警并忽略未声明账号"]
    L -->|其它| N["注册账号、继承实例级配置、online"]
```

