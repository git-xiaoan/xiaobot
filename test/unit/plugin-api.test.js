import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { makePluginTempDir } from '../helpers/temp-dir.js';
import { createMatcher } from '../../src/event/filter.js';
import { PluginConfig } from '../../sdk/runtime/config/index.js';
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
async function makeManager(source, { packageJson, policy, extraPlugins = [] } = {}) {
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

    // 同一个扫描目录下的其它插件包，用于跨插件仲裁
    for (const extra of extraPlugins) {
        const target = path.join(dir, extra.name, 'src');
        await mkdir(target, { recursive: true });
        await writeFile(
            path.join(dir, extra.name, 'package.json'),
            JSON.stringify({
                name: extra.name,
                version: '1.0.0',
                description: extra.desc ?? '',
                type: 'module',
                main: 'src/index.js',
            })
        );
        await writeFile(path.join(target, 'index.js'), extra.source);
    }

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
        policy,
        retry: { attempts: 0 },
    });

    return { dir, configDir: CONFIG_DIR, manager, eventBus, calls, accounts };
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

// ── 会话标识 ────────────────────────────────────────────────

test('e.session 给出一致的会话标识与发送账号', async (t) => {
    const source = `
import { Plugin } from 'xiaobot/sdk';

export default class Fixture extends Plugin {
    constructor() {
        super({ title: 'api-fixture', rule: [{ reg: '^#key$', fnc: 'show' }] });
    }

    async show(e) {
        const s = e.session;
        await e.reply([s.key, s.scope, s.platform, s.id, s.accountId, String(s.available)].join('|'));
    }
}
`;
    const { manager, eventBus, calls } = await makeManager(source);
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.enable('api-fixture');

    await eventBus.publish(messageEvent('#key'));
    await expectText(calls, 'private-mock-20002|private|mock|20002|bot|true');
});

test('ctx.session 按 key 找到对应账号，找不到不换号', async (t) => {
    const source = `
import { Plugin } from 'xiaobot/sdk';

export default class Fixture extends Plugin {
    constructor() {
        super({ title: 'api-fixture', rule: [{ reg: '^#session$', fnc: 'check' }] });
    }

    async check(e) {
        const hit = this.ctx.session('private-mock-20002', { accountId: 'bot' });
        const noAccount = this.ctx.session('private-mock-20002');
        const wrongPlatform = this.ctx.session('private-qq-20002', { accountId: 'bot' });
        await e.reply([
            hit.available ? 'hit' : 'miss',
            hit.accountId ?? '-',
            noAccount.available ? 'hit' : 'miss',
            wrongPlatform.available ? 'hit' : 'miss',
        ].join('|'));
    }
}
`;
    const { manager, eventBus, calls } = await makeManager(source);
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.enable('api-fixture');

    await eventBus.publish(messageEvent('#session'));
    // 不给账号 / 平台不匹配都不可用，绝不按平台挑一个
    await expectText(calls, 'hit|bot|miss|miss');
});

test('ctx.bot() 不会回退到离线账号', async (t) => {
    const source = `
import { Plugin } from 'xiaobot/sdk';

export default class Fixture extends Plugin {
    constructor() {
        super({ title: 'api-fixture', rule: [{ reg: '^#bot$', fnc: 'check' }] });
    }

    async check() {
        for (const accountId of ['default', 'nobody']) {
            try {
                const bot = this.ctx.bot(accountId === 'default' ? undefined : accountId);
                this.configs.set('probe', accountId, 'ok:' + bot.accountId);
            } catch (err) {
                this.configs.set('probe', accountId, err.message);
            }
        }
        // Plugin#bot 按文档返回 null，不抛错
        const here = this.bot();
        this.configs.set('probe', 'plugin', here ? 'ok:' + here.accountId : 'null');
    }
}
`;
    const { manager, eventBus, accounts, configDir } = await makeManager(source);
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.enable('api-fixture');

    const probe = () => new PluginConfig({ dir: path.join(configDir, 'api-fixture') });

    await eventBus.publish(messageEvent('#bot'));
    await waitFor(() => probe().get('probe', 'default') === 'ok:bot', {
        timeout: 5000,
        message: '默认取号应拿到在线账号',
    });
    assert.equal(probe().get('probe', 'nobody'), '账号 nobody 不存在');
    assert.equal(probe().get('probe', 'plugin'), 'ok:bot');

    // 唯一账号离线后，默认取号必须报错，而不是把离线账号交出去
    accounts.setStatus('bot', AccountStatus.OFFLINE);
    await eventBus.publish(messageEvent('#bot', 'e2'));
    await waitFor(() => probe().get('probe', 'default') === '没有在线的机器人账号', {
        timeout: 5000,
        message: `没有在线账号时应明确报错，实际: ${probe().get('probe', 'default')}`,
    });
    assert.equal(probe().get('probe', 'nobody'), '账号 nobody 不存在');
    assert.equal(probe().get('probe', 'plugin'), 'null', 'Plugin#bot() 不抛错，返回 null');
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

test('规则按 priority 升序执行，返回 true 时继续交给下一条', async (t) => {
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
        return true;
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

test('不返回 true 时命中即止，后续规则不再执行', async (t) => {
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

    async first() {}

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
    assert.equal(calls.length, 0, '第一条规则停止传递，第二条不应执行');
});

test('同一模块的多条规则共用模块 priority，命中一条即独占低优先级模块', async (t) => {
    const source = `
import { Plugin } from 'xiaobot/sdk';

export default class Fixture extends Plugin {
    constructor() {
        super({
            title: 'api-fixture',
            apps: [
                {
                    title: '模型接口管理',
                    event: 'message',
                    priority: 5003,
                    rules: [
                        { reg: '^#ai接口列表$', fnc: 'listApis' },
                        { reg: '^#ai检测接口$', fnc: 'checkApis' },
                        { reg: '^#ai添加接口(?:\\\\s+.*)?$', fnc: 'addApi' },
                    ],
                },
                {
                    title: '群聊对话',
                    event: 'message',
                    priority: 5050,

                    rules: [{ reg: '[\\\\s\\\\S]*', fnc: 'chat' }],
                },
            ],
        });
    }

    async listApis(e) { await e.reply('list'); }
    async checkApis(e) { await e.reply('check'); }
    async addApi(e) { await e.reply('add'); }
    async chat(e) { await e.reply('chat'); }
}
`;
    const { manager, eventBus, calls } = await makeManager(source);
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.enable('api-fixture');

    // 三条规则同一优先级：命中 #ai添加接口 只出 add，兜底模块收不到
    await eventBus.publish(messageEvent('#ai添加接口 foo', 'g1'));
    await expectText(calls, 'add');
    await settle();
    assert.equal(calls.length, 1, '高优先级模块独占，兜底模块不应收到');

    // 都不命中时落到兜底模块
    await eventBus.publish(messageEvent('你好', 'g2'));
    await expectText(calls, 'chat');
    await settle();
    assert.equal(calls.length, 2, '无人独占时兜底模块照常执行');
});

// 核心需求：两个不同插件命中同一条消息，高优先级独占后低优先级收不到
test('跨插件仲裁：高优先级命中后低优先级插件收不到该消息', async (t) => {
    const gallery = `
import { Plugin } from 'xiaobot/sdk';

export default class Gallery extends Plugin {
    constructor() {
        super({
            title: '图库',
            apps: [
                {
                    title: '出图',
                    event: 'message',
                    priority: 4000,
                    // 模拟图库：全量匹配，命中即独占
                    rules: [{ reg: '[\\\\s\\\\S]*', fnc: 'send' }],
                },
            ],
        });
    }

    async send(e) { await e.reply('image'); }
}
`;

    const aichat = `
import { Plugin } from 'xiaobot/sdk';

export default class Aichat extends Plugin {
    constructor() {
        super({
            title: 'AI聊天',
            apps: [
                {
                    title: '对话',
                    event: 'message',
                    priority: 5000,
                    rules: [{ reg: '[\\\\s\\\\S]*', fnc: 'chat' }],
                },
            ],
        });
    }

    async chat(e) { await e.reply('chat'); }
}
`;

    // 包名以 z 开头：注册顺序在同级之后，顺序只由 priority 决定
    const { manager, eventBus, calls } = await makeManager(aichat, {
        extraPlugins: [{ name: 'zgallery', source: gallery }],
    });
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.enable('api-fixture');
    await manager.enable('zgallery');

    await eventBus.publish(messageEvent('猫', 'x1'));
    await expectText(calls, 'image');
    await settle();
    assert.equal(calls.length, 1, '图库(4000) 独占，AI(5000) 收不到');
});

test('跨插件仲裁：返回 true 时低优先级仍然执行', async (t) => {
    const lower = `
import { Plugin } from 'xiaobot/sdk';

export default class Lower extends Plugin {
    constructor() {
        super({
            title: '低优先级',
            // 4000 先跑，返回 true：不拦截后续
            rule: [{ reg: '[\\\\s\\\\S]*', fnc: 'run', priority: 4000 }],
        });
    }

    async run(e) { await e.reply('low'); return true; }
}
`;

    const { manager, eventBus, calls } = await makeManager(lower, {
        extraPlugins: [
            {
                name: 'zhigh',
                source: `
import { Plugin } from 'xiaobot/sdk';

export default class High extends Plugin {
    constructor() {
        super({
            title: '高优先级',
            rule: [{ reg: '[\\\\s\\\\S]*', fnc: 'run', priority: 5000 }],
        });
    }

    async run(e) { await e.reply('high'); }
}
`,
            },
        ],
    });
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.enable('api-fixture');
    await manager.enable('zhigh');

    await eventBus.publish(messageEvent('hi', 'x2'));
    // 两个插件各在自己线程里回复，到达顺序不保证
    await waitFor(() => calls.length === 2, { timeout: 5000, message: '两个插件都应回复' });

    const texts = calls
        .map((call) => {
            const message = call.params?.message;
            return typeof message === 'string' ? message : (message ?? []).map((s) => s?.data?.text ?? '').join('');
        })
        .sort();
    assert.deepEqual(texts, ['high', 'low'], '4000 返回 true 后 5000 也能执行');
});

test('跨插件仲裁：同优先级按插件 ID 字典序决定谁先', async (t) => {
    const first = `
import { Plugin } from 'xiaobot/sdk';

export default class First extends Plugin {
    constructor() {
        super({
            title: 'a 插件',
            rule: [{ reg: '[\\s\\S]*', fnc: 'run', priority: 5000 }],
        });
    }

    async run(e) { await e.reply('from-a'); }
}
`;

    const { manager, eventBus, calls } = await makeManager(first, {
        extraPlugins: [
            {
                name: 'z-plugin',
                source: `
import { Plugin } from 'xiaobot/sdk';

export default class Zed extends Plugin {
    constructor() {
        super({
            title: 'z 插件',
            rule: [{ reg: '[\\s\\S]*', fnc: 'run', priority: 5000 }],
        });
    }

    async run(e) { await e.reply('from-z'); }
}
`,
            },
        ],
    });
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.enable('api-fixture');
    await manager.enable('z-plugin');

    await eventBus.publish(messageEvent('hi', 'x3'));
    await expectText(calls, 'from-a');
    await settle();
    assert.equal(calls.length, 1, 'api-fixture 字典序在前，独占后 z-plugin 收不到');
});

test('每条规则各占一条触发表条目，事件只走一次分发', async (t) => {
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
    const { manager } = await makeManager(source);
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.enable('api-fixture');

    assert.equal(manager.triggers.size, 3, '每条规则各占一条触发表条目');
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

test('规则的 event 写成函数时装载失败，不再静默失效', async (t) => {
    const source = `
import { Plugin } from 'xiaobot/sdk';

export default class Fixture extends Plugin {
    constructor() {
        super({
            title: 'api-fixture',
            rule: [{ reg: '^#x$', fnc: 'run', event: (e) => e.type === 'message' }],
        });
    }

    async run() {}
}
`;
    const { manager } = await makeManager(source);
    t.after(() => manager.shutdown());

    await manager.discover();
    await assert.rejects(() => manager.enable('api-fixture'), /event 只能是字符串或字符串数组/);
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
            'tick',
            20,
            () => appendFileSync(path.join(this.ctx.configDir, 'ticks.log'), 'tick\\n'),
            { label: 'tick' }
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
            this.ctx.storage.file('state').update((s) => ({ ...s, list: 'ok' }));
        } catch {
            this.ctx.storage.file('state').update((s) => ({ ...s, list: 'failed' }));
        }
        try {
            await this.bot().call('plugin.disable', { id: 'api-fixture' });
            this.ctx.storage.file('state').update((s) => ({ ...s, manage: 'ok' }));
        } catch {
            this.ctx.storage.file('state').update((s) => ({ ...s, manage: 'failed' }));
        }
    }
}
`;
    const { manager } = await makeManager(source);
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

    assert.equal(manager.configDirOf('api-fixture'), path.join(configDir, 'api-fixture'));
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

    // 与 config/ 下框架占用的名字冲突（如 adapters 会与适配器默认层同目录）
    for (const reserved of ['kernel', 'accounts', 'plugin', 'adapters']) {
        assert.match(validatePluginId(reserved), /保留名/, `${reserved} 应被拒绝`);
    }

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
        policy: { plugins: { 'api-fixture': { enabled: false } } },
    });
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.startEnabled();
    assert.equal(manager.get('api-fixture').state, 'disabled');
});

test('没有配置的插件默认启用', async (t) => {
    const source = `
import { Plugin } from 'xiaobot/sdk';
export default class Fixture extends Plugin {
    constructor() { super({ title: 'api-fixture' }); }
}
`;
    const { manager } = await makeManager(source);
    t.after(() => manager.shutdown());

    await manager.discover();
    await manager.startEnabled();
    assert.equal(manager.get('api-fixture').state, 'active');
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
