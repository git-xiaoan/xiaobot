> Current version: v2.0.0
> Source: `index.js`, `src/app.js`

# 主流程

## 启动入口

`index.js` 是唯一生产启动入口，顺序固定：

1. `config.load()`：创建缺失配置并读取配置；错误时回退默认配置。
2. `logmanager.load(config.kernel.logLevel)`：配置日志系统。
3. `registerBuiltinAdapters(new AdapterRegistry())`：注册内置适配器工厂。
4. `new App({ config, registry })`：构造内存对象，不连接外部平台。
5. `app.start()`：装配账号、适配器、事件总线、指令、插件并建立连接。
6. 注册 `SIGINT` / `SIGTERM`，收到信号后调用 `app.stop()` 并关闭日志。

## App.start 三阶段

`App` 是一次性运行实例：启动失败或停止后都应创建新的 `App`。启动异常会清理已创建的插件、定时器、适配器和内存状态；框架不支持同一个实例的并发启动或原地重启。

### 阶段一：框架装载

- `#logConfig()` 输出配置来源和回退告警。
- `#registerAccounts()` 把归一后的 `config.accounts` 注册进 `AccountManager`。
- `#loadAdapters()` 按 `config.instances` 创建适配器，检查 transport、multiplex 和能力声明。
- 挂载内核命令，启动 housekeeping 定时器。

### 阶段二：适配器通电

- 逐个调用 `adapter.start()` 建立连接。
- 连接成功后调用 `onConnected()`。
- `AccountActivation.activate()` 查询实现端账号，绑定 `connectionId` 并设置账号状态。

### 阶段三：插件启动

- `PluginManager.discover()` 扫描插件目录、读取 manifest、预加载代码并解析依赖。
- `startEnabled()` 为启用插件创建 Worker 宿主，执行 `setup`、`onLoad`、`onStart`。
- 启动完成后记录在线账号数。

## 停止流程

`App.stop()` 只执行一次：插件 shutdown → 清理 housekeeping → 逆序停止适配器 → 清空账号、事件总线和适配器表 → 关闭日志。

```mermaid
flowchart TD
    A["index.js"] --> B["config.load<br/>初始化 config/ 并读取配置"]
    B --> C["加载日志"]
    C --> D["注册适配器工厂"]
    D --> E["构造 App<br/>只创建内存依赖"]
    E --> F["App.start"]
    F --> G["阶段一：账号注册、适配器创建、命令挂载"]
    G --> H["阶段二：适配器连接、账号激活"]
    H --> I["阶段三：插件发现、依赖解析、Worker 启动"]
    I --> J["运行态<br/>事件进站 / 动作出站"]
    J --> K{"收到 SIGINT/SIGTERM?"}
    K -->|否| J
    K -->|是| L["App.stop<br/>插件→适配器→内存状态"]
    L --> M["关闭日志并退出"]
```
## 关键失败边界

- 配置层错误：记录 warning，使用 `resources/config`；默认层也失败才使用内置默认值。
- 单个适配器创建或初始化失败：记录错误并跳过该实例，其它实例继续装配。
- 单个账号未发现：按状态策略标记，不阻止其它账号或适配器启动。
- 插件失败：由插件管理器进入 `failed`，按退避策略重试，达到次数后停止自动重启。
- `app.start()` 未捕获的错误：入口记录启动失败、关闭日志并以非零码退出。
