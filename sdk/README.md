# xiaobot SDK

面向插件作者的稳定 API。插件只应从 `xiaobot/sdk` 导入，不要依赖 `xiaobot/sdk/internal` 或框架内部文件。

插件与框架之间的**数据契约**（事件、消息段、动作与响应）就是 OneBot v12，规范见 <https://12.onebot.dev/>。本文件只讲 SDK 怎么包装它。

## 1. 最小插件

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

插件 ID 取 `package.json.name`，必须是合法目录名，不能包含 `/`。入口也可以导出多个类：

```js
export default [PluginA, PluginB];
// 或 export default { plugins: [PluginA, PluginB] };
```

## 2. Plugin 声明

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
| `event` | 默认事件过滤器，只能是字符串或字符串数组 |
| `priority` | 默认规则优先级，数值越小越先执行 |
| `rule` | 插件类规则，格式 `{ reg, fnc, event?, priority? }` |
| `apps` | 功能模块对象数组，模块规则使用 `rules` |
| `configs` | 默认配置复制声明 `{ source, target }` |
| `provides` | 提供的跨插件服务名 |
| `inject` | 必需的跨插件服务名 |
| `injectOptional` | 可选的跨插件服务名 |

插件类方法和模块方法会合并到同一个实例，方法名不能重复。规则中的字符串 `fnc` 必须能找到对应方法。

### 功能模块

模块是普通对象，除元数据外的字段必须是函数；目录和文件名由插件自行决定。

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

模块可以声明 `onLoad`、`onStart`、`onPause`、`onResume`、`onStop`。模块按 `apps` 顺序启动，停止时按逆序执行；插件类钩子在模块钩子之后执行。

### 一次导入整个目录

一个文件一个模块时不用逐个 `import` 再拼数组：`loadModules` 收齐目录下所有
模块的 `default` 导出。加文件、删文件都不必回来改入口。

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
| `base` | 解析相对路径的基准，通常传 `import.meta.url`；`dir` 用相对路径时必填 |
| `recursive` | 是否递归子目录，默认 `true` |
| `filter` | `(file) => boolean`，返回 `false` 的文件跳过；参数是模块绝对路径 |

顺序是路径字典序（只为确定性）。真正决定规则执行先后的是各模块自己声明的
`priority`；`priority` 相同时也只影响同一插件内的相对次序。

缺 `default` 或目录下一个模块都没有时直接抛错，不静默跳过。

## 3. 生命周期与资源

可选钩子：

```js
async onLoad() {}   // 上下文已绑定，规则已登记，尚未接收事件
async onStart() {}  // 插件激活后执行
async onPause() {}  // 暂停：事件与 SDK 定时器已停，清理自有资源
async onResume() {} // 恢复：重建 onPause 里释放的资源
async onStop() {}   // 停用前执行
```

暂停只停事件与 SDK 定时器，线程与内存状态保留，不重跑 `onLoad` / `onStart`。`onPause` 与 `onResume` 必须成对：暂停时关掉的连接、定时任务，恢复时要重新建立。

恢复是同步完成的：宿主等到 `onResume` 跑完、SDK 定时器重建完成才开事件闸门，所以事件不会在资源就绪前到达。

**只有暂停/恢复走这两个钩子**：停用（`onStop`）、蓝绿重载、进程重启都不会触发它们。因此「先暂停再停用」时 `onStop` 面对的是已被 `onPause` 清理过的状态，清理逻辑要写成幂等（判空再清）。

框架会自动清理规则登记、定时器与托管资源。自行创建的 socket、子进程等资源必须在 `onStop()` 释放。渲染引擎由主进程共享，插件无需关心其生命周期。

```js
const cancel = this.effect(() => {
    const timer = setInterval(() => {}, 1000);
    return () => clearInterval(timer);
});

cancel(); // 可提前释放
```

## 4. 事件与回复

规则处理器唯一参数是 `Event` 对象 `e`：

```js
async handle(e) {
    if (e.isMentioned) await e.reply(`收到：${e.text}`);
}
```

常用字段：

| 字段 | 含义 |
| --- | --- |
| `raw` | 原始 OneBot v12 事件 |
| `id` / `time` | 事件 ID / 时间戳 |
| `type` / `detailType` / `subType` | 事件类型 |
| `self` | 当前机器人身份 `{ platform, user_id }` |
| `userId` / `groupId` / `channelId` / `guildId` | 会话身份 |
| `message` | 消息段数组 |
| `text` / `msg` | 全部 text 段拼接后的文本 |
| `alt` | 消息替代文本 |
| `messageId` | 当前消息 ID |
| `isMentioned` | 是否提及机器人或全体 |
| `isPrivate` / `isGroup` / `isChannel` | 会话类型 |
| `session` | 会话对象，见下 |
| `replyTarget` | 自动推导的回复目标，没有目标时为 `null` |
| `match` | 规则正则匹配结果 |
| `args` | 正则命名捕获组 |
| `matched` | 完整匹配文本 |

方法：

```js
await e.reply(message, { quote: true });
await e.send(target, message);
await e.sendPrivate(userId, message);
await e.sendGroup(groupId, message);
await e.recall(messageId);
await e.getUser(userId);
await e.getGroup(groupId);
await e.getGroupMember(groupId, userId);
```

### 会话标识与发消息

不要自己拼 `platform-groupId`：不同平台的同号群、同平台的群与好友都会重名。用 `e.session`，`key` 是跨平台唯一的会话标识（`group-qq-123` / `channel-qq-g1_c1` / `private-qq-456`），可直接当存储键与文件名。

```js
const { key, scope, platform, id, accountId, available } = e.session;
// key 可直接当存储键与文件名，按它归档即可
await e.session.send('直接发到这个会话');  // 已绑好本次事件的发送账号
```

「把这个人存成私聊会话键」时直接用下面两种写法，不要自己取平台再拼：

```js
e.privateKey;                          // 有事件时：private-qq-456
Session.privateOf('qq', 456);          // 无事件时（定时推送、从 owner 构造）：同上
```

两者在平台或用户 ID 不合规范（缺字段、平台含 `-`）时都返回 `null`，不做静默改写。

定时提醒、主动发言这类没有事件对象的路径用 `this.ctx.session(key, { accountId })`：**必须给出账号**，不给或账号不可用就是 `available === false`，插件自行跳过。框架不会按平台挑一个账号，也不会换号。

```js
const s = this.ctx.session('group-qq-123', { accountId: 'qq-10000' });
if (!s.available) return;                 // 没给账号 / 账号离线 / 平台不符
await s.send('早安');
```

`reply()` 没有可回复会话时返回失败响应，不会抛出异常。动作失败通常通过响应中的 `status`、`retcode` 和 `message` 表示。

### 事件过滤器

规则的 `event`（以及 `super({ event })`）只能是字符串或字符串数组：

```js
'message'                          // type 或 detail_type
'message.group'                    // type + detail_type
'message.group.normal'             // normal 不严格比较 sub_type
['message', 'notice']              // 逻辑或
```

匹配在内核侧完成（命中后才唤醒插件线程），所以必须是可跨线程传输的值；
写函数或对象会在装载时报错。更细的条件用 `reg` 或写在处理器里。

### 规则的执行顺序与传递

所有插件的所有规则 + 内核指令共用一张全局触发表，不在插件内部排序：

1. 按 `priority` 升序（数值越小越先）。
2. 同 `priority` 按插件 ID 字典序，再按声明顺序 —— 与加载先后无关，结果可复现。
3. 命中后下发给插件执行，**等它返回**再决定怎么走。
4. 处理器返回 `true` = 允许继续（后面优先级更低的插件也能收到）；
   返回其它任何值（含不返回）= 到此为止；超时与抛错同样按停止处理。

```js
// 图库：全量匹配，只在自己认识的目录名上停下
async send(e) {
    if (!this.knows(e.msg)) return true;   // 不是我的 → 继续交给后面
    await e.reply(...);                     // 是我的
    return false;                           // → 不再传递
}

// 指令：命中即独占，不写返回值即可
async showSettings(e) { await e.reply(...); }
```

## 5. Bot、账号与动作

没有事件对象的场景，例如定时任务，使用 `this.bot(accountId)`：

```js
const bot = this.bot();
await bot.sendGroup('10001', '早上好');
await bot.getGroupList();
await bot.call('get_group_info', { group_id: '10001' });
await bot.callOrThrow('get_group_info', { group_id: '10001' });
```

常用 Bot 方法：

```text
send / sendPrivate / sendGroup
deleteMessage
getSelfInfo / getUserInfo
getFriendList
getGroupList / getGroupInfo
getGroupMemberList / getGroupMemberInfo
call / callOrThrow / callExtension
```

多账号时传入 `accountId`；不传时使用第一个在线账号。`this.accounts()` 返回只读账号快照，包含 `id`、`self`、`online`、`status`、`owners` 等字段。

## 6. 消息段与日志

```js
import { logger, seg } from 'xiaobot/sdk';

logger.info('收到消息', { userId: e.userId });

await e.reply([
    seg.text('你好 '),
    seg.mention(e.userId),
    seg.image('https://example.com/a.png'),
]);
```

SDK 导出 `seg`、`createSegment`、`extractText`、`toAltMessage`。常用消息段包括 `text`、`image`、`mention`、`mentionAll`、`reply`；其它段可通过动态构造器或原始 `{ type, data }` 使用。

## 7. 插件配置与存储

### 多文件配置

插件独占 `config/<插件 ID>/`，在声明中部署包内默认配置：

```js
super({
    configs: [{ source: 'config/default.yaml', target: 'settings.yaml' }],
});
```

目标文件已存在时不会覆盖。声明过的目标文件与包内默认配置**分层合并**：

```js
// default.yaml: { replyPrefix: '', limit: 10, push: { toUser: true } }
// settings.yaml: { limit: 3 }
this.configs.get('settings', 'replyPrefix');        // ''  ← 默认值
this.configs.get('settings', 'push.toUser');        // true ← 默认值
this.configs.get('settings', 'limit');              // 3   ← 用户值优先
```

`all()` / `get()` 返回合并结果，插件升级新增的字段不用用户手动补。写回**只增不删**：

```js
this.configs.set('settings', 'replyPrefix', '[bot] ');
// settings.yaml 变成 { limit: 3, replyPrefix: '[bot] ', push: { toUser: true } }
// 用户已有值不变，缺失的默认字段被补进来，已有的字段不会被删除
```

合并规则：对象递归合并，**数组整体替换**，`undefined` 不覆盖，其它标量 / `null` 覆盖。

- `file(name).raw()` / `configs.raw(name)` 只读用户文件（排查「哪些是用户自己设的」）；
- `file(name).defaults()` / `configs.defaults(name)` 读包内默认值；
- `delete()` 删的是用户文件里的值，删掉后回落到默认值；
- `replace({})` 把用户文件清空，即整份重置为默认。

```js
const prefix = this.configs.get('settings', 'replyPrefix', '');
this.configs.set('settings', 'replyPrefix', '[bot] ');
this.configs.setMany('settings', { enabled: true, limit: 10 });
this.configs.delete('settings', 'limit');
this.configs.all('settings');
this.configs.file('settings').replace({ replyPrefix: '[bot] ' });
```

`configs` 声明的 `target` 只能是文件名（不能含目录分隔符），`config/<id>/` 是平铺目录。

字段支持点号路径，例如 `user.profile.name`。配置文件根节点必须是对象；配置错误会抛出 `PluginError`。

### 键值存储

```js
this.ctx.storage.set('count', 1);
const count = this.ctx.storage.get('count', 0);
this.ctx.storage.update('count', (value) => value + 1, 0);
this.ctx.storage.delete('count');
```

支持 `get`、`set`、`has`、`delete`、`keys`、`clear`、`update`、`namespaceOf`。存储由 SDK 自己管理并落盘到 `data/storage/<插件ID>.json`，框架不参与，进程重启后仍在。

## 8. 定时任务、渲染与服务

### 定时器

```js
onStart() {
    // key 是第一参数：同一个 key 再次登记就是更新
    this.timers.interval('heartbeat', 60_000, 'heartbeat', { label: '心跳' });
    this.timers.cron('morning', '0 0 8 * * *', 'morning', { label: '早安播报' });

    // 一次性任务：绝对时刻 + 业务数据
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

| 方法 | 定时规则 |
| --- | --- |
| `interval(key, ms, handler?, options?)` | 固定间隔 |
| `timeout(key, ms, handler?, options?)` | `ms` 毫秒后（存绝对时刻） |
| `at(key, when, handler?, options?)` | 指定时刻，`Date` 或时间戳 |
| `cron(key, expression, handler?, options?)` | node-schedule 表达式 |

`options` 是 `{ label?, data?, catchUp? }`。`handler` 传**方法名**（可持久化）；传函数只活在内存里，进程重启后丢失并告警；省略时用 `key` 作方法名。

**任务由 `key` 标识，同一个 `key` 再次登记即更新** —— 所以 `onStart` 重复执行不会凭空多出任务。需要同时挂多个同类任务时用不同的 `key`：

```js
this.timers.at('remind-a', t1, 'remind', { data: { text: '开会' } });
this.timers.at('remind-b', t2, 'remind', { data: { text: '交作业' } });
```

### 补跑（`catchUp`）

SDK 记录每个任务的上次触发时间。声明 `catchUp: true` 后，建句柄时（启动、恢复、重新登记）若发现「本该触发的那一次没跑过」，立即补跑**一次**：

```js
this.timers.cron('daily', '5 0 * * *', 'runDaily', { label: '每日签到', catchUp: true });
```

- 只补**最近错过的一次**，不补齐中间所有次数；多次重启也只补一次。
- `cron` 支持任意表达式（`0 */6 * * *`、`0 8 * * 1` 都行），`interval` 按「上次 + 一个周期」判断。
- `at` / `timeout` 时刻已过且开了 `catchUp` 时，立即补跑一次再丢弃任务。
- 默认 `false`：不记录触发时间，零额外开销。
- 首次登记不会补跑（以登记时刻为基准），避免新装插件立刻执行历史缺口。

定义落盘到 `data/timers/<插件ID>.json`，插件暂停、停用乃至进程重启后自动还原。恢复靠**方法名 + data**：函数不落盘，插件代码不变，方法名就能找回行为，`data` 还原业务上下文。

**回调只在插件入口类（第一个导出的类）上找**，多个类同名时不会静默选中某一个。入口类自己的 `apps` 模块方法照常可用；要调用其它类的方法，在入口类上包一层转发：

```js
class Beta extends Plugin {
    funA() { /* 真正的逻辑 */ }
}

class Alpha extends Plugin {
    onStart() { this.timers.cron('daily', '0 0 8 * * *', 'timerFuncA'); }
    timerFuncA() { /* 转发到 Beta 的逻辑，或直接实现 */ }
}

export default [Alpha, Beta];
```

找不到对应方法时任务跳过并告警，但记录**保留在磁盘**，改回方法名即可恢复。`list()` / `get()` 返回的概要里 `orphan: true` 表示这条记录找不到实现方法、不会触发（记录仍在磁盘上），做展示时应当过滤掉。

- `timeout` / `at` 存的是绝对触发时刻，重启后按剩余时间重建；**已过期则丢弃**（不补发）
- `cron` 表达式在恢复时失效的记录同样丢弃

插件停用时任务自动取消。查询与管理：`list()` / `get(key)` / `has(key)` / `cancel(key)`。`list()` / `get()` 的第二参为 `true` 时带出 `data`：

```js
const mine = this.timers.list(true).filter((t) => t.data?.sessionKey === key);
```

备份导入后重建内存任务表用 `reload()`（只丢句柄与定义，不删记录文件），返回 `{ restored, dropped }`；整体重置用 `clear()`（连记录文件一起删）。`timers.pause()` / `resume()` 由框架在暂停/恢复时调用，插件通常不需要手动处理。

### HTML/图片渲染

渲染引擎是 `@shotkit/shotium`：裁掉 V8 的 Chromium 内核（Blink 布局 + Skia 光栅化 + 字体与图片解码 + 网络栈），以 Node-API 运行。

**引擎由框架主进程唯一持有**，插件通过 RPC 借用：Blink 每进程只能初始化一次，而插件线程共享同一进程 —— 引擎放在插件线程里，第二个插件、以及插件重载后就再也启动不了。跨线程只传「临时文件地址 → 图片字节」，模板编译仍在插件线程本地。

- **不需要系统安装 Chrome / Chromium / Edge**，平台二进制随 npm 可选依赖自动安装
- 没有浏览器进程、没有 CDP 往返，引擎出图单张几毫秒（插件侧另有跨线程往返）
- **模板里的 `<script>` 不会执行**：只能渲染服务端已填好数据的静态 HTML（数据用下方模板语法在 Node 侧展开）

```js
const png = await this.render.template('html/help', { title: '帮助' });
const html = await this.render.markup('html/help', { title: '帮助' });
const image = await this.render.html('<h1>hello</h1>');
```

模板放在插件包的 `resources/` 下，支持 `render.template`、`render.markup`、`render.html` 和 `render.file`。

可选参数（`html` / `file` 的第二个、`template` 的第三个）：`width`、`deviceScaleFactor`、`type`（`png` / `jpeg`）、`quality`、`timeout`、`baseUrl`。截图总是整页，按实际内容高度出图，短内容不会留一块背景。`baseUrl` 只对 `html` / `template` 生效：`file` 按文件所在目录解析相对资源。

若渲染抛错且提示找不到二进制，检查本平台的可选依赖是否装上（`@shotkit/shotium-<平台>-<架构>`）；渲染不可用不会阻止插件启动。

### 跨插件服务

提供服务：

```js
this.ctx.provide('demo.echo', {
    echo: (text) => `[bot] ${text}`,
});
```

声明依赖并调用：

```js
super({ inject: ['demo.echo'] });

const service = await this.ctx.service('demo.echo');
const result = await service.echo('hello');
```

`inject` 是必需依赖，提供方不存在时插件不会正常启动；`injectOptional` 是可选依赖。服务名不能重复，方法调用必须是提供方公开的方法。

## 9. 稳定导出

`xiaobot/sdk` 公开导出：

```text
Plugin
Event / Bot
seg / createSegment / extractText / toAltMessage
paths
logger
newId / withTimeout / messageOf / truncate / nowSeconds / Semaphore
ok / fail
RetCode / ActionError / PluginError
AccountStatus
```

插件配置、存储、定时器、渲染器和服务通过 `this.ctx` 或 `Plugin` getter 使用。`sdk/internal` 只用于框架内部，不保证兼容性。
