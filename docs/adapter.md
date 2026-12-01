> Current version: v2.0.0  
> Source: `src/core/adapter/adapter.js`, `registry.js`, `context.js`, `src/adapters/`

# 适配器模块

## 职责

适配器是外部平台与内核之间的协议边界：入站将外部事件翻译成 OneBot v12 事件，出站将标准动作翻译成平台调用。内核只依赖 `Adapter` 和 `createAdapterContext()` 定义的 SPI。

## 装配

- `AdapterRegistry.register(type, factory)` 注册官方或第三方工厂。
- `App.#loadAdapters()` 根据 `config.instances` 创建实例，检查 `transport`、`multiplex` 和能力声明。
- `init()` 只做本地准备；`start()` 建立连接；`onConnected()` 在连接日志之后执行；`stop()` 释放资源。
- `capabilities` 声明 transports、detail types、message segments 和 actions。
- `message_max_chars` 在 `adapters/<type>.yaml` 里声明该平台单条消息的字符上限（实例可覆盖，未写时归一补 4000）；内核指令（如 `/log`）按它裁剪输出，避免整条消息因超长发不出去。

## SPI 上下文

适配器通过上下文使用 `storage`、查询本实例账号、`emit(event)`、`reportStatus(self, status)` 和 `discoverAccount(self)`，不直接 import 内核模块。

```mermaid
flowchart TD
    A["config.instances"] --> B["AdapterRegistry.create"]
    B --> C["Adapter 构造<br/>config + context"]
    C --> D["init：本地准备"]
    D --> E["start：连接平台"]
    E --> F["onConnected"]
    F --> G["emit v12 event / reportStatus"]
    G --> H["EventBus 或 AccountManager"]
    H --> I["ActionDispatcher 调用 callAction"]
    I --> J["平台动作与响应"]
    E -. 失败 .-> K[记录错误并跳过实例]
```

