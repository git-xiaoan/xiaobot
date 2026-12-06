# 生命周期与资源

## 钩子

```js
async onLoad() {}   // 上下文已绑定，规则已登记，尚未接收事件
async onStart() {}  // 插件激活后执行
async onPause() {}  // 暂停：事件与 SDK 定时器已停，清理自有资源
async onResume() {} // 恢复：重建 onPause 里释放的资源
async onStop() {}   // 停用前执行
```

模块也可以声明同名钩子。模块按 `apps` 顺序启动，停止时按逆序执行；插件类钩子在模块钩子之后执行。覆盖钩子时不需要 `super.onLoad()`。

## 加载顺序：框架先把东西备好，再交给插件

**插件不需要自己初始化任何 SDK 模块。** 顺序固定为：

```
load()
  ├─ 宿主下发 pluginId / pluginDir / configDir / dataDir / tempDir / meta / accounts
  ├─ SDK 配好 storage（建目录）、timers（落盘路径）、ctx 的各个 getter
  ├─ import(插件入口)          ← 模块顶层即可用 pluginContext()
  ├─ new Plugin 子类
  ├─ 部署默认配置 → 构造 this.configs
  └─ 登记规则
setup()
  ├─ attach ctx（this.ctx / this.configs / …）
  ├─ 跑 onLoad（模块钩子 → 类钩子）
  └─ 从磁盘还原定时任务定义
start()
  ├─ 跑 onStart
  └─ 开事件闸门、恢复定时器句柄
```

各资源最早可用的时机：

| 资源 | 模块顶层（import） | `onLoad` |
| --- | --- | --- |
| `ctx.pluginId` / `pluginDir` / `configDir` / `dataDir` / `tempDir` | ✅ | ✅ |
| `ctx.meta` / `ctx.accounts()` | ✅ | ✅ |
| `ctx.storage.file()` / `dirOf()` | ✅ | ✅ |
| `ctx.spawn()` / `ctx.render` / `ctx.timers` | ✅ | ✅ |
| `ctx.configs` | ❌（要等插件类声明） | ✅ |

`ctx.configs` 是唯一晚一步的：它的默认值来自 `super({ configs: [...] })`，而声明属于插件类，只能等模块求值完、实例建好才能部署。所以配置请在 `onLoad` 及之后读，不要在模块顶层读。

反之，**路径与存储一律在模块顶层就能用**，插件不该再自己拼 `<root>/data/<id>`：

```js
// src/utils/paths.js —— 模块顶层执行，完全合法
import { pluginContext } from 'xiaobot/sdk';
const dirOf = (name) => pluginContext().storage.dirOf(name);
export const paths = { get logs() { return dirOf('logs'); } };
```

## 暂停与恢复

暂停只停事件与 SDK 定时器，线程与内存状态保留，**不重跑** `onLoad` / `onStart`。

`onPause` 与 `onResume` 必须成对：暂停时关掉的连接、定时任务，恢复时要重新建立。

恢复是同步完成的：宿主等到 `onResume` 跑完、SDK 定时器重建完成才开事件闸门，所以事件不会在资源就绪前到达。

**只有暂停/恢复走这两个钩子**：停用（`onStop`）、蓝绿重载、进程重启都不会触发它们。因此「先暂停再停用」时 `onStop` 面对的是已被 `onPause` 清理过的状态，清理逻辑要写成幂等（判空再清）。

## 谁负责清理什么

| 资源 | 谁清理 |
| --- | --- |
| 规则登记 | 框架 |
| SDK 定时器 | 框架（暂停取消、恢复重建、停用取消） |
| 子进程（`this.spawn`） | 框架（停用与卸载时 kill） |
| 渲染引擎 | 框架（主进程共享，插件无需关心） |
| `this.effect()` 注册的清理 | **框架，但只在插件卸载时执行** |
| 自行创建的 socket / 连接 | **插件自己，写 `onStop()`** |

## 上下文何时可用

| 时机 | `this.ctx` | `pluginContext()` |
| --- | --- | --- |
| 模块顶层（`import` 期间） | — | ✅（`configs` 除外） |
| 构造函数里 | `null`（实例还没 attach） | ✅（`configs` 除外） |
| `onLoad` 及之后 | ✅ | ✅ |

两列不一致是刻意的：`pluginContext()` 拿的是**线程级上下文**，框架在 `import` 之前就把它
配好了；`this.ctx` 要等 `setup()` 把上下文 attach 到实例上（构造期读它是 `null`）。

插件数据目录在 `import` 之前就已建好，所以模块顶层用 `pluginContext().storage` 读写也没问题。
详见 [storage.md](./storage.md)。

`pluginContext()` 给拿不到 `this` 的代码用（`apps/` 里导出的普通函数、`src/` 下的工具函数），返回与 `this.ctx` 相同的对象。详见 [plugin.md](./plugin.md)。

### `effect()` 的边界（重要）

```js
const cancel = this.effect(() => {
    const timer = setInterval(() => {}, 1000);
    return () => clearInterval(timer);
});

cancel(); // 可提前释放
```

`effect` 的清理**只在插件卸载（`dispose`）时执行，插件停用（`stop`）不会触发**。

因此：需要在停用时释放的资源（socket、长连接）必须写进 `onStop()`；子进程用 `this.spawn()`，框架会兜底。

## 子进程：`this.spawn()`

启动外部进程（python、ffmpeg、常驻服务等）用 `this.spawn()`，插件停用与卸载时框架自动结束，不用自己维护 children 集合：

```js
async onStart() {
    const child = this.spawn('python', ['-u', 'main.py'], { cwd: this.paths.dataDir });

    // 需要结果时等 done：收集 stdout / stderr 与退出码
    const { code, stdout, stderr } = await child.done;
    if (code !== 0) this.log.warn(`退出码 ${code}：${stderr}`);

    // 也可以一直挂着：插件停用时会被 kill
    this.spawn('ffmpeg', ['-i', 'in.mp4', 'out.mp4']);
}
```

| 特性 | 说明 |
| --- | --- |
| 返回值 | 与 `node:child_process.spawn` 一致（`stdout` / `stderr` / `kill()` / 事件都在） |
| `done` | 额外提供，`Promise<{ code, signal, stdout, stderr, truncated }>` |
| 正常结束 | 自动从登记表移除 |
| 命令不存在 | `done` 以 `code: -1` resolve，**不抛异常** |
| 停用时 | 连同**子孙进程**一起结束（Windows 用 `taskkill /T /F`，POSIX 杀进程组），最多等 3 秒 |
| 提前结束 | 直接 `child.kill()` |
| 暂停 | **不结束**子进程（暂停只停事件与定时器），恢复后继续 |

多个子进程并行结束：20 个进程约 300 ms（串行时要 1.5 秒，会逼近停用超时）。
已退出的进程被跳过，不会因 PID 复用误杀别的程序。

> POSIX 上框架会以 `detached: true` 启动子进程，使其成为进程组组长 —— 只有这样才能一次结束整棵进程树。该选项由框架处理，插件无需关心；插件自己传 `detached: false` 时会尊重插件选择，此时只能结束直接子进程。

### 输出有上限

每个流最多保留 **512 KB**：超出后保留开头与结尾，中间用 `…输出过长，已省略中间部分…` 替换，并把 `truncated` 置为 `true`。

```js
const { code, stdout, truncated } = await child.done;
if (truncated) this.log.warn('输出过长，只保留了头尾');
```

长跑进程（签到引擎、ffmpeg）持续打日志时，不封顶会把插件线程内存吃光 —— 这是必须设上限的原因。

## 托管资源总览

```js
this.effect(factory)   // 返回值作为清理函数；卸载时执行
this.spawn(cmd, args)  // 子进程；停用与卸载时 kill
this.timers.*          // 定时任务；随暂停/停用自动取消
```
