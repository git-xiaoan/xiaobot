# 存储、服务与路径

## 键值存储 `this.ctx.storage`

```js
this.ctx.storage.set('count', 1);
const count = this.ctx.storage.get('count', 0);
this.ctx.storage.update('count', (value) => value + 1, 0);
this.ctx.storage.delete('count');
```

| 方法 | 说明 |
| --- | --- |
| `get(key, fallback?)` | 读取，不存在返回 `fallback` |
| `set(key, value)` | 写入并同步落盘 |
| `has(key)` | 是否存在 |
| `delete(key)` | 删除 |
| `keys()` | 当前命名空间下的键 |
| `clear()` | 清空当前命名空间 |
| `update(key, updater, fallback?)` | 读改写（`updater` 必须同步） |
| `batch(fn)` | 批量写入，区间内只落盘一次 |
| `reload()` | 重新从磁盘加载，丢弃内存缓存 |
| `dirty` / `corrupted` | 只读：是否有未落盘改动 / 磁盘是否已损坏 |
| `namespaceOf(child)` | 派生命名空间，共享同一文件 |

### 运行期人工改文件需 `reload()`

存储只在启动时读一次，之后一直用内存缓存。因此**运行期手工修改或删除存储文件不会生效**，下一次写入还会把旧缓存覆盖回去：

```js
// 启动后读到 { a: 1 }
// 此时人工把文件改成 { a: 999 }

storage.get('a');        // 1     ← 仍是旧缓存
storage.set('b', 2);     // 文件变成 { a: 1, b: 2 }   ← 人工改动被覆盖

storage.reload();        // ✅ 重新加载
storage.get('a');        // 999
```

需要在运行期接受外部改动时（管理后台重置数据、手工修复）主动调用 `reload()`。返回 `false` 表示磁盘内容有问题，已进入保护状态。

`reload()` 不能在 `batch()` 区间内调用——那会连同批内尚未落盘的写入一起丢掉，会直接抛错。

### 写盘失败的可观测性

写盘失败（磁盘满、文件被占用）时**数据留在内存、不会丢失**，下一次任意写入会带着完整缓存重试。但若此时进程崩溃，这部分改动就没了。

两个只读属性可以感知状态：

```js
if (this.ctx.storage.dirty) {
    this.log.warn('存储有未落盘的改动，请检查磁盘');
}
if (this.ctx.storage.corrupted) {
    this.log.error('存储文件损坏，写入只进内存');
}
```

- 落盘到 `data/storage/<插件ID>.json`，SDK 自己管理，框架不参与；
- 内存缓存 + **原子写盘**（先写 `.tmp` 再 rename），写入操作本身不会留下半个文件；
- 写入立即更新内存并落盘，插件存储量小，换来的是进程意外退出不丢数据。

### 损坏保护

原子写只保证**本程序的写入过程**完整，无法阻止文件在其它途径上变坏：旧版本遗留的坏文件、用编辑器手工改错、磁盘或文件系统故障。因此读取时额外做了一手保护：

磁盘文件**解析失败时不会用空表覆盖它**：

- 读取返回空，日志里有一条 `error`；
- 本次运行的写入只更新内存、**不落盘**，原文件原样保留供人工排查；
- 修复或删除文件后重启插件即可恢复（新实例重新读取）。

这是为了避免「读不出来 → 当成空 → 写回只剩新键」导致原有数据永久丢失。

> 代价：损坏期间插件的存储只写内存，重启后本轮写入的数据会丢失。
> 这是有意的取舍：宁可丢一轮运行数据，也不覆盖可能还能人工救回的文件。

### 键的类型

`key` 只接受**非空字符串或有限数字**：

```js
storage.set('user:1', data);   // ✅
storage.set(42, value);        // ✅ 存为 '42'
storage.set({}, value);        // ❌ TypeError
```

对象、数组、`Symbol`、`NaN`、空字符串都会被拒绝。原因是 `String({})` 一律得到 `[object Object]`，不同的 key 会**静默互相覆盖**。

### 可存的值类型

存储底层是 JSON，只接受**能被 JSON 原样表达**的值。写入时校验，不合法直接抛 `TypeError`（而不是等到落盘时静默变形）：

| 值 | 结果 |
|---|---|
| 字符串 / 数字 / 布尔 / `null` | ✅ |
| 普通对象 / 数组（可嵌套） | ✅ |
| 同一对象在兄弟位置重复出现 | ✅ 允许（不是环） |
| `undefined` | ❌ 用 `delete()` 删除 |
| `NaN` / `Infinity` | ❌ JSON 会变成 `null` |
| 函数 / `Symbol` | ❌ JSON 会直接丢掉 |
| `BigInt` | ❌ `JSON.stringify` 无法处理 |
| `Map` / `Set` | ❌ JSON 会变成空对象 |
| `Date` | ❌ 会变成字符串，读回来不是 `Date` |
| `Buffer` / `TypedArray` | ❌ 请转 base64 字符串 |
| 循环引用 | ❌ |

错误信息带完整路径，例如 `存储值不能是 Date（键 settings → push.birthday）`。

```js
// 错误：存 Date
this.ctx.storage.set('user', { birthday: new Date() });

// 正确：存 ISO 字符串
this.ctx.storage.set('user', { birthday: new Date().toISOString() });
```

### 快照语义

`set()` 存的是**值的副本**，`get()` 返回的也是**副本**：

```js
const cfg = { push: true };
storage.set('settings', cfg);

cfg.push = false;                    // ← 改原对象不影响存储
storage.get('settings').push;        // true

const got = storage.get('settings');
got.push = 'hacked';                 // ← 改返回值也不影响存储
storage.get('settings').push;        // true
```

改值必须走 `set()`。这样内存与磁盘永远一致，不会出现「内存是新值、重启后回滚成旧值」的情况。

`get()` 的**兜底值也会被拷贝**，所以这种写法是安全的：

```js
const list = storage.get('queue', []);
list.push(item);           // 不会污染同一个 fallback 对象
storage.set('queue', list);
```

兜底值不要求可 JSON 化（`get` 是读取路径，不会因兜底值里有函数而报错）；只有 `set` 的值才做严格校验。

### 批量写入

每次 `set` 都会把整份配置序列化并写盘。逐条写入几百个键时开销叠加明显（实测 200 次约 150 ms），用 `batch()` 包起来只写一次：

```js
this.ctx.storage.batch(() => {
    for (const user of users) this.ctx.storage.set(user.id, user);
});
```

- 区间内**立即对读可见**：`get` / `keys` 拿到的都是最新值；
- 支持嵌套，最外层结束时才落盘；
- `fn` 抛错时，已写入的键依然保留（与逐条 `set` 一致），错误原样抛出；
- 命名空间可共享同一个 batch。

### 读改写 `update`

`updater` 必须是**同步函数**：

```js
storage.update('count', (n) => (n ?? 0) + 1, 0);   // ✅
storage.update('count', async (n) => n + 1, 0);    // ❌ 抛 TypeError
```

存储是同步 API，异步读改写不原子：两个并发的 `update` 会互相覆盖。需要异步计算时先 `await` 出结果，再调 `set()`。

`updater` 返回 `undefined` 视为删除该键。

### 命名空间

```js
const prefs = this.ctx.storage.namespaceOf('prefs');
prefs.set('theme', 'dark');   // 实际键为 'prefs:theme'
```

多个模块共享同一份文件，键加前缀区分。派生命名空间与父级共享缓存与损坏状态。

**`:` 是命名空间分隔符**，`keys()` / `clear()` 只作用于本层：

```js
storage.set('a', 1);              // 根层
const prefs = storage.namespaceOf('prefs');
prefs.set('theme', 'dark');       // prefs:theme

storage.keys();                   // ['a']            ← 不含 prefs:theme
prefs.keys();                     // ['theme']
storage.namespaceOf('prefs:x');   // 更深一层，prefs 的 keys() 不会看到它的键
```

- 根层的键名不能包含 `:`（会被当成某个子命名空间的键）；
- `clear()` 一次落盘，不会逐键触发写文件。

### 不适合放什么

存储是单文件全量重写，**不适合**：大量数据（历史记录、图片）、需要人手工编辑的配置（用 `this.configs`）、结构化账号表（自己管理 JSON 文件更清晰）。

## 与配置的区别

| | `this.configs` | `this.ctx.storage` |
| --- | --- | --- |
| 形态 | 多文件 yaml，人可读可改 | 单文件 JSON 键值 |
| 适用 | 面向用户的设置项 | 运行状态、计数、缓存 |
| 默认值 | 支持分层合并 | 无 |
| 位置 | `config/<id>/` | `data/storage/<id>.json` |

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

模块顶层就要算路径时用 SDK 导出的 `paths`；已进入生命周期钩子的代码优先用 `this.paths`。两者是同一个对象。

```js
import { paths } from 'xiaobot/sdk';
import path from 'node:path';

const file = path.join(paths.tempDir, 'cache.json');
```

```js
// 插件内
const file = path.join(this.paths.tempDir, 'cache.json');
```

**不要用 `process.cwd()`** 推导路径：进程可能在任意目录启动。

### 插件数据目录

```js
this.configDir      // config/<插件ID>/
```

数据目录自己从 `this.paths.dataDir` 派生：

```js
const dataDir = path.join(this.paths.dataDir, 'my-plugin');
```

## JSON 文件读写建议

需要结构化存储（账号表、统计、快照）时，插件自己管理 JSON 文件。注意两点：

1. **读带缓存**：一次操作会反复读同一份数据（每个账号查一次统计），按 `mtime + size` 缓存可避免重复读盘；
2. **写用原子替换**：先写 `<file>.tmp` 再 rename，断电不会写出半个文件。写后主动更新缓存，因为同一毫秒内连续写时 mtime 可能不变。

仓库内的 `checkin-plugin/src/storage/json-file.js` 是一份可参考的实现。
