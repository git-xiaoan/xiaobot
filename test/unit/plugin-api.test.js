import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { makePluginTempDir } from '../helpers/temp-dir.js';
import { createMatcher } from '../../src/event/filter.js';
import { PluginConfig } from '../../sdk/runtime/configs.js';
import { PluginManager } from '../../src/core/plugin/manager.js';
import { pluginIdOf, validatePluginId } from '../../src/core/plugin/manifest.js';
import { EventBus } from '../../src/event/bus.js';
import { AccountManager } from '../../src/core/account/manager.js';
import { AccountStatus } from '../../src/core/account/status.js';
import { CONFIG_DIR } from '../../src/shared/paths.js';
import { removePluginData, removePluginStorage, readPluginStorage } from '../helpers/plugin-data.js';
import { waitFor } from '../helpers/adapter-harness.js';

/** 本轮创建的临时目录，文件结束时统一清理 */
const tempDirs = [];

test.after(async () => {
    for (const dir of tempDirs) {
        await rm(dir, { recursive: true, force: true });
    }
    // 插件数据目录是硬编码常量，测试用唯一 ID 隔离，跑完自己删
    await removePluginData('api-fixture');
});

async function tempDir(prefix) {
    const dir = await makePluginTempDir(prefix); // 插件包需解析 xiaobot/sdk
    tempDirs.push(dir);
    return dir;
}

function messageEvent(text, id = 'e1') {
    return {
        id,
        time: Date.now() / 1000,
        type: 'message',
        detail_type: 'private',
        sub_type: '',
        self: { platform: 'mock', user_id: '10000' },
        message_id: `m-${id}`,
        message: [{ type: 'text', data: { text } }],
        alt_message: text,
        user_id: '20002',
    };
}

function noticeEvent(detailType, id = 'n1') {
    return {
        id,
        time: Date.now() / 1000,
        type: 'notice',
        detail_type: detailType,
        sub_type: '',
        self: { platform: 'mock', user_id: '10000' },
        group_id: '10001',
        user_id: '20002',
    };
}

/** 建一个插件环境，返回管理器与动作记录 */
async function makeManager(source, { packageJson, policy } = {}) {
    const dir = await tempDir('plugin-api-');
    const pluginDir = path.join(dir, 'api-fixture');
    await mkdir(path.join(pluginDir, 'src'), { recursive: true });

    await writeFile(
        path.join(pluginDir, 'package.json'),
        JSON.stringify(
            packageJson ?? {
                name: 'api-fixture',
                version: '1.0.0',
                description: '测试插件',
                type: 'module',
                main: 'src/index.js',
            }
        )
    );
    await writeFile(path.join(pluginDir, 'src/index.js'), source);

    /** @type {Array<any>} */
    const calls = [];
    const accounts = new AccountManager();
    accounts.register({ id: 'bot', self: { platform: 'mock', user_id: '10000' }, adapterId: 'a1' });
    accounts.setStatus('bot', AccountStatus.ONLINE);

    const eventBus = new EventBus();
    const manager = new PluginManager({
        dirs: [dir],
        logger: null,
        eventBus,
        dispatcher: {
            call: async (request) => {
                calls.push(request);
                return { status: 'ok', retcode: 0, data: { message_id: 'm1' }, message: '' };
            },
        },
        accounts,
        policy: policy ?? { defaults: { enabled: true }, plugins: {} },
        retry: { attempts: 0 },
    });

    return { dir, configDir: CONFIG_DIR, manager, eventBus, calls };
}

/** 回复文本：假 dispatcher 不做消息归一化，可能拿到字符串或消息段数组 */
function lastText(calls) {
    const message = calls.at(-1)?.params?.message;
    if (typeof message === 'string') return message;
    if (Array.isArray(message)) {
        return message.map((segment) => segment?.data?.text ?? '').join('');
    }
    return '';
}

/** 插件在独立线程里处理事件，回复需要等一会儿才到达 */
async function expectText(calls, expected) {
    await waitFor(() => lastText(calls) === expected, { timeout: 5000, message: `未收到回复: ${expected}` });
}

/** 等一小段时间，确认没有额外消息到达 */
const settle = (ms = 200) => new Promise((resolve) => setTimeout(resolve, ms));

// ── 事件过滤器 ──────────────────────────────────────────────

test('事件过滤器支持 message / message.group / message.group.normal', () => {
    const groupMessage = { type: 'message', detail_type: 'group', sub_type: '' };

    assert.equal(createMatcher('message')(groupMessage), true);
    assert.equal(createMatcher('message.group')(groupMessage), true);
    assert.equal(createMatcher('message.private')(groupMessage), false);
    // normal 视为通用子类型，不做严格比较
    assert.equal(createMatcher('message.group.normal')(groupMessage), true);
    assert.equal(createMatcher('notice.group_member_increase')(groupMessage), false);
});

test('事件过滤器省略时匹配全部事件', () => {
    const filter = createMatcher(null);
    assert.equal(filter({ type: 'meta' }), true);
    assert.equal(filter({ type: 'notice' }), true);
});

// ── 规则匹配 ────────────────────────────────────────────────

test('正则规则命中后可取捕获组与命名分组', async (t) => {
    const source = `
import { Plugin } from 'xiaobot/sdk';

export default class Fixture extends Plugin {
    constructor() {
        super({
            title: 'api-fixture',
            rule: [
                { reg: '^/echo\\\\s*([\\\\s\\\\S]*)$', fnc: 'echo' },
                { reg: '^/ban\\\\s+(?<who>\\\\S+)$', fnc: 'ban' },
            ],
        });
    }

    async echo(e) {
        await e.reply('回声:' + e.match[1]);
    }

    async ban(e) {
        await e.reply('封禁:' + e.args.who);
    }
}
`;
    const { manager, eventBus, calls } = await makeManager(source);
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.enable('api-fixture');

    await eventBus.publish(messageEvent('/echo 你好'));
    await expectText(calls, '回声:你好');

    await eventBus.publish(messageEvent('/ban 张三', 'e2'));
    await expectText(calls, '封禁:张三');
});

test('规则按 priority 升序执行，返回 true 终止后续', async (t) => {
    const source = `
import { Plugin } from 'xiaobot/sdk';

export default class Fixture extends Plugin {
    constructor() {
        super({
            title: 'api-fixture',
            rule: [
                { reg: '^#x$', fnc: 'late', priority: 9000 },
                { reg: '^#x$', fnc: 'early', priority: 100 },
            ],
        });
    }

    async early(e) {
        this.order = ['early'];
    }

    async late(e) {
        this.order.push('late');
        await e.reply(this.order.join('>'));
    }

    async onStart() {
        this.order = [];
    }
}
`;
    const { manager, eventBus, calls } = await makeManager(source);
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.enable('api-fixture');

    await eventBus.publish(messageEvent('#x'));
    await expectText(calls, 'early>late');
});

test('处理器返回 true 时后续规则不再执行', async (t) => {
    const source = `
import { Plugin } from 'xiaobot/sdk';

export default class Fixture extends Plugin {
    constructor() {
        super({
            title: 'api-fixture',
            rule: [
                { reg: '^#x$', fnc: 'first', priority: 100 },
                { reg: '^#x$', fnc: 'second', priority: 200 },
            ],
        });
    }

    async first() {
        return true;
    }

    async second(e) {
        await e.reply('不该执行');
    }
}
`;
    const { manager, eventBus, calls } = await makeManager(source);
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.enable('api-fixture');

    await eventBus.publish(messageEvent('#x'));
    await settle();
    assert.equal(calls.length, 0, '第二条规则不应执行');
});

test('多条规则只产生一个事件订阅者', async (t) => {
    const source = `
import { Plugin } from 'xiaobot/sdk';

export default class Fixture extends Plugin {
    constructor() {
        super({
            title: 'api-fixture',
            rule: [
                { reg: '^#a$', fnc: 'a' },
                { reg: '^#b$', fnc: 'b' },
                { reg: '^#c$', fnc: 'c' },
            ],
        });
    }

    async a() {}
    async b() {}
    async c() {}
}
`;
    const { manager, eventBus } = await makeManager(source);
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.enable('api-fixture');

    assert.equal(eventBus.size, 1, '三条规则应共用同一个订阅者');
});

test('规则可以绑定到非消息事件', async (t) => {
    const source = `
import { Plugin } from 'xiaobot/sdk';

export default class Fixture extends Plugin {
    constructor() {
        super({
            title: 'api-fixture',
            event: 'message',
            rule: [
                { reg: '^[\\s\\S]*$', fnc: 'onJoin', event: 'notice.group_member_increase' },
            ],
        });
    }

    async onJoin(e) {
        await e.reply('欢迎 ' + e.userId);
    }
}
`;
    const { manager, eventBus, calls } = await makeManager(source);
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.enable('api-fixture');

    await eventBus.publish(noticeEvent('group_member_increase'));
    await expectText(calls, '欢迎 20002');

    // 消息事件不该命中这条规则
    await eventBus.publish(messageEvent('#进群', 'e2'));
    await settle();
    assert.equal(calls.length, 1);
});

test('fnc 指向不存在的方法时启动失败并给出明确错误', async (t) => {
    const source = `
import { Plugin } from 'xiaobot/sdk';

export default class Fixture extends Plugin {
    constructor() {
        super({ title: 'api-fixture', rule: [{ reg: '^#x$', fnc: 'notImplemented' }] });
    }
}
`;
    const { manager } = await makeManager(source);
    t.after(() => manager.shutdown());

    await manager.discover();
    await assert.rejects(() => manager.enable('api-fixture'), /fnc 指向不存在的处理函数: notImplemented/);
});

test('只支持继承写法：导出普通对象会失败', async (t) => {
    const source = `export default { name: 'api-fixture', setup() {} };`;
    const { manager } = await makeManager(source);
    t.after(() => manager.shutdown());

    await manager.discover();
    await assert.rejects(() => manager.enable('api-fixture'), /必须导出 Plugin 子类/);
});

// ── 定时器 ──────────────────────────────────────────────────

test('onStart 里创建的定时器在停用后取消', async (t) => {
    const source = `
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { Plugin } from 'xiaobot/sdk';

export default class Fixture extends Plugin {
    onStart() {
        this.timers.interval(
            20,
            () => appendFileSync(path.join(this.ctx.configDir, 'ticks.log'), 'tick\\n'),
            'tick'
        );
    }
}
`;
    const { manager, configDir } = await makeManager(source);
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.enable('api-fixture');
    assert.equal(manager.get('api-fixture').state, 'active');

    const file = path.join(configDir, 'api-fixture', 'ticks.log');
    await waitFor(() => existsSync(file));

    // 停用会释放 worker，定时器随线程一起回收
    await manager.disable('api-fixture');
    const before = (await readFile(file, 'utf8')).split('\n').filter(Boolean).length;
    await new Promise((resolve) => setTimeout(resolve, 120));
    const after = (await readFile(file, 'utf8')).split('\n').filter(Boolean).length;
    assert.equal(after, before, '停用后定时器应被取消');

    // 再次启用能重新注册成功
    await manager.enable('api-fixture');
    assert.equal(manager.get('api-fixture').state, 'active');
});

test('onStart 里新增的订阅不会漏事件', async (t) => {
    const source = `
import { Plugin } from 'xiaobot/sdk';

export default class Fixture extends Plugin {
    constructor() {
        super({ title: 'api-fixture' });
    }

    async onStart() {
        this.ctx.on('notice', async (e) => {
            await e.reply('notice');
        });
    }
}
`;
    const { manager, eventBus, calls } = await makeManager(source);
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.enable('api-fixture');

    // 事件全量下发，profile 在 start 里新增的订阅同样收得到
    await eventBus.publish(noticeEvent('group_member_increase'));
    await expectText(calls, 'notice');
});

test('plugin.* 动作不再受框架侧限制', async (t) => {
    const source = `
import { Plugin } from 'xiaobot/sdk';

export default class Fixture extends Plugin {
    constructor() {
        super({ title: 'api-fixture' });
    }

    async onStart() {
        try {
            await this.bot().call('plugin.list');
            this.ctx.storage.set('list', 'ok');
        } catch {
            this.ctx.storage.set('list', 'failed');
        }
        try {
            await this.bot().call('plugin.disable', { id: 'api-fixture' });
            this.ctx.storage.set('manage', 'ok');
        } catch {
            this.ctx.storage.set('manage', 'failed');
        }
    }
}
`;
    const { manager } = await makeManager(source, {
        policy: { defaults: { enabled: true }, plugins: {} },
    });
    t.after(async () => {
        await manager.shutdown();
        await removePluginStorage('api-fixture');
    });

    await manager.discover();
    await manager.enable('api-fixture');

    await waitFor(() => readPluginStorage('api-fixture').manage === 'ok', {
        timeout: 5000,
        message: '未写入存储',
    });
    const saved = readPluginStorage('api-fixture');
    assert.equal(saved.list, 'ok');
    assert.equal(saved.manage, 'ok');
});

// ── 配置目录 ────────────────────────────────────────────────

test('插件配置目录支持多文件、点号路径与持久化', async () => {
    const dir = await tempDir('config-store-');
    const store = new PluginConfig({ dir });

    assert.deepEqual(store.get('settings'), {}, '文件不存在时返回空对象');

    store.set('settings', 'welcome', '你好');
    store.set('settings', 'limit.daily', 5);
    assert.equal(store.get('settings', 'welcome'), '你好');
    assert.equal(store.get('settings', 'limit.daily'), 5);

    const text = await readFile(path.join(dir, 'settings.yaml'), 'utf8');
    assert.match(text, /welcome: 你好/);

    const reloaded = new PluginConfig({ dir });
    assert.equal(reloaded.get('settings', 'limit.daily'), 5);

    // 删除后空的父级应被剪掉
    reloaded.delete('settings', 'limit.daily');
    assert.deepEqual(reloaded.all('settings'), { welcome: '你好' });
    assert.deepEqual(reloaded.names(), ['settings']);
});

test('配置文件名不接受路径穿越', async () => {
    const dir = await tempDir('config-guard-');
    const store = new PluginConfig({ dir });
    assert.throws(() => store.file('../evil'), /非法的配置文件名/);
    assert.throws(() => store.file('a/b'), /非法的配置文件名/);
    assert.equal(store.file('ok_name').name, 'ok_name');
});

test('插件数据目录为 config/<id>/', async (t) => {
    const source = `
import { Plugin } from 'xiaobot/sdk';

export default class Fixture extends Plugin {
    constructor() {
        super({ title: 'api-fixture' });
    }

    async onLoad() {
        this.configs.set('settings', 'booted', true);
    }
}
`;
    const { manager, configDir } = await makeManager(source);
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.enable('api-fixture');

    assert.equal(manager.dataDirOf('api-fixture'), path.join(configDir, 'api-fixture'));
    const written = await readFile(path.join(configDir, 'api-fixture', 'settings.yaml'), 'utf8');
    assert.match(written, /booted: true/);
});

// ── 清单与启用 ──────────────────────────────────────────────

test('插件 ID 就是 package.json 的 name，不做任何裁剪', async (t) => {
    // 看到什么就输什么，不需要在脑子里换算
    assert.equal(pluginIdOf('demo'), 'demo');
    assert.equal(pluginIdOf('plugin-demo'), 'plugin-demo');
    assert.equal(pluginIdOf('xiaobot-demo'), 'xiaobot-demo');
    assert.equal(pluginIdOf('my_plugin.v2'), 'my_plugin.v2');
    assert.equal(pluginIdOf('  spaced  '), 'spaced', '只 trim 首尾空白');

    // 含 `/`（即带 scope）无法作为 config/<id>/ 的目录名，必须报错
    assert.match(validatePluginId('@scope/demo'), /不能包含/);
    assert.match(validatePluginId(''), /不能为空/);
    assert.equal(validatePluginId('demo'), null);

    const source = `
import { Plugin } from 'xiaobot/sdk';
export default class Fixture extends Plugin {
    constructor() {
        super({ title: 'api-fixture' });
    }
}
`;
    const { manager } = await makeManager(source, {
        packageJson: {
            name: 'api-fixture',
            version: '2.3.4',
            description: '只有基本信息的清单',
            type: 'module',
            main: 'src/index.js',
        },
    });
    // discover() 会预加载插件模块（worker 隔离下即已拉起线程），必须关掉
    t.after(() => manager.shutdown());

    await manager.discover();
    const [plugin] = manager.list();
    assert.equal(plugin.id, 'api-fixture');
    assert.equal(plugin.version, '2.3.4');
    assert.equal(plugin.description, '只有基本信息的清单');
});

test('list() 不再输出 deny 字段', async (t) => {
    const source = `
import { Plugin } from 'xiaobot/sdk';

export default class Fixture extends Plugin {
    constructor() {
        super({ title: 'api-fixture' });
    }
}
`;
    const { manager } = await makeManager(source);
    t.after(() => manager.shutdown());
    await manager.discover();
    assert.equal(manager.list()[0].deny, undefined, '权限控制已移除，清单不再带 deny');
});

test('plugin.yaml 里 enabled: false 的插件不会被启动', async (t) => {
    const source = `
import { Plugin } from 'xiaobot/sdk';
export default class Fixture extends Plugin {
    constructor() { super({ title: 'api-fixture' }); }
}
`;
    const { manager } = await makeManager(source, {
        policy: {
            defaults: { enabled: true },
            plugins: { 'api-fixture': { enabled: false } },
        },
    });
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.startEnabled();
    assert.equal(manager.get('api-fixture').state, 'disabled');
});

test('super({ configs }) 声明的默认配置在首次启动时拷贝到 config/<id>/', async (t) => {
    const source = `
import { Plugin } from 'xiaobot/sdk';

export default class Fixture extends Plugin {
    constructor() {
        super({
            title: 'api-fixture',
            configs: [{ source: 'config/default.yaml', target: 'api.yaml' }],
        });
    }
}
`;
    const { manager, dir, configDir } = await makeManager(source);
    t.after(() => manager.shutdown());

    // 插件包内放默认配置
    await mkdir(path.join(dir, 'api-fixture', 'config'), { recursive: true });
    await writeFile(path.join(dir, 'api-fixture', 'config', 'default.yaml'), 'url:\n  type: openai\n');

    await manager.discover();
    await manager.enable('api-fixture');

    const deployed = path.join(configDir, 'api-fixture', 'api.yaml');
    assert.equal(existsSync(deployed), true, '默认配置应被拷贝到 config/<id>/');

    // 第二次启用不覆盖用户改动
    await writeFile(deployed, 'url:\n  type: custom\n');
    await manager.reload('api-fixture');
    const { readFileSync } = await import('node:fs');
    assert.match(readFileSync(deployed, 'utf8'), /custom/, '已存在的配置不应被默认值覆盖');
});
