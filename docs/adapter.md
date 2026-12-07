# 适配器模块

适配器是外部平台与内核之间的协议边界：入站把平台事件翻译成 OneBot v12，出站把标准动作翻译成平台调用。内核只依赖 `Adapter` 与 `createAdapterContext()` 定义的 SPI。

## 装配

`AdapterRegistry.register(type, factory)` 注册工厂；`App` 按 `config.instances` 创建实例并校验 `transport`、`multiplex` 与能力声明。生命周期是 `init()`（本地准备）→ `start()`（连接平台）→ `onConnected()`（连接后钩子）→ `stop()`；`init` 与 `start` 抛错都移除该实例，不阻断其它实例。

长连接型适配器（正向 WS、Discord / QQ 频道网关、Telegram 轮询）在 `start()` 内部消化首次连接失败，实例保留、由传输层按固定间隔后台重连；`start()` 能抛出的就只有配置或监听类错误。连接状态的日志由传输层打印（它掌握重连次数）；服务端监听与 HTTP 这类没有「连上」事件、也启动成功即就绪的传输，由适配器在 `start()` 末尾 `reportReady()` 打一行。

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
    E -->|抛错| Y["移除实例"]
    E --> F["onConnected（已连通时）"]

    F --> G1["入站：emit(v12 event)"] --> H1["EventBus"]
    F --> G2["入站：listAccounts / reportStatus / discoverAccount"] --> H2["AccountManager"]

    I["出站：ActionDispatcher"] --> I2["adapter.callAction"] --> J["平台动作与响应"]
```

