import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { ConfigError } from '../../shared/errors.js';
import { DEFAULTS_DIR, CONFIG_DIR } from '../../shared/paths.js';
import { backfillDefaults } from './backfill.js';
import { copyMissingConfigFiles } from './files.js';
import { loadConfig } from './reader.js';
import { CONFIG_MODULES } from './modules.js';

/**
 * 读盘降级方案（按优先级从高到低）
 *
 * 第一套是正常路径：**默认层打底、用户层逐字段覆盖**。不能只读用户层 ——
 * `config/` 只是启动时按需复制的快照，后续版本新增的默认字段（如适配器 yaml 的
 * `message_max_chars`）它不会有，单独读就会整份校验失败、连带把用户的实例全丢掉。
 * 第二套是用户层写坏时的兜底；两套都不行则回退到代码内置默认值（见 `loadConfig`）。
 *
 * 导出只为了测试能断言层组合本身：这里错了不会报错，只会静默少一层。
 */
export const CONFIG_PLANS = Object.freeze([
    [{ dir: DEFAULTS_DIR, slot: 'defaults' }, { dir: CONFIG_DIR, slot: 'user' }],
    [{ dir: DEFAULTS_DIR, slot: 'defaults' }],
]);

/**
 * 配置
 *
 * 只做目录初始化与读盘编排：启动时补齐用户层（`config/`），
 * 正常以 `resources/config/` 打底、`config/` 覆盖，出错时只用 `resources/config/`，
 * 再交给 `schema.js` 校验与归一。
 *
 * 单例：进程内只读一次盘，`load()` 之后都走缓存。
 * 每个模块一个文件（`kernel.yaml` / `accounts.yaml` / `plugin.yaml`）；
 * 适配器默认值在 `adapters/<type>.yaml`，实例与账号统一在 `accounts.yaml`。
 * 合并规则：对象深合并、列表整体替换。
 */
export class Config {
    /** @type {Record<string, string | undefined>} */
    #env;
    /** @type {any} */
    #value = null;
    /** @type {string[]} 加载过程中的降级原因，由主流程在日志就绪后输出 */
    #warnings = [];
    /** @type {string[]} 本次补齐过默认字段的文件（相对配置目录） */
    #backfilled = [];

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
     * 2. 默认层打底 + 用户层逐字段覆盖 → 校验通过 → 采用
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
        await this.#backfill();

        const { value, warnings } = await loadConfig(CONFIG_PLANS, { env: this.#env });

        this.#warnings.push(...warnings);
        this.#value = value;
        return this.#value;
    }

    /**
     * 把默认层新增的顶层字段补写到用户层文件末尾
     *
     * 读盘本来就会用默认层打底（缺字段不会报错），这一步只是让用户能看见新字段。
     * 只追加、不改已有行；失败不影响启动。
     */
    async #backfill() {
        /** @type {string[]} 形如 `adapters/onebot11.yaml` */
        const updated = [];

        // 列表模块（accounts.yaml）没有「顶层键」可言，整体替换，不参与补齐
        for (const spec of CONFIG_MODULES) {
            if (spec.kind !== 'object') continue;
            const name = `${spec.name}.yaml`;
            if (await this.#backfillFile(name)) updated.push(name);
        }

        // 适配器默认值是按类型分文件的，逐个试
        const adapters = await readdir(path.join(DEFAULTS_DIR, 'adapters')).catch(() => []);
        for (const file of adapters) {
            if (!file.endsWith('.yaml')) continue;
            if (await this.#backfillFile(`adapters/${file}`)) updated.push(`adapters/${file}`);
        }

        this.#backfilled = updated;
    }

    /**
     * 补齐单个用户层文件，返回是否真的写了盘
     * @param {string} relative 相对配置目录的路径（用 / 分隔）
     */
    async #backfillFile(relative) {
        const parts = relative.split('/');
        const target = path.join(CONFIG_DIR, ...parts);
        const source = path.join(DEFAULTS_DIR, ...parts);
        const keys = await backfillDefaults(target, source);
        return keys.length > 0;
    }

    /** 是否已加载 */
    get loaded() {
        return this.#value !== null;
    }

    /** 加载过程中的降级原因（空数组表示配置正常） */
    get warnings() {
        return [...this.#warnings];
    }

    /** 本次补齐过默认字段的文件（相对配置目录；空数组表示无需补齐） */
    get backfilled() {
        return [...this.#backfilled];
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

    /** 插件开关：`{ plugins, dirs }` */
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
