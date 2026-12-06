# 定时器模块（`this.timers`）

定时器在插件自己的线程里创建，回调也在本线程执行，`this` 绑定到插件实例。任务定义落盘，暂停、停用与进程重启后都能还原。

## 登记

四个方法都是 `(key, 触发规则, handler?, options?)`：

```js
onStart() {
    this.timers.interval('heartbeat', 60_000, 'heartbeat', { label: '心跳' });
    this.timers.cron('morning', '0 0 8 * * *', 'morning', { label: '早安播报' });
    this.timers.at('remind-a', new Date('2026-12-05T07:00:00'), 'remind', {
        label: '提醒开会',
        data: { text: '开会', sessionKey: 'group-qq-123' },
    });
}

async remind(data) {
    const session = this.ctx.session(data.sessionKey, { accountId: '10000' });
    if (session.available) await session.send(data.text);
}
```

| 方法 | 规则参数 | 说明 |
| --- | --- | --- |
| `interval(key, ms, handler?, options?)` | 毫秒 | 固定间隔重复 |
| `timeout(key, ms, handler?, options?)` | 毫秒 | 一次性延时，落盘存**绝对触发时刻** |
| `at(key, when, handler?, options?)` | `Date` 或时间戳 | 指定时刻一次性 |
| `cron(key, expression, handler?, options?)` | cron 字符串（5 或 6 段） | cron 重复 |

### `key`：同一 key 再次登记就是更新

```js
this.timers.interval('heartbeat', 60_000, 'heartbeat');
this.timers.interval('heartbeat', 30_000, 'heartbeat');   // 更新，不会变成两个任务
```

所以 `onStart` 里声明式创建天然幂等。要同时挂多个同类任务，用不同的 `key`：

```js
this.timers.at('remind-a', t1, 'remind', { data: { text: '开会' } });
this.timers.at('remind-b', t2, 'remind', { data: { text: '交作业' } });
```

### `handler`：优先传方法名

| 传法 | 落盘 | 重启后 |
| --- | --- | --- |
| 方法名 `'heartbeat'` | ✅ | 按名字找回，正常还原 |
| 函数 `() => {}` | ❌ | 丢失，并告警 |
| 省略 | 用 `key` 作方法名 | ✅ |

## `options`

```js
{
    label: '每日签到',   // 日志与列表展示名
    data: { ... },       // 回调入参，随任务落盘，触发时作为第一个参数
    catchUp: true,       // 补跑，见下
}
```

## 补跑（`catchUp`）

SDK 记录每个任务的上次触发时间。声明 `catchUp: true` 后，建句柄时（启动、恢复、重新登记）若发现「本该触发的那一次没跑过」，立即补跑**一次**：

```js
this.timers.cron('daily', '5 0 * * *', 'runDaily', { label: '每日签到', catchUp: true });
```

| 规则 | 判断方式 |
| --- | --- |
| `cron` | 用 `cron-parser` 回溯最近一次触发点，晚于上次执行即错过。支持任意表达式（`0 */6 * * *`、`0 8 * * 1`） |
| `interval` | 上次执行 + 一个周期已过 |
| `at` / `timeout` | 时刻已过就补跑一次，然后丢弃任务 |

约束：

- **只补最近错过的一次**，不补齐中间所有次数；
- 多次重启也只补一次（补跑后立即记录时间）；
- 首次登记不会补跑（以登记时刻为基准），避免新装插件立刻执行历史缺口；
- 默认关闭，不记录触发时间，零额外开销；
- 记录有 30 秒写盘节流，停用/卸载时强制冲刷。

**崩溃后不重跑**：触发时间在回调执行**之前**记录，回调中途崩溃不会导致下次重复补跑。

## 持久化与还原

定义落盘到插件数据目录的 `data/<插件ID>/timers.json`：

```json
{
    "tasks": [{ "key": "daily", "handler": "runDaily", "kind": "cron", "expression": "5 0 * * *" }],
    "lastRun": { "daily": 1765000000000 }
}
```

**`lastRun` 只记录声明了 `catchUp` 的任务**，其他任务不写入。

还原靠**方法名 + data**：函数不落盘，插件代码不变，方法名就能找回行为，`data` 还原业务上下文。

### 回调只在入口类上找

定时回调只在插件**入口类（第一个导出的类）**上查找，多个类同名时不会静默选中某一个。入口类自己的 `apps` 模块方法照常可用；要调用其它类的方法，在入口类上包一层转发：

```js
class Beta extends Plugin {
    funA() { /* 真正的逻辑 */ }
}

class Alpha extends Plugin {
    onStart() { this.timers.cron('daily', '0 0 8 * * *', 'timerFuncA'); }
    timerFuncA() { /* 转发到 Beta 的逻辑 */ }
}

export default [Alpha, Beta];
```

找不到对应方法时任务跳过并告警，但记录**保留在磁盘**，改回方法名即可恢复。

### 过期任务

- `timeout` / `at` 存绝对触发时刻，重启后按剩余时间重建，**已过期则丢弃**（`catchUp` 关闭时不补发）；
- `cron` 表达式在恢复时失效的记录同样丢弃。

## 查询与管理

```js
this.timers.list(includeData?)     // 任务概要数组
this.timers.get(key, includeData?) // 单条概要
this.timers.has(key)               // 是否已登记
this.timers.cancel(key)            // 取消，返回 boolean
this.timers.size                   // 活跃句柄数（暂停中为 0）
this.timers.defined                // 定义数（含暂停中与实现缺失的）
```

概要形如：

```js
{ key, handler, label, kind, orphan, nextRun, data? }
```

- `orphan: true` 表示找不到实现方法、不会触发（记录仍在磁盘上），做展示时应当过滤掉；
- `nextRun` 是下次触发时间戳（`interval` 无固定锚点，为 `null`）。

带出业务数据便于按会话过滤：

```js
const mine = this.timers.list(true).filter((t) => t.data?.sessionKey === key);
```

## 生命周期

| 事件 | 行为 |
| --- | --- |
| 插件暂停 | 句柄全部取消，定义保留 |
| 插件恢复 | 按定义重建句柄，`catchUp` 在此判定 |
| 插件停用 | 任务取消 |
| 进程重启 | 从磁盘还原定义后重建 |

`timers.pause()` / `resume()` 由框架在暂停/恢复时调用，插件通常不需要手动处理。

备份导入后重建内存任务表用 `reload()`（只丢句柄与定义，不删记录文件），返回 `{ restored, dropped }`；整体重置用 `clear()`（连记录文件一起删）。

## cron 表达式

支持 5 段（分 时 日 月 周）与 6 段（秒 分 时 日 月 周）：

```text
5 0 * * *       每天 00:05
0 0 8 * * *     每天 08:00
0 */6 * * *     每 6 小时
0 8 * * 1       每周一 08:00
```

表达式在登记时校验，非法立即抛 `TypeError`，不会留下脏定义。
