# 插件模块

每个插件独占一个 worker 线程，`PluginManager` 只做编排：发现、依赖排序、生命周期与蓝绿重载。

规则不订阅总线：装配时把每条规则报给全局触发表，命中后由宿主下发给插件线程执行，并等它回传「要不要继续传递」。

## 发现

启动时扫一遍 `plugins/`，此后监听该目录内「顶层插件目录增删」与「插件目录下 `package.json` 变动」，30 秒内最多重扫一次（窗口内的变动合并）。重扫只做比对：新出现的插件先检查 `package.json` 的 `dependencies`，有依赖即自动跑 `pnpm install`（超时/失败只记日志，不影响注册与启动），随后注册启动；磁盘上已删除的插件被卸载；运行中的插件不受影响。

## 生命周期

`resolved → loaded → started → active`；`active ⇄ paused`；停用进入 `draining → disabled`，重载后旧代次进入 `unloaded`。任意阶段失败进入 `failed`，按 `attempts=3`、指数退避（1s 起，上限 30s）重试，用尽后停住不再自动重启。

暂停只停事件与 SDK 定时器，线程、模块与内存状态保留，跨插件服务照常可用；恢复不重跑 `onLoad` / `onStart`。插件自己 `setTimeout` 的定时器不归框架管，要在 `onPause` 里自行停止、`onResume` 里重建。

协议上 `enabled` 只切事件闸门（蓝绿静音启动、停用前 drain），`pause` / `resume` 才对应插件的 `onPause` / `onResume`。恢复时宿主等 worker 回报 `resumed` 再开闸。

## 隔离

插件默认全部启用（示例插件 `example` 默认停用）；`plugin.yaml` 的 `plugins` 映射可以按插件单独停用（`enabled: false`）。框架侧不做权限控制：插件能调用所有动作、读写存储、收到全部事件，由插件自己管理；服务提供方不可用时明确抛出 `PluginError`。

```mermaid
flowchart TD
    A["plugins/ 扫描"] --> B["读取 manifest"]
    B --> C["预加载代码声明 provides/inject"]
    C --> D["解析依赖"]
    D --> E{"该插件 enabled?"}
    E -->|否| F["disabled"]
    E -->|是| G["创建 PluginHost Worker"]
    G --> H["setup → onLoad → onStart"]
    H --> I["active：规则参与分发、调用动作、提供服务"]
    I --> J{"pause / disable / reload / crash?"}
    J -->|pause| K["paused<br/>线程与状态保留"]
    J -->|disable| L["draining → disabled"]
    J -->|reload| M["新代次接管，旧代次 unloaded"]
    J -->|crash| N["failed → 退避重试"]
    K -->|resume| I
    N -->|重试用尽| O["停留在 failed"]
```

