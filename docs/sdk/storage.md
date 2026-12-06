# 数据目录、存储、服务与路径

## 插件数据目录 `data/<插件ID>/`

框架在 `load` 阶段就把这个目录建好（**早于 `import` 插件入口**），插件的数据都在这里，**不写在别处**。

也就是说，插件模块的**顶层**代码就能拿到它：

```js
// src/storage/accounts.js —— 模块顶层，import 期间执行
import { pluginContext } from 'xiaobot/sdk';
const store = () => pluginContext().storage.file('accounts');   // ✅ 可用
```

`onLoad` 及之后更可以直接用 `this.ctx.storage`。

```js
this.ctx.dataDir;              // data/<插件ID>/ 绝对路径
this.dataDir;                  // 同上（Plugin 实例上的门面）
this.ctx.storage.path;         // 同一个目录
this.ctx.storage.available;    // 目录是否可用（即 `path !== null`）
```

与其它几个插件级目录的关系（全部由框架算好，插件不要自己拼）：

| 目录 | 来源 |
| --- | --- |
| `data/<id>/` | `ctx.dataDir` / `ctx.storage.path` |
| `config/<id>/` | `ctx.configDir` |
| `temp/<id>/` | `ctx.tempDir`（可随时清空） |
| 插件包根 | `ctx.pluginDir`（`package.json` / `resources/` 所在） |

目录内容由插件自己组织：

```text
data/example-plugin/
├── state.json          ← 平铺：固定用途
├── timers.json         ← 定时任务（框架 SDK 管，插件别写）
├── messages/           ← 按会话 ID 一级分文件
│   ├── 10001.json
│   └── 20002.json
├── history/            ← 两级：会话 / 日期
│   └── 10001/
│       └── 2026-12-06.json
├── logs/               ← 子目录（非 JSON 数据）
├── engine/             ← 引擎安装目录
└── runtime/            ← 运行期临时文件
```

## JSON 文件：`ctx.storage.file(name)`

需要持久化的结构化数据，一个文件一个用途：

```js
const accounts = this.ctx.storage.file('accounts');   // data/<id>/accounts.json

accounts.read({});                          // 读取，不存在时返回 {}（或指定兜底）
accounts.write({ u1: { ltuid: '1' } });     // 覆盖整份
accounts.update((s) => ({ ...s, u2: {} })); // 读改写
accounts.remove();                          // 删除文件
accounts.exists();                          // 文件是否存在
```

| 方法 | 说明 |
| --- | --- |
| `read(fallback?)` | 读取整份内容；文件不存在（或内容是 `null`）时返回 `fallback`（默认 `{}`） |
| `write(value)` | 覆盖整份；不可 JSON 化的值（含整份 `null` / `undefined`）抛 `TypeError` |
| `update(fn, fallback?)` | 读改写；`fn` 必须同步，返回 `undefined` 视为删除文件 |
| `remove()` | 删除文件 |
| `exists()` | 磁盘上是否有这个文件（有未落盘改动而文件不存在时仍为 `false`） |
| `invalidate()` | 丢弃缓存，下次读取重新解析 |

**整份不能写成 `null` / `undefined`**：那等于「没有这份数据」，直接抛 `TypeError`。
清空用 `remove()`，删字段就从对象里删掉 —— 嵌套值是 `null` 完全正常。

```js
file.write(null);              // ❌ TypeError
file.remove();                 // ✅ 清空
file.write({ a: 1, b: null }); // ✅ 嵌套 null 不受影响
```

### 每个文件都是安全的

写入自带三条保证：

| 特性 | 说明 |
| --- | --- |
| **原子落盘** | 先写 `.tmp` 再 rename，中断不会留下半个 JSON |
| **损坏保护** | 解析失败时**不覆盖**原文件，记 error 日志并把 `corrupted` 置 `true`；损坏期间的写入只进内存，同样记 warn |
| **快照隔离** | `read()` 返回副本；`write()` / `update()` 入内存与磁盘的都是快照 —— 拿到返回值后再改它不会影响存储 |

```js
const data = accounts.read();
data.u1.name = '改了';        // ← 不影响存储

accounts.read().u1.name;      // 还是原值
```

### 两个只读状态

```js
if (accounts.dirty) this.log.warn('有未落盘的改动');
if (accounts.corrupted) this.log.error('文件损坏，写入只进内存');
```

| 属性 | 含义 |
| --- | --- |
| `dirty` | 有未落盘的改动：写盘失败过，或文件损坏期间的写入 |
| `corrupted` | 磁盘内容损坏，写入不再覆盖原文件 |

`dirty` 为 true 时读取以内存为准（磁盘那份本来就不完整）。`corrupted` 例外：
那时原文件是人工修复的线索，文件一旦被改动就重新解析、恢复可写。

`remove()` 删文件失败时（Windows 上文件被占用很常见）缓存会**恢复原状**，
`read()` 拿到的仍是磁盘上的旧内容；`invalidate()` 会丢掉未落盘的改动，
此时会先记一条 warn。

### 为什么要分文件

早期版本把插件状态全塞进一份 `data/storage/<插件ID>.json` 键值文件：

| 问题 | 后果 |
| --- | --- |
| 全量重写 | 改一个键要重写整个文件 |
| 无法分类 | 账号表、统计、结果混在一起 |
| 排查困难 | 打开文件看到几百个扁平的 `a:b` 键 |

现在一个文件一个用途，改 `stats` 不会重写 `accounts`，人工排查时也能按文件定位。

## 多层级：路径可以带子目录

`name` 是**相对数据目录的路径**，`/` 分隔，可多级；中间目录自动创建：

```js
const session = this.ctx.storage.file('messages/10001');
// → data/<id>/messages/10001.json

session.update((s) => ({ ...s, read: true }));
```

`file()` 与 `dirOf()` 共用同一套路径规则，`dirOf()` 也支持多级：

```js
this.ctx.storage.dirOf('logs/2026/12');   // data/<id>/logs/2026/12/，逐级创建
```

中间目录在**首次写入**时才创建（`file()` 只算路径，不建文件也不建目录）；
`remove()` 只删文件，不会回收留下的空目录。

选择建议：

| 场景 | 写法 |
| --- | --- |
| 几份固定用途的数据 | 平铺：`file('accounts')` |
| 按 ID 一份的数据（会话、用户） | 一级：`file('messages/<会话ID>')` |
| 按日期/归属再分一层 | 两级：`file('history/<会话ID>/2026-12-06')` |

层级深度**不限制**，怎么组织是插件自己的事。唯一的建议是别为了分类而无限嵌套：
每个 `file()` 都是一份独立文件、一次整文件改写，按 ID 分文件适合几百到几万条；
再往上该用真正的数据库（放进 `dirOf()` 拿到的子目录自己管）。

## 子目录：`ctx.storage.dirOf(name)`

非 JSON 的数据（日志、下载的二进制、引擎安装）用子目录：

```js
const logs = this.ctx.storage.dirOf('logs');        // data/<id>/logs/，已创建
const engine = this.ctx.storage.dirOf('engine');
```

返回绝对路径，目录不存在时自动创建（含多级：`dirOf('a/b/c')`）。名字规则与文件名相同，见下。

每次调用都会 `mkdir`（幂等，已有目录不报错）：目录可能被外部删掉（重置数据、清理脚本），
缓存「已创建」会让第二次拿到一个不存在的路径。

## 文件与目录的命名

`file(name)` 与 `dirOf(name)` 共用一套规则（按 `/` 分段，逐段校验）：

| 输入 | 结果 |
| --- | --- |
| `accounts` / `my stats` | ✅ 原样 |
| `accounts.json` | ✅ 后缀剥掉，存为 `accounts.json` |
| `Messages/10001` | ✅ 转小写，存为 `data/<id>/messages/10001.json` |
| `messages/10001` / `messages\10001` | ✅ 多级，存为 `data/<id>/messages/10001.json` |
| `abc...` / `  abc  ` | ✅ 尾随的点与首尾空白剪掉，存为 `abc` |
| `.hidden` | ✅ 原样，存为 `.hidden.json` |
| `` / `  ` / `a//b` | ❌ 抛 `PluginError`，空名字或空路径段 |
| `.` / `..` / `../x` / `a/../../b` | ❌ 抛 `PluginError`，不能指到数据目录之外 |
| `/etc/x` / `C:\x` | ❌ 抛 `PluginError`，必须相对数据目录 |
| 含 `\0` | ❌ 抛 `PluginError`，NUL 字符 |
| `a:b`（Windows） | ❌ 抛 `PluginError`，会被当成 NTFS 数据流写进别的文件 |
| `con` / `nul` / `com1`（Windows） | ❌ 抛 `PluginError`，保留设备名，写入会被丢弃 |

**名字统一转小写**：Windows / macOS 的文件系统不区分大小写，`file('State')` 与 `file('state')`
本来就是同一份文件；不归一就会出现两个句柄互相覆盖、各读陈旧值。统一小写后各平台行为一致，
代价是 Linux 上也不再区分 `State.json` 与 `state.json`。

手工往目录里放大写文件名（如 `Accounts.json`）时：`names()` 会列成小写，但 `file('accounts')`
在区分大小写的系统上找不到它 —— 手工放置的文件请一律用小写名。

尾随的点与空格必须**主动剪掉**，因为 Windows 会丢弃它们 —— 不处理的话会出现「写了 `abc.` 却读到 `abc`」这种诡异现象。

路径分隔符**不做静默改写**（比如把 `a/b` 折成 `a-b`）：那会让两种写法悄悄合到同一个文件里，无声合并比直接报错难查得多。

Windows 上的冒号与保留设备名单独拦截：前者是 NTFS 备用数据流（`a:b.json` 实际写进了 `a` 的隐藏流），后者写入**不报错也不落盘**。其余非法字符（`?` `*` `<` `>` `|` `"` 等）不预检，交给文件系统报错（`EINVAL` / `ENAMETOOLONG`），错误信息更准确。

## 列出已有文件

```js
this.ctx.storage.names();   // ['accounts', 'messages/10001', 'stats']
```

递归列出全部 `.json`，返回形式与 `file()` 入参一致（多级用 `/` 分隔、全小写）；写盘中断留下的 `accounts.json.tmp` 不会出现（下次写入会覆盖它）。

点开头的子目录（`.git` 之类）不下钻 —— 数据目录里放一个 git 仓库是常见做法（引擎安装目录），递归进去既慢又毫无意义。需要清理点目录里的东西就自己 `dirOf()` 拿路径处理。

遍历失败（权限、路径异常）会记 warn 并返回已扫到的部分，不会静默当成「没有数据」。

`timers.json` 也在列表里 —— 它由框架 SDK 的定时器管理（`{ tasks, lastRun }`），插件**不要**用 `storage.file('timers')` 去写它。

## 键值存储已移除

旧版的 `storage.get/set/update/delete/keys/namespaceOf/batch` 已全部删除。迁移方式：

| 旧写法 | 新写法 |
| --- | --- |
| `storage.namespaceOf('accounts').get(id)` | `storage.file('accounts').read()[id]` |
| `storage.set('count', 1)` | `storage.file('state').update(s => ({...s, count: 1}))` |
| `storage.batch(() => {...})` | 直接操作文件：`const d = f.read(); ...; f.write(d)` |

一个文件一次读写，`batch` 不再需要 —— 这本来就是「分文件」带来的好处。

## 不适合放什么

| 内容 | 该去哪 |
| --- | --- |
| 面向用户的设置项 | `this.configs`（`config/<id>/*.yaml`，可手工编辑） |
| 大文件（图片、视频、数据库） | `storage.dirOf()` 拿子目录自己管 |
| 临时文件 | `paths.tempDir`（可随时清空） |

## 跨插件服务

### 提供服务

```js
this.ctx.provide('demo.echo', {
    echo: (text) => `[bot] ${text}`,
});
```

实现留在本线程，只把方法名报给内核。方法会跨线程调用，**参数与返回值必须可序列化**。

### 声明依赖并调用

```js
super({ inject: ['demo.echo'] });

const service = await this.ctx.service('demo.echo');
const result = await service.echo('hello');   // 所有方法返回 Promise
```

| 声明 | 行为 |
| --- | --- |
| `inject` | 必需依赖，提供方不存在时插件不会正常启动 |
| `injectOptional` | 可选依赖，用 `hasService` 判断后再调用 |

```js
if (await this.ctx.hasService('demo.echo')) {
    const service = await this.ctx.service('demo.echo');
}
```

服务名不能重复。调用方只能看到提供方公开的方法。

## 路径 `this.paths`

模块顶层就要算路径时用 SDK 导出的 `paths`；已进入生命周期钩子的代码优先用 `this.paths`。两者是同一个冻结对象。

```js
import { paths } from 'xiaobot/sdk';
import path from 'node:path';

const file = path.join(paths.tempDir, 'cache.json');
```

**不要用 `process.cwd()`** 推导路径：进程可能在任意目录启动。

| 字段 | 路径 |
| --- | --- |
| `paths.root` | 项目根 |
| `paths.defaultsDir` | `resources/config/`，随代码分发的默认配置 |
| `paths.configDir` | `config/`，用户配置层 |
| `paths.dataDir` | `data/`，存储与账号状态 |
| `paths.logsDir` | `data/logs/` |
| `paths.tempDir` | `temp/`，可随时清空 |
| `paths.pluginsDir` | `plugins/` |
| `paths.packageFile` | `package.json` |

## 与配置的区别

| | `this.configs` | `this.ctx.storage` |
| --- | --- | --- |
| 形态 | 多文件 yaml | 数据目录 + JSON 文件 |
| 适用 | 面向用户的设置项 | 插件运行数据 |
| 手工编辑 | 可以 | 不建议 |
| 默认值 | 支持分层合并 | 无 |
| 位置 | `config/<id>/` | `data/<id>/` |
