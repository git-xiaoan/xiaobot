# 配置模块（`this.configs`）

插件独占 `config/<插件 ID>/`，目录下每个 yaml 是一份独立配置，由插件自己命名与定义结构。

## 声明默认配置

在 `super({ configs })` 里声明包内默认文件与用户文件名的对应关系：

```js
super({
    configs: [{ source: 'config/default.yaml', target: 'settings.yaml' }],
});
```

- `source` 是包内路径（相对插件根目录），随插件发布，只读；
- `target` 是 `config/<id>/` 下的文件名，**不能包含目录分隔符**（该目录是平铺的）；
- 目标文件已存在时不会覆盖。

首次启动会把 `source` 拷贝成 `target`。之后两边**分层合并**，见下。

> 这份声明属于**插件类**，框架要等类实例化后才能读到它，因此 `this.configs` 在
> `onLoad` 起才可用（模块顶层读 `pluginContext().configs` 是 `null`）。
> 其余资源（路径、`storage`、`timers`）在 `import` 之前就绪，见
> [lifecycle.md](./lifecycle.md) 的「加载顺序」。

## 分层合并

读取时返回「包内默认值 ← 用户配置」的合并结果。用户文件只需要写自己改过的字段，插件升级新增的字段不用用户手动补：

```yaml
# default.yaml
replyPrefix: ''
limit: 10
push:
  toUser: true
```

```yaml
# settings.yaml（用户只改了 limit）
limit: 3
```

```js
this.configs.get('settings', 'replyPrefix');   // ''    ← 默认值
this.configs.get('settings', 'push.toUser');   // true  ← 默认值
this.configs.get('settings', 'limit');         // 3     ← 用户值优先
this.configs.all('settings');                  // 三份字段合并后的对象
```

### 合并规则

| 值类型 | 行为 |
| --- | --- |
| 对象 | 递归合并 |
| 数组 | **整体替换**，不按下标合并 |
| `undefined` | 不覆盖（保留默认值） |
| 标量 / `null` | 覆盖 |

不修改入参，每次读取返回新对象。

## 写回：只增不删

```js
this.configs.set('settings', 'replyPrefix', '[bot] ');
```

写入 `settings.yaml` 后的内容是：

```yaml
limit: 3
replyPrefix: '[bot] '
push:
  toUser: true
```

- 用户已有的值一律不动；
- 默认值里**用户文件没有的**字段被补进来（`push.toUser`），插件升级新增的字段因此落到用户文件里，可被用户看到与修改；
- 不会删除任何已存在的字段。

### 注意：默认值改动不会传导

一旦某个字段被写进用户文件，它就是「用户值」，之后插件修改该字段的默认值对这批用户不再生效。这是「只增不删」的必然结果，接受这一点再使用。

## 读用户文件原文

排查「哪些字段是用户自己设的」时用 `raw()`，它不含默认值：

```js
this.configs.raw('settings');                 // { limit: 3 }
this.configs.file('settings').raw();          // 同上
this.configs.defaults('settings');            // 包内默认值
```

业务读取一律用 `all()` / `get()`，不要用 `raw()`。

## API

```js
// 目录级
this.configs.all(name)                        // 合并后的完整配置
this.configs.raw(name)                        // 只读用户文件
this.configs.defaults(name)                   // 包内默认值
this.configs.get(name, field?, fallback?)     // 点号路径：'push.toUser'
this.configs.set(name, field, value)          // 写入并落盘，返回合并后的完整配置
this.configs.setMany(name, patch)             // 顶层浅合并
this.configs.delete(name, field)              // 删用户文件里的值，回落默认
this.configs.replace(name, data)              // 整份替换用户文件
this.configs.names()                          // 目录下已有的配置文件名
this.configs.file(name)                       // 单文件句柄，方法同上
```

### 语义细节

- **`delete()`** 删的是**用户文件里的值**，删掉后该字段回落到默认值；
- **`replace({})`** 清空用户文件，读取时全部回落默认值。返回值是**含默认值的完整配置**——下一次 `set()` 会把合并结果整份写回；
- 字段支持点号路径，例如 `user.profile.name`；
- 字段名不能含 `__proto__` / `constructor` / `prototype`（读写都会报错）；配置文件里出现这些键、或写入的值里带这些键，同样直接报错，不会静默丢数据；
- 读取只看对象自有属性，`get('toString')` 返回 `fallback` 而不是 `Object.prototype.toString`；
- 根节点必须是对象，解析失败抛 `PluginError`；
- 文件带 mtime 缓存，外部改动在下次读取时生效。

## 落盘与错误

- 写入是原子的：先写 `<file>.tmp` 再 rename，进程被杀不会留下半个文件。
- 读取时只把「文件不存在」当成空配置；权限错误、语法错误都会抛出，避免静默把用户配置当成空文件后覆盖。

## 与插件数据的区别

| | `this.configs` | `this.ctx.storage` |
| --- | --- | --- |
| 形态 | 多文件 yaml，人可读可改 | 多文件 JSON，一文件一用途 |
| 适用 | 面向用户的设置项 | 插件运行数据（账号表、统计、结果） |
| 默认值 | 支持分层合并 | 无 |
| 位置 | `config/<id>/` | `data/<id>/` |
