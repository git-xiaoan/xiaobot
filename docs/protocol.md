> Current version: v2.0.0
> Source: `src/event/validate.js`, `src/shared/message/segment.js`, `src/action/spec.js`, `src/action/response.js`, `src/shared/media/cache.js`, `src/shared/retcode.js`

# 框架 ↔ 插件数据契约

本文是**框架与插件之间唯一的数据契约**：插件看到的事件、插件发出的动作，都是 OneBot v12。

适配器层已经统一到 OneBot v12（见 [数据进站](./inbound.md)），插件层沿用同一套结构，中间不再做转换。协议细节以上游规范为准：<https://12.onebot.dev/>。

## 边界划分

三层要分开看，只有第二层是承诺：

| 层 | 内容 | 性质 |
| --- | --- | --- |
| 线程管线 | `host.js` ↔ `runtime.js` 的 `postMessage` 消息（`call` / `event` / `rpc` …） | **内部实现**，随时可改 |
| **数据契约** | 事件对象、动作请求与响应、消息段 | **本文档承诺** |
| SDK 门面 | `ctx.*`、`Plugin` 钩子、`e.reply()`、`bot.sendGroup()` | 同线程的普通函数调用，属于 API 而非协议 |

SDK 与框架同仓库、同版本、运行在同一线程，因此 SDK 的包装层可以自由演进——**只要本文的数据契约不变**。

## 事件

插件收到的事件就是 OneBot v12 事件对象，由 `validateEvent()` 强制校验：

| 字段 | 要求 |
| --- | --- |
| `id` | 非空字符串；去重键 |
| `time` | 数字（秒） |
| `type` | `meta` / `message` / `notice` / `request` 之一 |
| `detail_type` | 非空字符串，如 `private` / `group` / `group_member_increase` / `heartbeat` |
| `sub_type` | 可选，字符串 |
| `self` | 非 `meta` 事件必填：`{ platform, user_id }`；`platform` 需符合 `^[a-z][\-a-z0-9]*(\.[\-a-z0-9]+)*$` |
| `message` | **仅 `message` 事件**必填，且必须是消息段数组 |

消息事件常用字段：`message_id`、`user_id`、`group_id`、`guild_id`、`channel_id`、`alt_message`、`sender`。平台特有字段统一带平台前缀（如 `qq.nickname`、`discord.channel_id`），不改动通用字段。

`alt_message` 是消息的纯文本摘要，实现端没给时框架按段表自动生成；它的语义是摘要，不含本地文件路径。日志另走 `toLogText()`，那是框架内部行为。

### Event 包装器

SDK 把事件包成 `Event`，提供只读访问器与回复糖，**这些都是 SDK 行为，不属于协议**：

`id` `time` `type` `detailType` `subType` `self` `userId` `groupId` `channelId` `guildId` `messageId` `message` `text` `msg` `alt` `isMentioned` `isPrivate` `isGroup` `isChannel` `replyTarget` `reply()`

`e.msg` 是 `text` 的别名（Yunzai 习惯），`text` 本身是**所有 text 段拼接**，不是首段。

## 消息段

段结构固定为 `{ type, data }`：

```js
{ type: 'image', data: { file_id: 'abc', file_path: '/abs/temp/cache/abc.png', name: 'a.png', file_size: 883 } }
```

规则：

- `data` 必须是对象，且**不得包含 `type`**（保留字段）
- 事件里的 `message` 必须是**段数组**；动作参数里的 `message` 允许字符串、单段或段数组（框架负责归一）
- 已注册类型的必填字段由框架校验；**未注册的类型原样透传**，不报错（v12 允许扩展段）

| 段类型 | 必填 `data` 字段 | `alt_message` 表现 |
| --- | --- | --- |
| `text` | `text` | 原文 |
| `mention` | `user_id` | `@user_id` |
| `mention_all` | — | `@全体成员` |
| `image` | `file_id` | `[图片]` |
| `voice` | `file_id` | `[语音]` |
| `audio` | `file_id` | `[音频]` |
| `video` | `file_id` | `[视频]` |
| `file` | `file_id` | `[文件:name]` / `[文件]` |
| `location` | `latitude`、`longitude` | `[位置:title]` |
| `reply` | `message_id` | `[回复]` |

## 媒体段字段（框架扩展）

v12 只规定 `file_id`。框架在此基础上补了落盘字段，**这是契约的一部分**：

| 字段 | 何时出现 | 含义 |
| --- | --- | --- |
| `file_id` | 始终 | 原始标识（平台编号 / URL / `base64://` / 本地路径） |
| `file_path` | 入站命中缓存后**必有**；出站命中缓存时有 | 框架已落盘的本地绝对路径 |
| `file_size` | 落盘时写入 | 字节数 |
| `size` | 落盘时补齐（仅当原本缺失） | 同上，兼容 v12 用名 |
| `name` | 平台给出文件名时 | 原始文件名；插件据此推导落盘名与标记 |
| `file_mime` | 平台或下载响应可得时 | MIME 类型 |

- **入站**（`adapter.emit()`）：`file_id` 保留原值，另写 `file_path`。插件要读内容，用 `file_path`。
- **出站**（`send_message`）：`file_id` 会被**改写成**本地路径，适配器因此只需处理一种形态。插件传 `base64://`、本地路径、URL 都可以，框架统一落盘。
- 拿不到字节时（平台编号、失效直链）保持原样，不写 `file_path`——插件必须处理这种情况。

> **已注册踩过的坑**：媒体字段**只在 `data` 下**。直接读段顶层（`seg.file` / `seg.url` / `seg.file_path` / `seg.name` / `seg.size`）是 OneBot **v11** 扁平段的写法，在 v12 里全部是 `undefined`。框架不提供扁平兼容层。

## 动作

插件通过 `bot.call(action, params)` 发起，宿主侧固定归属为 `Plugin`（不信任调用方传来的 `origin`）。

### 请求

```js
{ action: 'send_message', params: { detail_type: 'group', group_id: '123', message: [...] } }
```

标准动作的必填参数（见 `src/action/spec.js`）：

| 动作 | 必填参数 |
| --- | --- |
| `delete_message` | `message_id` |
| `get_user_info` | `user_id` |
| `get_group_info` | `group_id` |
| `get_group_member_info` | `group_id`、`user_id` |
| `get_group_member_list` | `group_id` |
| `set_group_name` | `group_id`、`group_name` |
| `leave_group` | `group_id` |

`send_message` 的目标字段由 `detail_type` 决定，三者互斥：

| `detail_type` | 必填 |
| --- | --- |
| `private` | `user_id` |
| `group` | `group_id` |
| `channel` | `guild_id`、`channel_id` |

不在表里的动作不校验参数（无参动作与扩展动作如 `qq.get_msg`）。`send_message` 还会按适配器能力检查两项：消息段走 `capabilities.segments`（不支持返回 `UNSUPPORTED_SEGMENT`），`detail_type` 走 `capabilities.detailTypes`（不支持返回 `UNSUPPORTED_PARAM`）。

### 响应

```js
{ status: 'ok' | 'failed', retcode: number, data: any, message: string, echo?: string }
```

- `status === 'ok'` 时 `retcode` 为 `0`
- 失败一律**不抛异常**，看 `retcode`。需要异常的用 `bot.callOrThrow()`
- `echo` 仅在请求带 `echo` 时回显

返回码沿用 v12 分段（见 `src/shared/retcode.js`）：

| 段 | 含义 | 常见值 |
| --- | --- | --- |
| `0` | 成功 | |
| `1xxxx` | 动作请求错误 | `10002` 不支持的动作、`10003` 参数非法、`10005` 不支持的段、`10006` 段结构非法 |
| `101xx` | 账号错误 | `10102` 未知 `self` |
| `2xxxx` | 处理器错误 | `20002` 内部异常 / 超时 |
| `3xxxx` | 执行错误 | `33000` 网络、`34000` 平台、`35000` 逻辑 |

### 内核动作

不依赖账号的动作由框架内置，任意插件可直接调用：`get_version`、`get_status`、`get_supported_actions`、`plugin.*`。

## 框架不提供的兼容

明确不提供，不要依赖：

- OneBot **v11** 扁平消息段（`seg.file` / `seg.name` / `seg.type` + 顶层字段）
- **Yunzai** 事件结构差异（`e.msg` 是 SDK 别名，不是协议字段）
- 任何**权限限制**：插件能调用所有动作、读写存储、收到全部事件，边界由插件自己管理

## 稳定 vs 内部

| 稳定（会守） | 内部（不承诺） |
| --- | --- |
| 本文的事件 / 段 / 动作 / 响应结构 | 线程管线的 `kind` 名称与消息结构 |
| `xiaobot/sdk` 导出的 API | `xiaobot/sdk/internal` |
| `ctx` 公开成员、`Plugin` 生命周期钩子 | 框架内部文件（`src/core/**`、`src/action/**` 等） |
