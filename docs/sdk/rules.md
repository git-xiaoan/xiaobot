# 规则与分发

## 规则声明

插件类用 `rule`，功能模块用 `rules`，字段相同：

```js
super({
    rule: [{ reg: '^#hello$', fnc: 'hello' }],
});
```

```js
// apps/echo.js
export default {
    rules: [{ reg: '^/echo\\s*(?<text>[\\s\\S]*)$', fnc: 'echo' }],
    async echo(e) { await e.reply(e.args.text); },
};
```

| 字段 | 说明 |
| --- | --- |
| `reg` | 字符串或 `RegExp` |
| `fnc` | **方法名**（推荐）或函数 |
| `event` | 覆盖本条的默认事件过滤器 |
| `priority` | 覆盖本条的默认优先级 |

`fnc` 写方法名时，装配期会校验该方法确实存在，拼错立刻报错；写函数也能用（会被
`bind` 到插件实例），但方法名更利于排查，也能让「导出函数 vs 模块方法」的归属一眼看清。

### 正则捕获

```js
{ reg: '^#签到注册\\s*(?<ltuid>\\d+)$', fnc: 'register' }
```

处理器里：

```js
e.match      // 完整匹配数组
e.args.ltuid // 命名捕获组
e.matched    // 整段匹配文本
```

## 事件过滤器

规则的 `event`（以及 `super({ event })`）只能是字符串或字符串数组：

```js
'message'                          // type 或 detail_type
'message.group'                    // type + detail_type
'message.group.normal'             // normal 不严格比较 sub_type
['message', 'notice']              // 逻辑或
```

匹配在**内核侧**完成（命中后才唤醒插件线程），所以必须是可跨线程传输的值；写函数或对象会在装载时报错。更细的条件用 `reg` 或写在处理器里。

## 执行顺序与传递

所有插件的所有规则 + 内核指令共用一张全局触发表，不在插件内部排序：

1. 按 `priority` 升序（数值越小越先）；
2. 同 `priority` 按插件 ID 字典序，再按声明顺序 —— 与加载先后无关，结果可复现；
3. 命中后下发给插件执行，**等它返回**再决定怎么走；
4. 处理器返回 `true` = 允许继续（后面优先级更低的插件也能收到）；返回其它任何值（含不返回）= 到此为止；超时与抛错同样按停止处理。

```js
// 图库：只在自己认识的目录名上停下
async send(e) {
    if (!this.knows(e.msg)) return true;   // 不是我的 → 继续交给后面
    await e.reply(...);                     // 是我的
    return false;                           // → 不再传递
}

// 指令：命中即独占，不写返回值即可
async showSettings(e) { await e.reply(...); }
```

## 优先级建议

| 场景 | 建议值 |
| --- | --- |
| 通用文本指令（`#帮助`、`#状态`） | 50~100 |
| 插件主功能指令 | 5000（默认） |
| 兜底/闲聊类（对话、图库） | 9000+ |

数字只是相对顺序。插件之间不要依赖对方的 `priority`，按「越通用越靠前、越兜底越靠后」自定即可。

## 执行超时

规则处理器有执行时长上限（约 120 秒）。**需要长时间运行的动作必须在后台执行、立即返回**：

```js
async login(e) {
    await e.reply('开始登录，请稍候…');
    // 轮询等流程放后台，不要 await
    void this.pollLogin(e).catch((err) => this.log.error(`登录失败: ${err.message}`));
}
```

违反这一点的典型表现是「指令没反应，日志里出现超时」。
