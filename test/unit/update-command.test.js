import test from 'node:test';
import assert from 'node:assert/strict';
import { updateFrame } from '../../src/command/builtin/update.js';
import { updatePlugins } from '../../src/command/builtin/plugin.js';
import { whenIdle } from '../../src/command/job.js';

/** 收集回复的假会话 */
function fakeSession() {
    const replies = [];
    return {
        replies,
        reply: async (message) => {
            replies.push(message);
        },
    };
}

/** 假的插件管理器：只需 list / get / reload */
function fakePlugins(ids = ['a', 'b']) {
    const instances = new Map(ids.map((id) => [id, { id, dir: `/tmp/${id}`, generation: 1 }]));
    const reloaded = [];
    return {
        reloaded,
        list: () => [...instances.values()],
        get: (id) => instances.get(id) ?? null,
        reload: async (id) => {
            if (!instances.has(id)) throw new Error(`未知的插件: ${id}`);
            reloaded.push(id);
            return instances.get(id);
        },
    };
}

/** 默认桩：所有用例都声明「没有其他更新在进行中」，否则会读真实状态文件 */
function idle() {
    return { updating: () => false };
}

/** 造一个「探测结果」 */
function checked(overrides = {}) {
    return {
        ok: true,
        changed: true,
        commits: 3,
        prev: 'abc1234',
        summary: '框架有 3 个提交待更新（main）',
        ...overrides,
    };
}

test('框架更新：检查失败时只回报原因，不拉起助手', async (t) => {
    let started = 0;
    const session = fakeSession();
    t.after(() => whenIdle());

    await updateFrame(session, {
        ...idle(),
        check: async () => ({ ok: false, reason: '网络不可达', summary: '框架更新失败：网络不可达' }),
        start: () => {
            started += 1;
            return { mode: 'pm2' };
        },
    });
    await whenIdle();

    assert.equal(started, 0);
    assert.deepEqual(session.replies, ['正在检查框架更新…', '框架更新失败：网络不可达']);
});

test('框架更新：已是最新时不拉起助手', async (t) => {
    let started = 0;
    const session = fakeSession();
    t.after(() => whenIdle());

    await updateFrame(session, {
        ...idle(),
        check: async () => checked({ changed: false, commits: 0, summary: '框架已是最新（main）' }),
        start: () => {
            started += 1;
            return { mode: 'pm2' };
        },
    });
    await whenIdle();

    assert.equal(started, 0);
    assert.deepEqual(session.replies, ['正在检查框架更新…', '框架已是最新（main）']);
});

test('框架更新：pm2 模式拉起助手后主进程保持运行', async (t) => {
    let exited = false;
    let received = null;
    const session = fakeSession();
    t.after(() => whenIdle());

    await updateFrame(session, {
        ...idle(),
        check: async () => checked({ summary: '框架有 3 个提交待更新（main）' }),
        start: (options) => {
            received = options;
            return { mode: 'pm2', pid: 4321 };
        },
        exit: async () => {
            exited = true;
        },
    });
    await whenIdle();

    assert.deepEqual(received, { prev: 'abc1234', commits: 3 }, '把回滚目标交给助手');
    assert.equal(exited, false, 'pm2 模式下由助手接管重启，主进程不退出');
    assert.deepEqual(session.replies, ['正在检查框架更新…', '框架有 3 个提交待更新（main），即将重启']);
});

test('框架更新：proc 模式拉起助手后让出进程', async (t) => {
    let reason = '';
    const session = fakeSession();
    t.after(() => whenIdle());

    await updateFrame(session, {
        ...idle(),
        check: async () => checked({ summary: '框架有 3 个提交待更新（main）' }),
        start: () => ({ mode: 'proc', pid: 4321 }),
        exit: async (text) => {
            reason = text;
        },
    });
    await whenIdle();

    assert.match(reason, /更新助手接管/, '没有守护方时必须让出进程，助手才能拉起新进程');
    assert.deepEqual(session.replies, ['正在检查框架更新…', '框架有 3 个提交待更新（main），即将重启']);
});

test('框架更新：proc 模式下没有退出实现时明确提示', async (t) => {
    let started = 0;
    const session = fakeSession();
    t.after(() => whenIdle());

    await updateFrame(session, {
        ...idle(),
        check: async () => checked({ summary: '框架有 1 个提交待更新（main）' }),
        start: () => {
            started += 1;
            return { mode: 'proc' };
        },
    });
    await whenIdle();

    assert.equal(started, 1);
    assert.match(session.replies.at(-1), /不支持自动重启/);
});

test('框架更新：上一轮助手还在跑时拒绝重复触发', async (t) => {
    let started = 0;
    let checkCalls = 0;
    const session = fakeSession();
    t.after(() => whenIdle());

    await updateFrame(session, {
        // 模拟助手已写了 `result: running` 的状态文件
        updating: () => true,
        check: async () => {
            checkCalls += 1;
            return { ok: true, changed: false, summary: '不应该走到这里' };
        },
        start: () => {
            started += 1;
            return { mode: 'pm2' };
        },
    });

    assert.equal(checkCalls, 0, '已知有更新在跑时不应再探测（会白跑一趟 git fetch）');
    assert.equal(started, 0, '不能拉起第二个助手');
    assert.equal(session.replies.length, 1);
    assert.match(session.replies[0], /更新进行中/);
});

test('框架更新：并发时第二次被拒', async (t) => {
    const session = fakeSession();
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    // 无论断言是否失败都要放行，否则 background 任务永不结束、whenIdle 会挂死
    t.after(() => {
        release();
        return whenIdle();
    });

    // 第一个任务卡在检查上，此时第二个应当被 busy 拦下
    void updateFrame(session, {
        ...idle(),
        check: async () => {
            await gate;
            return { ok: true, changed: false, summary: 'done' };
        },
    });
    await updateFrame(session, { ...idle(), check: async () => ({ ok: true, changed: false, summary: 'second' }) });

    // 回执现在在 background 里异步写，不能再断言「最后一条」
    assert.ok(
        session.replies.some((line) => /更新进行中/.test(line)),
        `应拒绝并发触发，实际回复：${JSON.stringify(session.replies)}`
    );
});

test('框架更新：被磁盘状态拒绝后不把进程内锁泄漏下去', async (t) => {
    t.after(() => whenIdle());

    // 第一次：状态文件显示助手在跑，本次被拒
    const blocked = fakeSession();
    await updateFrame(blocked, {
        updating: () => true,
        check: async () => {
            throw new Error('不应探测');
        },
    });
    assert.match(blocked.replies[0], /更新进行中/);

    // 第二次：状态文件已清空，应当能正常探测
    const session = fakeSession();
    let checkCalls = 0;
    await updateFrame(session, {
        ...idle(),
        check: async () => {
            checkCalls += 1;
            return { ok: true, changed: false, summary: '已是最新' };
        },
    });
    await whenIdle();

    assert.equal(checkCalls, 1, '锁被上次拒绝泄漏的话这里会再次被拒');
    assert.match(session.replies.at(-1), /已是最新/);
});

test('插件更新：单个插件拉取成功后重载', async (t) => {
    const session = fakeSession();
    const plugins = fakePlugins(['a', 'b']);
    t.after(() => whenIdle());

    await updatePlugins(session, plugins, 'a', async () => ({
        updated: [{ id: 'a', changed: true, commits: 2, branch: 'main' }],
        skipped: [],
        failed: [],
    }));
    await whenIdle();

    assert.deepEqual(plugins.reloaded, ['a'], '只有变化过的才重载');
    assert.ok(session.replies[1].includes('● a 已更新（2 个提交）'));
    assert.match(session.replies[2], /已重载 1 个插件：a/);
});

test('插件更新：已是最新时不重载', async (t) => {
    const session = fakeSession();
    const plugins = fakePlugins(['a']);
    t.after(() => whenIdle());

    await updatePlugins(session, plugins, 'a', async () => ({
        updated: [{ id: 'a', changed: false, commits: 0, branch: 'main' }],
        skipped: [],
        failed: [],
    }));
    await whenIdle();

    assert.deepEqual(plugins.reloaded, []);
    assert.ok(session.replies[1].includes('○ a 已是最新'));
});

test('插件更新：非独立仓库记为跳过，不重载也不报错', async (t) => {
    const session = fakeSession();
    const plugins = fakePlugins(['a']);
    t.after(() => whenIdle());

    await updatePlugins(session, plugins, 'a', async () => ({
        updated: [],
        skipped: [{ id: 'a', reason: '不是独立的 git 仓库' }],
        failed: [],
    }));
    await whenIdle();

    assert.deepEqual(plugins.reloaded, []);
    assert.ok(session.replies[1].includes('· a 跳过'));
});

test('插件更新：失败的插件保留旧实例，不重载', async (t) => {
    const session = fakeSession();
    const plugins = fakePlugins(['a']);
    t.after(() => whenIdle());

    await updatePlugins(session, plugins, 'a', async () => ({
        updated: [],
        skipped: [],
        failed: [{ id: 'a', reason: '工作区有未提交改动' }],
    }));
    await whenIdle();

    assert.deepEqual(plugins.reloaded, []);
    assert.ok(session.replies[1].includes('✕ a 失败：工作区有未提交改动'));
    assert.equal(session.replies.length, 2, '没有重载就没有第二条报告');
});

test('插件更新：all 覆盖全部插件', async (t) => {
    const session = fakeSession();
    const plugins = fakePlugins(['a', 'b']);
    t.after(() => whenIdle());

    await updatePlugins(session, plugins, 'all', async (targets) => {
        assert.deepEqual(
            targets.map((item) => item.id),
            ['a', 'b']
        );
        return {
            updated: [
                { id: 'a', changed: true, commits: 1 },
                { id: 'b', changed: false, commits: 0 },
            ],
            skipped: [],
            failed: [],
        };
    });
    await whenIdle();

    assert.deepEqual(plugins.reloaded, ['a'], '只有变化的才重载');
    assert.match(session.replies[0], /全部 2 个插件/);
});

test('插件更新：重载失败时报告数量', async (t) => {
    const session = fakeSession();
    const plugins = fakePlugins(['a']);
    // 让 reload 抛错
    plugins.reload = async () => {
        throw new Error('蓝绿切换失败');
    };
    t.after(() => whenIdle());

    await updatePlugins(session, plugins, 'a', async () => ({
        updated: [{ id: 'a', changed: true, commits: 1 }],
        skipped: [],
        failed: [],
    }));
    await whenIdle();

    assert.match(session.replies.at(-1), /1 个重载失败/);
});

test('插件更新：未知插件直接拒绝', async () => {
    const session = fakeSession();
    const plugins = fakePlugins(['a']);

    await updatePlugins(session, plugins, 'missing', async () => ({
        updated: [],
        skipped: [],
        failed: [],
    }));

    assert.deepEqual(session.replies, ['插件不存在：missing']);
});

test('插件更新：没有插件时给出提示', async () => {
    const session = fakeSession();
    const plugins = fakePlugins([]);

    await updatePlugins(session, plugins, 'all', async () => ({
        updated: [],
        skipped: [],
        failed: [],
    }));

    assert.deepEqual(session.replies, ['未发现任何插件']);
});
