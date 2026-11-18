> Current version: v2.0.0  
> Source: `src/core/config/config.js`, `src/core/config/reader.js`, `src/core/config/files.js`, `src/core/config/schema.js`

# 配置模块

## 职责

配置模块把 `resources/config/` 和运行时 `config/` 组织成可消费的配置对象。启动时只补齐缺失文件，不覆盖用户文件；正常读取 `config/`，解析或校验失败时切换到资源目录默认配置。

## 文件与结果

- 模块文件：`kernel.yaml`、`accounts.yaml`、`plugin.yaml`。
- 适配器默认：`adapters/<type>.yaml`。
- 归一结果：`kernel`、`instances`、扁平 `accounts`、`plugin`、`sources`。
- 对象使用深合并；列表模块整体替换。
- 环境变量支持 `${NAME}` 与 `${NAME:-fallback}`。

## 加载流程

1. `copyMissingConfigFiles(DEFAULTS_DIR, CONFIG_DIR)` 递归创建目录并用排他复制补齐文件。
2. `loadConfig()` 先执行用户目录方案，读取、解析、环境变量替换、`validate()`、`normalize()`。
3. 用户方案失败时，整份切换到默认目录，不混用出错用户层。
4. 默认层也失败时使用 `normalize({})`，并通过 `warnings` 交给启动日志输出。

## 关键校验

- YAML 根节点类型必须符合模块定义。
- `accounts` 经过 `expand()` 校验实例类型、账号身份、重复 id/self 和 owner。
- 适配器默认文件不能出现 `type`、`name`、`accounts`、`enabled` 等实例字段。
- 插件策略只支持 `enabled`（布尔值），其余字段会报错。

```mermaid
flowchart TD
    A["config.load"] --> B["递归补齐 config/ 缺失文件"]
    B --> C["读取 config/"]
    C --> D["YAML 解析与根节点检查"]
    D --> E["环境变量替换"]
    E --> F["validate：账号、适配器、插件策略"]
    F --> G["normalize：kernel、instances、accounts、plugin"]
    G --> H["返回配置与 sources"]
    C -. 解析或校验失败 .-> I["读取 resources/config/ 默认层"]
    I --> J{"默认层有效?"}
    J -->|是| G
    J -->|否| K["内置默认值 normalize({})"]
```

