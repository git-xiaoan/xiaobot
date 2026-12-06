# Bot、账号与动作（`this.bot()` / `this.accounts()`）

没有事件对象的场景（定时任务、主动推送）用 `this.bot(accountId)` 取得机器人动作门面。

## 取得 Bot

```js
const bot = this.bot();               // 第一个在线账号
const bot = this.bot('qq-10000');     // 指定账号
```

不传 `accountId` 时取第一个在线账号；没有可用账号时 `this.bot()` 返回 `null`（`ctx.bot` 会抛错，`Plugin#bot` 返回 `null`）。

## 常用方法

```js
await bot.sendGroup('10001', '早上好');
await bot.sendPrivate('20001', '你好');
await bot.getGroupList();
await bot.getGroupInfo('10001');
await bot.getGroupMemberInfo('10001', '20001');
await bot.getUserInfo('20001');
await bot.getFriendList();
await bot.deleteMessage('msg-id');
await bot.getSelfInfo();
```

完整清单：

```text
send / sendPrivate / sendGroup
deleteMessage
getSelfInfo / getUserInfo
getFriendList
getGroupList / getGroupInfo
getGroupMemberList / getGroupMemberInfo
call / callOrThrow / callExtension
```

### `call` 与 `callOrThrow`

```js
const res = await bot.call('get_group_info', { group_id: '10001' });
if (res.status === 'failed') { /* 自己处理 */ }

const info = await bot.callOrThrow('get_group_info', { group_id: '10001' }); // 失败抛错
```

| 方法 | 失败时 |
| --- | --- |
| `call` | 返回响应对象，`status` 为 `'failed'` |
| `callOrThrow` | 抛出异常 |

`callExtension` 用于非标准动作，语义同 `call`。

## 账号快照

`this.accounts()` 同步返回只读账号快照数组：

```js
for (const account of this.accounts()) {
    account.id        // 账号 ID
    account.self      // { platform, user_id, ... }
    account.online    // 是否在线
    account.status    // 连接状态
    account.owners    // 主人列表
}
```

典型用法：按账号快照推导「该用哪个号发给谁」。

```js
for (const account of this.accounts()) {
    if (account.online === false) continue;
    const platform = account.self?.platform;
    for (const owner of account.owners || []) {
        const key = Session.privateOf(platform, owner);
        if (key) await this.bot(account.id).sendPrivate(owner, `[${account.id}] 报告`);
    }
}
```

> 事件路径上判主人用 `e.isOwner()`（见 `event.md`），不要在插件里自己比对 `owners`。

## 主动推送的正确姿势

不要在定时任务里按平台随便挑账号，也不要静默换号：

```js
// 错误：框架会按平台挑一个号，可能与用户上次交互的不是同一个
// 正确：记录用户上次交互的 accountId，推送时明确指定

const session = this.ctx.session(user.identity, { accountId: user.accountId });
if (!session.available) {
    this.log.warn(`跳过推送：账号 ${user.accountId} 不在线`);
    return;
}
await session.send(text);
```

`available === false` 时**由插件决定**是跳过、重试还是提示用户，SDK 不做隐式回退。

## 动作失败的处理

动作统一返回响应对象：

```js
const res = await session.send(text);
if (res?.status === 'failed') {
    this.log.warn(`发送失败: ${res.message || res.retcode}`);
}
```

`RetCode` 常量可用于比对错误码：

```js
import { RetCode } from 'xiaobot/sdk';
if (res.retcode === RetCode.BAD_REQUEST) { /* ... */ }
```
