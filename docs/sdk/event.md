# 事件与会话（`e`）

规则处理器唯一参数是 `Event` 对象 `e`。它是无状态、一次性的：生命周期等于一次插件调用，不承载跨事件数据。

## 常用字段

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
| `privateKey` | 本事件用户的私聊会话标识（见下） |
| `session` | 会话对象（见下） |
| `replyTarget` | 自动推导的回复目标，没有目标时为 `null` |
| `match` | 规则正则匹配结果 |
| `args` | 正则命名捕获组 |
| `matched` | 完整匹配文本 |

## 主人判定

```js
if (!e.isOwner()) return;          // 不是主人，直接忽略
if (!e.isOwner('123456')) return;  // 判定指定用户
```

`isOwner()` 判定的是「发送者是否为**收到这条消息的机器人账号**的主人」：主人名单在
`config/accounts.yaml` 的 `owner` 里，跟着账号走，A、B 两个账号各有各的名单。
与内核指令（`/plugin` 等）的权限判定同口径，插件不要自己比对 `owners` 数组。

## 回复与查询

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

`reply()` 没有可回复会话时返回失败响应，不会抛出异常。动作失败通常通过响应中的 `status`、`retcode` 和 `message` 表示。

## 会话标识

不要自己拼 `platform-groupId`：不同平台的同号群、同平台的群与好友都会重名。

会话标识（`key`）形如：

```text
group-qq-123              群聊
channel-qq-g1_c1          频道（guild + channel）
private-qq-456            私聊
```

字符集只有字母数字与 `-` `_`，可直接当存储键与文件名。

### 从事件取

```js
const { key, scope, platform, id, accountId, available } = e.session;
await e.session.send('直接发到这个会话');   // 已绑好本次事件的发送账号
```

### 私聊键：识别「一个人」

```js
e.privateKey;                      // 有事件时：private-qq-456
Session.privateOf('qq', 456);      // 无事件时（定时推送、从 owner 构造）：同上
```

两者在平台或用户 ID 不合规范（缺字段、平台含 `-`）时都返回 `null`，不做静默改写。

> 这是插件保存用户身份的正确姿势。**不要用裸 userId**：不同平台可能出现同号用户。

### 无事件时取会话

定时提醒、主动发言这类路径用 `this.ctx.session(key, { accountId })`：

```js
const s = this.ctx.session('group-qq-123', { accountId: 'qq-10000' });
if (!s.available) return;                 // 没给账号 / 账号离线 / 平台不符
await s.send('早安');
```

**必须给出账号**：不给或账号不可用就是 `available === false`。框架不会按平台挑一个账号，也不会换号 —— 是否跳过由插件决定。

## Session 静态方法

```js
Session.keyOf(event)                        // 从原始事件推导 key
Session.parse(key)                          // 解析为 { key, scope, platform, id, guildId }
Session.build({ scope, platform, id })      // 由字段构造 key
Session.privateOf(platform, userId)         // 私聊 key 的快捷方式
```

`keyOf` / `parse` / `build` / `privateOf` 在参数不合法时返回 `null`。

## Session 实例

```js
session.key          // 会话标识
session.scope        // 'group' | 'channel' | 'private'
session.platform     // 平台名
session.id           // 群号 / 频道号 / 好友号
session.guildId      // 仅频道有
session.accountId    // 发送账号；没有匹配账号时为 null
session.bot          // 绑定的 Bot；没有匹配账号时为 null
session.available    // 是否有可用发送账号
await session.send(message, { silent? })
```

`session.send()` 在账号不可用时**抛错**，不静默换号。
