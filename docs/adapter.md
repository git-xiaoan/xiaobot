# 适配器模块

适配器是外部平台与内核之间的协议边界：入站把平台事件翻译成 OneBot v12，出站把标准动作翻译成平台调用。内核只依赖 `Adapter` 与 `createAdapterContext()` 定义的 SPI。

## 装配

`AdapterRegistry.register(type, factory)` 注册工厂；`App` 按 `config.instances` 创建实例并校验 `transport`、`multiplex` 与能力声明。生命周期是 `init()`（本地准备）→ `start()`（连接平台）→ `onConnected()`（连接后钩子）→ `stop()`；`init` 失败移除实例，`start` 失败记录并跳过，都不阻断其它实例。

`capabilities` 声明 transports、detail types、message segments 与 actions。`message_max_chars` 在 `adapters/<type>.yaml` 声明单条消息字符上限（实例可覆盖，缺省 4000），内核指令按它裁剪输出。

## SPI 上下文

适配器通过上下文使用 `storage`、查询本实例账号、`emit(event)`、`reportStatus(self, status)`、`discoverAccount(self)`，不直接 import 内核模块。

```mermaid
flowchart TB
    A["config.instances"] --> B["AdapterRegistry.create"]
    B --> C["Adapter 构造<br/>config + context"]
    C --> D["init：本地准备"]
    D -->|失败| X["移除实例"]
    D --> E["start：连接平台"]
    E -->|失败| Y["记录错误并跳过"]
    E --> F["onConnected"]

    F --> G1["入站：emit(v12 event)"] --> H1["EventBus"]
    F --> G2["入站：listAccounts / reportStatus / discoverAccount"] --> H2["AccountManager"]

    I["出站：ActionDispatcher"] --> I2["adapter.callAction"] --> J["平台动作与响应"]
```

