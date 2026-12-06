# 数据目录、存储、服务与路径

## 插件数据目录 `data/<插件ID>/`

框架在插件启动时创建好这个目录。插件的数据都在这里，**不写在别处**。

```js
this.ctx.dataDir;              // data/<插件ID>/ 绝对路径
this.dataDir;                  // 同上（Plugin 实例上的门面）
this.ctx.storage.path;         // 同一个目录
```

目录内容由插件自己组织：

```text
data/checkin-plugin/
├── accounts.json       ← 账号表
├── stats.json          ← 统计
├── results.json        ← 最近一次结果
├── timers.json         ← 定时任务（框架 SDK 管，插件别写）
├── logs/               ← 子目录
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
| `read(fallback?)` | 读取整份内容；文件不存在返回 `fallback`（默认 `{}`） |
| `write(value)` | 覆盖整份；不可 JSON 化的值抛 `TypeError` |
| `update(fn, fallback?)` | 读改写；`fn` 必须同步，返回 `undefined` 视为删除文件 |
| `remove()` | 删除文件 |
| `exists()` | 文件是否存在 |
| `invalidate()` | 丢弃缓存，下次读取重新解析 |

### 每个文件都是安全的

写入自带三条保证：

| 特性 | 说明 |
| --- | --- |
| **原子落盘** | 先写 `.tmp` 再 rename，中断不会留下半个 JSON |
| **损坏保护** | 解析失败时**不覆盖**原文件，记 error 日志并把 `corrupted` 置 `true`；损坏期间的写入只进内存，同样记 warn |
| **快照隔离** | `read()` / `update()` 返回副本；`write()` 存副本 —— 改原对象不会让内存与磁盘分叉 |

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
| `dirty` | 写盘失败过，数据只在内存，下次写入会重试 |
| `corrupted` | 磁盘内容损坏，写入不再覆盖原文件 |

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

## 子目录：`ctx.storage.dirOf(name)`

非 JSON 的数据（日志、下载的二进制、引擎安装）用子目录：

```js
const logs = this.ctx.storage.dirOf('logs');        // data/<id>/logs/，已创建
const engine = this.ctx.storage.dirOf('engine');
```

返回绝对路径，目录不存在时自动创建。名字规则与文件名相同，见下。

## 文件与目录的命名

`file(name)` 与 `dirOf(name)` 共用一套规则：

| 输入 | 结果 |
| --- | --- |
| `accounts` / `账号` / `my stats` | ✅ 原样 |
| `accounts.json` | ✅ 后缀剥掉，存为 `accounts.json` |
| `abc...` / `  abc  ` | ✅ 尾随的点与首尾空白剪掉，存为 `abc` |
| `.hidden` | ✅ 原样，存为 `.hidden.json` |
| `a/b` / `a\b` | ❌ 抛 `PluginError`，数据目录下只有一层 |
| `` / `  ` / `.` / `..` | ❌ 抛 `PluginError`，归一后为空 |
| `a:b`（Windows） | ❌ 抛 `PluginError`，会被当成 NTFS 数据流写进别的文件 |
| `con` / `nul` / `com1`（Windows） | ❌ 抛 `PluginError`，保留设备名，写入会被丢弃 |
| `../x` / 绝对路径 | ❌ 抛 `PluginError`，不能指到数据目录之外 |

尾随的点与空格必须**主动剪掉**，因为 Windows 会丢弃它们 —— 不处理的话会出现「写了 `abc.` 却读到 `abc`」这种诡异现象。

含 `\` `/` 的名字**不做静默改写**（比如折成 `-`）：那会让 `a/b` 和真正的 `a-b` 挤进同一个文件，无声合并比直接报错难查得多。

Windows 上的冒号与保留设备名单独拦截：前者是 NTFS 备用数据流（`a:b.json` 实际写进了 `a` 的隐藏流），后者写入**不报错也不落盘**。其余非法字符（`?` `*` `<` `>` `|` `"` 等）不预检，交给文件系统报错（`EINVAL` / `ENAMETOOLONG`），错误信息更准确。

## 列出已有文件

```js
this.ctx.storage.names();   // ['accounts', 'results', 'stats']
```

只列 `.json`，写盘中断留下的 `accounts.json.tmp` 不会出现（下次写入会覆盖它）。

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
