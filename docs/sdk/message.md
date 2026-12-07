# 消息段与日志

## 消息段 `seg`

```js
import { seg } from 'xiaobot/sdk';

await e.reply([
    seg.text('你好 '),
    seg.mention(e.userId),
    seg.image('https://example.com/a.png'),
]);
```

常用构造器：

| 构造器 | 说明 |
| --- | --- |
| `seg.text(text)` | 文本 |
| `seg.image(source)` | 图片，支持 URL / `base64://` / `file://` |
| `seg.mention(userId)` | @ 某人 |
| `seg.mentionAll()` | @ 全体 |
| `seg.reply(messageId)` | 引用回复 |

其它类型用原始段形态：

```js
{ type: 'face', data: { id: '1' } }
```

SDK 同时导出 `createSegment(type, data)`。

## 文本提取

```js
import { extractText, toAltMessage } from 'xiaobot/sdk';

extractText(message)     // 全部 text 段拼接
toAltMessage(message)    // 替代文本，用于某些不支持富文本的平台
```

`e.text` / `e.msg` 已经等于 `extractText(e.message)`，通常不需要直接调用。

**取文本取全部 text 段，不是只有第一段**：一条消息可能因为 @、图片等被拆成多段文本，只取首段会让规则匹配失配。

## 入站媒体：优先读本地缓存

框架会在事件上抛前把入站媒体（图片 / 语音 / 视频 / 文件）下载到 `temp/cache/`，
并在消息段里补两个字段：

| 字段 | 说明 |
| --- | --- |
| `file_path` | 本地副本的**绝对路径** |
| `file_size` | 字节数 |

`file_id` / 平台扩展字段（如 `qq.url`）是**实现端原值**，框架不改。

**读媒体就优先用 `file_path`**：不必再下载一次，也不依赖实现端是否给了 url
（OneBot v11 的 `file` 经常只是裸文件名，此时只有本地副本能用）。

```js
for (const seg of e.message) {
    if (seg.type !== 'image') continue;
    const abs = seg.data.file_path;
    if (!abs) continue; // 未缓存：体积超限、下载失败，或该段不属于媒体类型
    const bytes = await readFile(abs); // 读之前无需再判断，见下
}
```

注意两点：

- `file_path` **可能不存在**：单文件超过 `kernel.cache.max_file_mb`、下载失败、
  或该适配器不做缓存时都不会有。用它之前先判空。
- 文件**可能已被修剪删除**：缓存目录按总大小 LRU 淘汰（`kernel.cache.max_mb`），
  长时间后再读会 `ENOENT`。用之前建议 `existsSync`，失败时提示对方重发。

插件**不要把 `file_path` 写回消息段或当作长期存储**：它指向可随时清空的 `temp/`。

## 图片发送

渲染出来的 Buffer 转 base64 段：

```js
const png = await this.render.template('html/help', data);
await e.reply(this.seg.image(`base64://${png.toString('base64')}`));
```

## 日志 `logger`

模块级单例，插件在**任意文件**里都能直接用，不需要框架把实例传进来：

```js
import { logger } from 'xiaobot/sdk';

logger.debug('细节');
logger.info('已连接', { tools: 12 });
logger.warn('账号离线');
logger.error('签到失败', err);
```

插件实例上也有同名 getter：

```js
this.log.info('...');
this.logger.info('...');
```

### 日志归属自己写

写入端由运行时装配，插件只需写内容 —— 归属（哪个插件、哪个模块）是内容的一部分，自己加前缀：

```js
const log = (msg) => logger.info(`[checkin] ${msg}`);
```

### 输出约定

- `info` / `warn` / `error` 会出现在控制台与日志文件；
- `debug` 只在开启调试级别时输出，适合排查细节；
- 第二参数传对象会被格式化展开，适合附带上下文；
- **不要打印凭据**（cookie、token、stoken）。需要排查时只打长度或前几位。

```js
// 错误
logger.error(`cookie: ${cookie}`);

// 正确
logger.debug(`cookie 长度 ${cookie.length}`);
```

## 其它工具

```js
import { newId, withTimeout, messageOf, truncate, nowSeconds, Semaphore } from 'xiaobot/sdk';
```

| 工具 | 说明 |
| --- | --- |
| `newId()` | 生成唯一 ID |
| `withTimeout(promise, ms)` | 超时包装 |
| `messageOf(error)` | 从任意值取错误信息 |
| `truncate(text, max)` | 截断文本 |
| `nowSeconds()` | 当前秒级时间戳 |
| `Semaphore` | 并发限流器 |
