# xiaobot

## 1. 项目简介

xiaobot 是一个以 **OneBot v12** 为内部协议的聊天机器人框架。

项目通过适配器连接不同平台，将平台事件统一转换为 OneBot v12 事件，再交给插件处理；插件产生的动作也会经过适配器转换后发送回平台。

```text
外部平台 -> 适配器 -> OneBot v12 内核 -> 插件
外部平台 <- 适配器 <- OneBot v12 动作 <- 插件
```

内置适配器包括 Mock、OneBot 11、OneBot 12、Telegram、Discord 和 QQ 频道。

## 2. 快速开始

### 克隆与安装

```bash
git clone https://gitcode.com/xiao-an/xiaobot.git xiaobot
cd xiaobot
pnpm install
```

项目要求 Node.js `>=22.22.0`。安装依赖后会自动建立插件使用的 SDK 链接。

### 运行

前台启动：

```bash
pnpm run app
```

也可以使用：

```bash
node .
```

默认启用 Mock 适配器，不需要平台账号。启动后在终端输入文字即可模拟用户消息。

### 常用命令

| 命令 | 说明 |
| --- | --- |
| `pnpm run app` | 前台启动（等同于 `node .`） |
| `pnpm run start` | 使用 PM2 后台启动 |
| `pnpm run stop` | 停止 PM2 进程 |
| `pnpm run restart` | 重启 PM2 进程 |
| `pnpm run status` | 查看 PM2 状态 |
| `pnpm run log` | 查看 PM2 日志 |

> 全部脚本都要带 `run`。`pnpm restart` / `pnpm stop` / `pnpm start` 这类写法会命中 pnpm 的内置命令：`restart` 在无同名脚本时会依次执行 `stop`、`restart`、`start` 三件事，`start` / `stop` 的语义也不由本仓库决定。

> 前台运行（`pnpm run app` / `node .`）时，`/update` 只拉取代码并提示手动重启；自动重启只发生在 PM2 后台运行（`pnpm run start`）下，重启后进程仍由 pm2 托管，`pnpm run log` 照常显示新进程日志。

## 3. 内置指令

全部指令以 `/` 开头，仅限收到该消息的账号的主人使用。`/help` 的输出直接取自各指令模块，新增指令不会漏。

> Mock 控制台的 `/help` 显示的是**控制台指令**，控制台指令优先于同名插件命令。要测内核指令，得把它当消息发出去：`/say /help`、`/say /status`。

| 指令 | 说明 |
| --- | --- |
| `/help` | 显示全部可用指令 |
| `/status` | 查看系统与框架运行状态 |
| `/restart` | 重启框架 |
| `/log` | 查看最新日志 |
| `/log <关键字>` | 在历史日志中检索包含该关键字的行 |
| `/update` | 拉取框架更新；pm2 下自动重启，前台运行只提示手动重启 |
| `/update -f` | 本地改动先备份到 stash，再强制拉取（是否重启同上） |
| `/plugin` | 列出全部插件（等同 `/plugin list`） |
| `/plugin list` | 列出全部插件 |
| `/plugin info <name>` | 单个插件详情 |
| `/plugin enable <name>` | 启用 |
| `/plugin disable <name>` | 禁用（释放线程） |
| `/plugin pause <name>` | 暂停（保留内存状态） |
| `/plugin resume <name>` | 恢复 |
| `/plugin restart <name>` | 重载（蓝绿切换，代次 +1） |
| `/plugin update <name\|all>` | 拉取插件更新，有变化则重载 |
| `/plugin update <name\|all> -f` | 本地改动先备份到 stash，再强制拉取 |

`<name>` 是插件目录名（如 `aichat-plugin`），`/plugin list` 可以看到。强制更新的 `-f` 也可写作 `-force`、`--force`，备份可用 `git stash list` 查看。

## 4. 插件开发

### Mock 模拟适配器

Mock 适配器用于本地开发，不需要真实平台凭据：

```text
直接输入文字       模拟收到消息
/echo hello        作为普通消息交给插件
/cd group 10001   切换到群聊
/at 20002 hello   模拟 @ 用户
/ev notice ...    模拟通知事件
/help              查看 Mock 控制台帮助
```

### SDK

插件通过稳定入口导入 SDK：

```js
import { Plugin, seg } from 'xiaobot/sdk';
```

常用能力包括：

- `Plugin`：定义插件、规则和生命周期；
- `Event`：读取消息、发送回复、获取会话信息；
- `seg`：构造 OneBot v12 消息段；
- `ctx`：使用存储、定时任务、跨插件服务等能力。

完整说明见 [docs/sdk/README.md](docs/sdk/README.md)。

### 插件模板

最小插件结构：

```text
plugins/hello/
├── package.json
└── index.js
```

`package.json`：

```json
{
    "name": "hello",
    "version": "1.0.0",
    "type": "module",
    "main": "index.js"
}
```

`index.js`：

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

    async hello(event) {
        await event.reply('你好，我是机器人');
    }
}
```

复杂插件可以把功能拆成多个 `apps/*.js` 模块，在插件入口通过 `apps` 引入。可参考 [plugins/example/index.js](plugins/example/index.js) 和 [docs/sdk/README.md](docs/sdk/README.md)。
