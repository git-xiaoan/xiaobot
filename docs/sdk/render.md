# 渲染模块（`this.render`）

渲染引擎是 `@pixel.js/shotium`：裁掉 V8 的 Chromium 内核（Blink 布局 + Skia 光栅化 + 字体与图片解码 + 网络栈），以 Node-API 运行。

## 架构：引擎在主进程，插件借用

**引擎由框架主进程唯一持有**，插件通过 RPC 借用。

理由是 Blink 每进程只能初始化一次，而插件线程共享同一进程 —— 引擎放在插件线程里，第二个插件、以及插件重载后就再也启动不了。跨线程只传「临时文件地址 → 图片字节」，模板编译仍在插件线程本地完成。

- **不需要系统安装 Chrome / Chromium / Edge**，平台二进制随 npm 可选依赖自动安装；
- 没有浏览器进程、没有 CDP 往返，引擎出图单张几毫秒（插件侧另有跨线程往返）；
- **模板里的 `<script>` 不会执行**：只能渲染服务端已填好数据的静态 HTML（数据用模板语法在 Node 侧展开）；
- 渲染不可用不会阻止插件启动。

## 用法

```js
// 模板：插件包 resources/ 下
const png = await this.render.template('html/help', { title: '帮助' });

// 模板 → HTML 文本（不出图）
const html = await this.render.markup('html/help', { title: '帮助' });

// 直接渲染 HTML 字符串
const image = await this.render.html('<h1>hello</h1>');

// 渲染本地 HTML 文件
const shot = await this.render.file('C:/path/to/page.html');
```

| 方法 | 入参 | 返回 |
| --- | --- | --- |
| `template(name, data?, options?)` | `resources/` 下的模板名，省略 `.html` | `Promise<Buffer>` |
| `markup(name, data?)` | 同上 | `Promise<string>` |
| `html(source, options?)` | HTML 字符串 | `Promise<Buffer>` |
| `file(file, options?)` | 本地 HTML 绝对路径 | `Promise<Buffer>` |

发送图片时转成 base64 段：

```js
await e.reply(this.seg.image(`base64://${png.toString('base64')}`));
```

## 模板语法

`resources/` 下的模板是 art-template 子集，常用：

```html
{{if list.length}}
<ul>
    {{each list item}}
    <li>{{item.name}}</li>
    {{/each}}
</ul>
{{/if}}
```

变量默认 HTML 转义；需要原样输出时用 `{{@value}}`。

## 渲染参数

`html` / `file` 的第二个参数、`template` 的第三个参数：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `width` | `800` | 视口宽度（CSS 像素） |
| `deviceScaleFactor` | `2` | 像素密度，2 即二倍图 |
| `type` | `'png'` | `'png'` 或 `'jpeg'` |
| `quality` | `90` | jpeg 质量 1-100 |
| `timeout` | `20000` | 页面加载超时（毫秒） |
| `baseUrl` | `null` | 相对资源根目录 |

要点：

- 截图总是**整页**，按实际内容高度出图，短内容不会留一块背景；
- `baseUrl` 只对 `html` / `template` 生效；`file` 按文件所在目录解析相对资源；
- 渲染引擎只有一个，多插件同时出图会排队，超时上限 120 秒。

## 错误处理

渲染是唯一可能因环境问题失败的 SDK 能力，**应当总是包 try/catch 并准备文本降级**：

```js
let img = null;
try {
    img = await this.render.template('html/help', data);
} catch (err) {
    this.log.error(`渲染失败: ${err.message}`);
}

if (img) {
    await e.reply(this.seg.image(`base64://${img.toString('base64')}`));
} else {
    await e.reply('【帮助】\n…纯文本内容…');
}
```

若抛错提示找不到二进制，检查本平台的可选依赖是否装上（`@pixel.js/shotium-<平台>-<架构>`）。

## 资源组织

推荐每个页面一个目录，模板与静态资源放在一起：

```text
plugins/checkin-plugin/
└── resources/
    ├── checkin-help/checkin-help.html
    ├── checkin-list/checkin-list.html
    └── checkin-games/checkin-games.html
```

`render.template('checkin-help/checkin-help', data)` 即指向 `resources/checkin-help/checkin-help.html`。
