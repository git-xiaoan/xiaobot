# 插件结构与声明

## 最小插件

插件放在 `plugins/<id>/` 下，入口由 `package.json` 的 `main` 指定：

```text
plugins/hello/
├── package.json
└── index.js
```

```json
{
    "name": "hello",
    "version": "1.0.0",
    "type": "module",
    "main": "index.js"
}
```

```js
import { Plugin } from 'xiaobot/sdk';

export default class Hello extends Plugin {
    constructor() {
        super({
            title: '打招呼',
            event: 'message',
            rule: [{ reg: '^#hello$', fnc: 'hello' }],
        });
    }

    async hello(e) {
        await e.reply('你好，我是机器人');
    }
}
```

**插件 ID 取 `package.json.name`**，必须是合法目录名，不能包含 `/`。

## 一个包导出多个类

```js
export default [PluginA, PluginB];
// 或 export default { plugins: [PluginA, PluginB] };
```

多个类共享同一个上下文与线程。定时器回调只在**第一个导出**的类（入口类）上查找，见 [timers.md](./timers.md)。

## `super()` 声明

```js
super({
    title: '插件显示名',
    dsc: '插件说明',
    event: 'message',
    priority: 5000,
    rule: [],
    apps: [],
    configs: [],
    provides: [],
    inject: [],
    injectOptional: [],
});
```

| 字段 | 说明 |
| --- | --- |
| `title` | 插件或子模块显示名 |
| `dsc` | 描述 |
| `event` | 默认事件过滤器，见 [rules.md](./rules.md) |
| `priority` | 默认规则优先级，数值越小越先执行 |
| `rule` | 插件类规则，格式 `{ reg, fnc, event?, priority? }` |
| `apps` | 功能模块对象数组 |
| `configs` | 默认配置声明 `{ source, target }`，见 [config.md](./config.md) |
| `provides` | 提供的跨插件服务名 |
| `inject` | 必需的跨插件服务名 |
| `injectOptional` | 可选的跨插件服务名 |

插件类方法和模块方法会合并到同一个实例，**方法名不能重复**。规则中的字符串 `fnc` 必须能找到对应方法，否则装配期报错。

## 功能模块 `apps`

模块是普通对象，除元数据外的字段**必须是函数**（用白名单校验，拼错的 `handler:` / `rule:` 会立刻报错）：

```js
// apps/echo.js
export default {
    title: '消息回复',
    event: 'message',
    rules: [{ reg: '^/echo\\s*(?<text>[\\s\\S]*)$', fnc: 'echo' }],

    async echo(e) {
        await e.reply(e.args.text);
    },
};
```

```js
import { Plugin } from 'xiaobot/sdk';
import echo from './apps/echo.js';

export default class Example extends Plugin {
    constructor() {
        super({ title: '示例插件', apps: [echo] });
    }
}
```

模块可声明的元数据：`title`、`dsc`、`event`、`priority`、`rules`、`provides`、`inject`、`injectOptional`、`configs`、`onLoad`、`onStart`、`onPause`、`onResume`、`onStop`。

### 推荐目录

```text
plugins/my-plugin/
├── package.json
├── index.js            入口：只放生命周期、定时任务、配置声明
├── apps/               业务模块，一个文件一个指令集
├── config/default.yaml 默认配置
├── resources/          渲染模板
└── src/                其余实现（存储、领域逻辑、工具）
```

`apps/` 里只写「处理器」，复杂逻辑拆到 `src/` 由模块 import —— 处理器保持薄，便于定位。

## 一次导入整个目录

一个文件一个模块时不用逐个 `import` 再拼数组：

```js
import { Plugin, loadModules } from 'xiaobot/sdk';

const apps = await loadModules('./apps', { base: import.meta.url });

export default class Example extends Plugin {
    constructor() {
        super({ title: '示例插件', apps });
    }
}
```

| 选项 | 说明 |
| --- | --- |
| `base` | 解析相对路径的基准，通常传 `import.meta.url` |
| `recursive` | 是否递归子目录，默认 `true` |
| `filter` | `(file) => boolean`，返回 `false` 跳过；参数是模块绝对路径 |

顺序是路径字典序（只为确定性）。真正决定规则执行先后的是各模块自己声明的 `priority`。

缺 `default` 或目录下一个模块都没有时直接抛错，不静默跳过。

## 拿不到 `this` 的地方怎么取上下文

规则处理器与生命周期钩子都有 `this.ctx`。但 `apps/` 模块里导出的**普通函数**、`src/` 下被 import 的**工具函数**没有 `this`，也收不到事件对象——用 `pluginContext()`：

```js
// src/storage/game-prefs.js
import { pluginContext } from 'xiaobot/sdk';

/** 取句柄不读盘；文件不存在时 `read({})` 给空表 */
const prefs = () => pluginContext().storage.file('game-prefs');

export function getPrefs(id) {
    return prefs().read({})[id] ?? null;
}

export function setPrefs(id, value) {
    // 读改写一次完成；整份文件一次落盘，不要逐条 write
    prefs().update((all) => ({ ...all, [id]: value }));
}
```

- 返回的是 `onLoad` 之后与 `this.ctx` **同一个对象**（`pluginContext() === this.ctx`）；
- **模块顶层就能用**：框架在 `import` 插件之前就把身份、路径、存储、定时器、
  账号快照、`meta` 备好了（见 [lifecycle.md](./lifecycle.md) 的「加载顺序」）；
- 唯一晚一步的是 `ctx.configs` —— 它要等插件类声明，`onLoad` 起可用；
- 未就绪时**抛错**，不返回 `null` —— 避免把「启动顺序错了」伪装成「没有数据」。

一个 worker 线程只有一个插件包，所以它是线程级单例。**同一进程里若同时存在多个运行时**（测试中直接调用 `createRuntime` 会出现），它指向最后创建的那个；生产环境一个 worker 只有一个运行时，不会遇到。

## 模块与类的钩子顺序

模块按 `apps` 顺序启动，停止时按逆序执行；插件类钩子在模块钩子之后执行。覆盖钩子时不需要 `super.onLoad()`。

详见 [lifecycle.md](./lifecycle.md)。
