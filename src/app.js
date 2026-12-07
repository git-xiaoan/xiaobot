import path from 'node:path';
import { AccountManager } from './core/account/manager.js';
import { AccountActivation } from './core/account/activation.js';
import { messageOf } from './shared/util.js';
import { ActionDispatcher } from './action/dispatcher.js';
import { registerBuiltinActions } from './action/builtin.js';
import { registerPluginActions } from './action/plugin.js';
import { CommandRegistry } from './command/registry.js';
import { registerKernelCommands } from './command/kernel.js';
import { EventBus } from './event/bus.js';
import { createStorage } from './shared/storage/index.js';
import { PluginManager } from './core/plugin/manager.js';
import { RenderService } from './core/render/index.js';
import { createAdapterContext } from './core/adapter/context.js';
import { VERSION } from './shared/version.js';
import { logger } from './shared/logger/logger.js';
import { CONFIG_DIR } from './shared/paths.js';

/**
 * 账号校验的延迟时间（毫秒）
 *
 * 各实现的自身发现都在连接建立后异步完成（`get_login_info` / `get_status` / `getMe` / `READY`），
 * 需等一小段再核。
 */
const ACCOUNT_AUDIT_DELAY = 10_000;

/**
 * 应用
 *
 * 唯一知道所有模块的地方：跨模块引用都由这里注入，模块之间互不感知。
 * 构造只搭骨架不连网，`start()` 启动，`stop()` 逆序停止。
 */
export class App {
    /** 内核维护定时器（限流器清理、内存采样） */
    #housekeeping = null;

    /**
     * @param {{ config: any, registry: import('./core/adapter/registry.js').AdapterRegistry,
     *   storageFactory?: typeof createStorage, logger?: typeof logger, pluginsDirs?: string[] }} options
     */
    constructor({
        config,
        registry,
        storageFactory = createStorage,
        logger: appLogger = logger,
        pluginsDirs = config.plugin?.dirs ?? [],
    }) {
        this.config = config;
        this.registry = registry;
        this.version = VERSION;
        this.logger = appLogger;

        this.storage = storageFactory({ namespace: 'kernel' }); // 键值存储根

        this.accounts = new AccountManager(); // 账号表
        // 渲染引擎：每进程只能有一个 Blink，必须由主进程唯一持有
        this.render = new RenderService();
        this.eventBus = new EventBus({
            dedupe: config.kernel?.dedupe, // 事件去重窗口
            concurrency: config.kernel?.concurrency?.event, // 同时处理的消息数上限
            handlerTimeout: config.kernel?.handlerTimeout, // 分发回调超时
        });

        /** @type {Map<string, any>} 适配器实例，由 `#loadAdapters` 在装配阶段填入 */
        this.adapters = new Map();

        // 账号上线与校验：策略在 activation.js，在正确时机调用是 App 的责任
        this.activation = new AccountActivation({
            accounts: this.accounts,
            adapters: this.adapters,
            declared: config.accounts ?? [],
            auditDelay: ACCOUNT_AUDIT_DELAY,
        });

        // 动作出口：v12 动作 → 账号 → 适配器
        this.dispatcher = new ActionDispatcher({
            accounts: this.accounts,
            adapters: this.adapters,
            timeoutMs: config.kernel?.actionTimeout,
            concurrency: config.kernel?.concurrency?.action, // 同时在飞的动作上限
            cacheConfig: config.kernel?.cache, // 出站媒体落盘，与入站共用同一份配置
        });
        // `() => this` 而非 `this`：构造未结束，延迟取值；兼解 App ↔ dispatcher 循环依赖
        registerBuiltinActions(this.dispatcher, () => this);
        registerPluginActions(this.dispatcher, () => this);

        // 内核指令：聊天里敲 `/plugin restart example`，只认主人账号
        this.commands = new CommandRegistry();
        registerKernelCommands(this.commands, () => this);

        // 插件系统，依赖上面全部：事件、动作
        this.plugins = new PluginManager({
            dirs: pluginsDirs,
            eventBus: this.eventBus,
            dispatcher: this.dispatcher,
            accounts: this.accounts,
            render: this.render,
            triggerTimeoutMs: config.kernel?.handlerTimeout, // 插件规则执行超时
            policy: config.plugin, // 单个插件的停用开关（config/plugin.yaml）
        });
    }

    /** 受支持的动作并集，供 get_supported_actions 使用 */
    supportedActions() {
        const actions = new Set(this.dispatcher.list()); // 内核元动作
        for (const adapter of this.adapters.values()) {
            for (const action of adapter.capabilities.actions) {
                actions.add(action); // 适配器声明的能力
            }
        }
        return [...actions].sort();
    }

    /**
     * 启动
     *
     * 三个阶段：
     *
     * 1. **框架装载**：配置 → 账号 → 适配器实例 → 内核指令 → 内核定时维护
     * 2. **适配器通电**：连接 → 账号上线 → 「启动完毕 / 装配完毕」
     * 3. **插件**：import 模块（`已加载插件 X`）→ setup + onStart（`X 已初始化完毕`）
     *
     * App 是一次性的：启动失败或 `stop()` 之后都应新建实例。
     */
    async start() {
        try {
            await this.#startInternal();
            return this;
        } catch (error) {
            await this.#cleanupRuntime();
            throw error;
        }
    }

    async #startInternal() {
        // ── 阶段一：框架装载 ────────────────────────────────
        this.logger.info(`================ xiaobot v${this.version} ================`);
        this.#logConfig();

        this.#registerAccounts(); // 配置里的账号 → AccountManager（纯内存）
        await this.#loadAdapters(); // 创建 + 校验，不建立连接

        // 内核指令登记进全局触发表（与插件规则同一条分发路径）
        this.commands.mount(this.plugins.triggers, { getApp: () => this });
        if (!this.accounts.list().some((account) => account.owners.length)) {
            this.logger.warn('没有账号配置 owner，内核指令（/plugin …）对所有人不可用');
        }
        this.#startHousekeeping();

        this.logger.debug('存储：内存实现（进程重启后丢失）');

        // ── 阶段二：适配器通电 ──────────────────────────────
        await this.#connectAdapters(); // 建立连接，逐个报「已连接」
        await this.activation.activate(); // 账号绑定连接并标在线

        this.logger.info(`启动完毕：${this.adapters.size} 个适配器实例、${this.accounts.list().length} 个账号`);
        this.logger.info(`================ xiaobot v${this.version} ================`);

        // ── 阶段三：插件 ────────────────────────────────────
        await this.plugins.discover(); // import 插件模块，算出依赖图
        await this.plugins.startEnabled(); // setup + onStart

        const online = this.accounts.list().filter((account) => account.online).length;
        this.logger.debug(`全部就绪：${online}/${this.accounts.list().length} 个账号在线`);
    }

    /** 配置加载结果：用户层文件数 + 默认层回退 + 告警 */
    #logConfig() {
        const sources = this.config?.sources ?? {};
        const userFiles = Array.isArray(sources.userFiles) ? sources.userFiles : [];

        // info 只报数量；完整路径走 debug
        this.logger.info(
            userFiles.length ? `配置已加载完毕：用户层 ${userFiles.length} 个文件` : '配置已加载完毕：全部使用默认配置'
        );
        if (userFiles.length) {
            const relative = userFiles.map((file) => path.relative(CONFIG_DIR, file).split(path.sep).join('/'));
            this.logger.debug(`用户层文件：${relative.join(', ')}`);
        }

        for (const file of sources.unknownModules ?? []) {
            this.logger.warn(`未识别的模块文件 ${file}（疑似拼写错误，已忽略）`);
        }
        for (const warning of this.config?.warnings ?? []) {
            this.logger.warn(warning);
        }
    }

    /**
     * 停止
     *
     * `start` 的逆序：先停业务，最后断外部连接。
     */
    async stop() {
        this.logger.info('正在停止…');

        await this.#cleanupRuntime();
        this.logger.info('已停止');
    }

    /** 清理启动中或运行中的资源；可安全重复调用。 */
    async #cleanupRuntime() {
        await this.plugins.shutdown();
        // 插件已停，引擎没人会再用
        await this.render.close();
        clearInterval(this.#housekeeping);
        this.#housekeeping = null;

        for (const [id, adapter] of [...this.adapters.entries()].reverse()) {
            try {
                await adapter.stop();
            } catch (error) {
                this.logger.warn(`${id} 断开失败: ${messageOf(error)}`);
            }
        }
        this.adapters.clear();
        this.accounts.dispose();
        this.eventBus.dispose();
    }

    // ── 内部装配 ────────────────────────────────────────────

    #registerAccounts() {
        for (const descriptor of this.config.accounts ?? []) {
            this.accounts.register({
                id: descriptor.id,
                self: descriptor.self, // { platform, user_id }，全局唯一路由键
                adapterId: descriptor.adapterId, // 适配器实例名（accounts.yaml 的 name）
                features: descriptor.features ?? {},
                limits: descriptor.limits ?? {}, // qps / min_interval
                owner: descriptor.owner ?? [], // 本账号的主人：能对它触发内核指令
            });
        }
    }

    /**
     * 加载适配器：实例化 + 参数校验，不建立连接
     *
     * 配置有问题就跳过该实例，其它实例照常启动。
     */
    async #loadAdapters() {
        for (const [name, options] of Object.entries(this.config.instances ?? {})) {
            let adapter;
            try {
                adapter = this.registry.create(options.type, {
                    id: name,
                    config: options, // 类型默认值 ⊕ accounts.yaml 里该实例写的字段
                    context: createAdapterContext({
                        adapterId: name,
                        storage: this.storage,
                        accounts: this.accounts,
                        adapters: this.adapters,
                        eventBus: this.eventBus,
                        discoverAccount: (self) => this.activation.discover(name, self),
                    }),
                    cacheConfig: this.config.kernel?.cache, // 适配器自己落盘，共用同一份容量配置
                });
            } catch (error) {
                this.logger.error(`${name} 创建失败: ${messageOf(error)}`);
                continue;
            }

            const problem = this.#adapterProblem(name, adapter, options);
            if (problem) {
                this.logger.error(problem);
                continue;
            }

            // 纯入站适配器可以没有动作，但漏声明会导致运行期全部 10002，启动时提示一句
            if (!adapter.capabilities.actions.size) {
                this.logger.warn(`${name}（${options.type}）未声明任何动作，出站动作都会返回 10002`);
            }

            this.adapters.set(name, adapter);
        }

        const failed = [];
        for (const [id, adapter] of this.adapters) {
            try {
                await adapter.init();
            } catch (error) {
                failed.push(id);
                this.logger.error(`${id} 初始化失败: ${messageOf(error)}`);
            }
        }
        for (const id of failed) {
            this.adapters.delete(id);
        }

        if (!this.adapters.size) {
            this.logger.warn('没有可用的适配器实例');
            return;
        }
        // 一个实例一行：名称 + 类型名
        for (const [name, adapter] of this.adapters) {
            this.logger.info(`已加载适配器实例 ${name} [${adapter.label}]`);
        }
    }

    /**
     * 装配期校验
     *
     * 配置写错当场暴露，不留到连接时。
     * @param {string} name 实例名
     * @param {any} adapter
     * @param {Record<string, any>} options 该实例的完整配置
     * @returns {string | null} 错误描述，null 表示通过
     */
    #adapterProblem(name, adapter, options) {
        const caps = adapter.capabilities;

        // 没声明 transports 说明适配器忘了调 setCapabilities
        if (!caps.transports.length) {
            return `${name}（${options.type}）没有声明任何 transport：适配器实现需要调用 setCapabilities`;
        }

        const transport = options.transport;
        if (typeof transport === 'string' && !caps.supportsTransport(transport)) {
            return `${name} 不支持 transport=${transport}（已声明：${caps.transports.join(' / ')}）`;
        }

        if (!caps.multiplex) {
            const bound = (this.config.accounts ?? []).filter((account) => account.adapterId === name);
            if (bound.length > 1) {
                return (
                    `${name}（${options.type}）不支持多账号复用，却绑定了 ${bound.length} 个账号：` +
                    `${bound.map((account) => account.id).join(', ')}；请拆成多个实例`
                );
            }
        }

        return null;
    }

    /** 建立连接：逐个 start，成功的当场报「已连接」 */
    async #connectAdapters() {
        for (const [id, adapter] of [...this.adapters]) {
            this.logger.debug(`${id} 正在连接…`);
            try {
                await adapter.start();
            } catch (error) {
                // 连接失败已在适配器内部消化（保留实例等重连）；能抛到这里的是启动/配置错误
                this.logger.error(`适配器 ${id} 启动失败: ${messageOf(error)}`);
                await adapter.stop().catch(() => {});
                this.adapters.delete(id);
                continue;
            }

            // 端点与传输方式合成一行
            const endpoint = adapter.endpoint;
            const transport = adapter.transportKind;
            const detail = [endpoint, transport ? `[${transport}]` : ''].filter(Boolean).join(' ');
            if (adapter.connected) {
                this.logger.info(`适配器 ${id} 已连接${detail ? ` ${detail}` : ''}`);
                // 连接确认后的钩子（如开控制台）；未连通时跳过，等重连
                try {
                    await adapter.onConnected?.();
                } catch (error) {
                    this.logger.warn(`${id} 连接后处理失败: ${messageOf(error)}`);
                }
            } else {
                // start() 不因首次连接失败而抛错：实例保留，等传输层重连
                this.logger.warn(`适配器 ${id} 暂未连通，已转入后台重连${detail ? ` ${detail}` : ''}`);
            }
        }
    }

    /** 每分钟清理限流器，并采样内存占用 */
    #startHousekeeping() {
        this.#housekeeping = setInterval(() => {
            for (const account of this.accounts.list()) {
                account.limiter.prune();
            }
            const rssMb = Math.round(process.memoryUsage().rss / 1048576);
            this.logger.debug(`RSS ${rssMb} MB`);
        }, 60_000);
    }
}
