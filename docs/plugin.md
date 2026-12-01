> Current version: v2.0.0  
> Source: `src/core/plugin/manager.js`, `instance.js`, `host.js`, `policy.js`, `broker.js`

# 插件模块

事件的形状、消息段结构、动作与响应格式见 [数据契约](./protocol.md)，这里只讲宿主编排与生命周期。

## 职责

插件模块负责扫描、清单解析、依赖排序、Worker 隔离、规则登记、动作调用、跨插件服务以及失败重试。`PluginManager` 只做编排，宿主与服务代理各自隔离。

规则不订阅总线：装配时把每条规则报给 `PluginManager` 的全局触发表，命中后由宿主下发给插件线程执行，并等它回传「要不要继续传递」。

## 启动与依赖

- `discover(dirs)` 扫描插件目录并建立 `PluginInstance`。
- 预加载插件代码后读取 `provides`、`inject`、`injectOptional`。
- `resolveDependencies()` 报告缺失服务和依赖环。
- 启用插件创建独占 `PluginHost` Worker，插件配置目录为 `config/<pluginId>/`。

## 生命周期

`resolved → loaded → started → active`；`active ⇄ paused`；停止或禁用进入 `draining → disabled/unloaded`。任意阶段失败进入 `failed`，按 `attempts=3`、指数退避和 `maxDelayMs=30000` 重试。

暂停由宿主控制：关掉事件入口后事件不再下发、插件自建定时器随之停摆，线程、模块与内存状态保留；跨插件服务照常可用，恢复不重跑 `onLoad` / `onStart`。

协议上 `enabled` 只切事件闸门（蓝绿静音启动、停用前 drain），`pause` / `resume` 才对应插件的 `onPause` / `onResume`。恢复时宿主等 worker 回报 `resumed` 再开闸，事件不会在 `onResume` 执行期间到达；停用与蓝绿重载都不触发这两个钩子。

## 隔离

`PluginPolicy` 只从 `plugin.yaml` 读取启用状态。框架侧不做权限控制：插件能调用所有动作、读写存储、收到全部事件，由插件自己管理；服务提供方不可用时明确抛出 `PluginError`。

```mermaid
flowchart TD
    A["plugins/ 扫描"] --> B["读取 manifest"]
    B --> C["预加载代码声明 provides/inject"]
    C --> D["解析依赖与策略"]
    D --> E{"enabled?"}
    E -->|否| F["DISABLED"]
    E -->|是| G["创建 PluginHost Worker"]
    G --> H["setup / onLoad / onStart"]
    H --> I["ACTIVE：规则参与分发、调用动作、提供服务"]
    I --> J{"pause / disable / reload / crash?"}
    J -->|pause| K["PAUSED"]
    J -->|disable| L["DRAINING → DISABLED"]
    J -->|reload| M["新代次蓝绿切换"]
    J -->|crash| N["FAILED → 退避重试"]
```

