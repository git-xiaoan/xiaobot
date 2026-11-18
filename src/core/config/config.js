import { ConfigError } from '../../shared/errors.js';
import { DEFAULTS_DIR, CONFIG_DIR } from '../../shared/paths.js';
import { copyMissingConfigFiles } from './files.js';
import { loadConfig } from './reader.js';

/**
 * 配置
 *
 * 本文件只做配置目录初始化与读盘编排：启动时补齐用户层（`config/`），
 * 正常只读取用户层，错误时切换到默认层（`resources/config/`），
 * 再调用 `schema.js` 的校验 / 归一。
 *
 * 单例：进程内只读一次盘，`load()` 之后的访问都走缓存。
 * 目录来自 `shared/paths.js` 的常量，配置对象里不含任何路径。
 *
 * 每个模块一个文件（见 `config/modules.js`）：`kernel.yaml` / `accounts.yaml` / `plugin.yaml`。
 *
 * 适配器配置分两层：
 * - `adapters/<type>.yaml`：某一类适配器的启动参数默认值，文件名即适配器类型
 * - `accounts.yaml`：实例 + 账号的唯一声明处，实例配置 = 类型默认值 ⊕ 实例写的字段
 *
 * 合并规则：对象深合并、列表整体替换。
 *
 * 归一后的形状：`kernel` / `instances` / `accounts` / `plugin` / `sources`。
 */
export class Config {
    /** @type {Record<string, string | undefined>} */
    #env;
    /** @type {any} */
    #value = null;
    /** @type {string[]} 加载过程中的降级原因，由主流程在日志就绪后输出 */
    #warnings = [];

    /**
     * @param {{ env?: Record<string, string | undefined> }} [options]
     *   `env` 只供测试注入（生产用 `process.env`）；目录不接受注入。
     */
    constructor(options = {}) {
        this.#env = options.env ?? process.env;
    }

    /**
     * 加载配置
     *
     * 一次性读盘，不会因为用户配置有误而阻止启动：
     * 1. 把默认配置中缺失的文件复制到用户层
     * 2. 只读取用户层 → 校验通过 → 采用
     * 3. 校验失败 → 回退到默认层，记录原因
     * 4. 默认层也失败 → 回退到代码内置默认值
     *
     * 降级原因放在 `warnings` 里，由主流程在日志就绪后打印。
     *
     * @returns {Promise<any>} 解析、校验、补全后的完整配置
     */
    async load() {
        if (this.#value) return this.#value;

        await copyMissingConfigFiles(DEFAULTS_DIR, CONFIG_DIR);

        const { value, warnings } = await loadConfig(
            [
                // 正常路径：只读取用户层（启动时已补齐默认文件）
                [{ dir: CONFIG_DIR, slot: 'user' }],
                // 用户配置坏了：只用随代码分发的默认层
                [{ dir: DEFAULTS_DIR, slot: 'defaults' }],
            ],
            { env: this.#env }
        );

        this.#warnings.push(...warnings);
        this.#value = value;
        return this.#value;
    }

    /** 是否已加载 */
    get loaded() {
        return this.#value !== null;
    }

    /** 加载过程中的降级原因（空数组表示配置正常） */
    get warnings() {
        return [...this.#warnings];
    }

    /** 完整配置；未加载时抛错 */
    get value() {
        if (!this.#value) throw new ConfigError('配置尚未加载，请先调用 config.load()');
        return this.#value;
    }

    // ── 分节访问 ──────────────────────────────────────────────

    get kernel() {
        return this.value.kernel;
    }

    get accounts() {
        return this.value.accounts;
    }

    /** 插件管理策略：`{ defaults, plugins, dirs }` */
    get plugin() {
        return this.value.plugin;
    }

    /** 适配器实例：`name → 完整实例配置`（类型默认值 ⊕ accounts.yaml 里写的字段） */
    get instances() {
        return this.value.instances;
    }

    /** 各配置项的实际来源文件，用于「改了没生效」排查 */
    get sources() {
        return this.value.sources;
    }
}

/** 进程内唯一的配置实例 */
export const config = new Config();
