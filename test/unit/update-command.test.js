import test from 'node:test';
import assert from 'node:assert/strict';
import { updateFrame } from '../../src/command/builtin/update.js';
import { updatePlugins } from '../../src/command/builtin/plugin.js';
import { whenIdle } from '../../src/command/job.js';
import { splitForceFlag } from '../../src/shared/util.js';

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
        summary: '共 3 个提交待更新（main）',
        ...overrides,
    };
}

test('框架更新：拉取失败时直接回复原因，不拉起助手', async (t) => {
    let started = 0;
    const session = fakeSession();
    t.after(() => whenIdle());

    await updateFrame(session, {
        ...idle(),
        pull: async () => ({ ok: false, reason: '网络不可达', summary: '更新失败：网络不可达' }),
        start: () => {
            started += 1;
            return { mode: 'pm2' };
        },
    });
    await whenIdle();

    assert.equal(started, 0);
    assert.deepEqual(session.replies, ['更新失败：网络不可达']);
});

test('框架更新：已是最新时不拉起助手', async (t) => {
    let started = 0;
    const session = fakeSession();
    t.after(() => whenIdle());

    await updateFrame(session, {
        ...idle(),
        pull: async () => checked({ changed: false, commits: 0, summary: '已是最新（main）' }),
        start: () => {
            started += 1;
            return { mode: 'pm2' };
        },
    });
    await whenIdle();

    assert.equal(started, 0);
    assert.deepEqual(session.replies, ['已是最新（main）']);
});

test('框架更新：pm2 模式拉起助手后主进程保持运行', async (t) => {
    let exited = false;
    let received = null;
    const session = fakeSession();
    t.after(() => whenIdle());

    await updateFrame(session, {
        ...idle(),
        pull: async () => checked({ summary: '共 3 个提交待更新（main）' }),
        start: (options) => {
            received = options;
            return { mode: 'pm2', pid: 4321 };
        },
        exit: async () => {
            exited = true;
        },
    });
    await whenIdle();

    assert.deepEqual(received, { prev: 'abc1234', commits: 3, notify: null }, '把回滚目标交给助手');
    assert.equal(exited, false, 'pm2 模式下由助手接管重启，主进程不退出');
    assert.deepEqual(session.replies, ['共 3 个提交待更新（main）', '已完成更新，正在重启.....']);
});

test('框架更新：把触发位置交给助手，重启后在原处告知', async (t) => {
    let received = null;
    // 群里触发的：位置就是会话键，重启后回群里，不是私聊
    const session = {
        ...fakeSession(),
        account: { id: 'qq-10000' },
        event: { session: { key: 'group-mock-10001' } },
    };
    t.after(() => whenIdle());

    await updateFrame(session, {
        ...idle(),
        pull: async () => checked({ summary: '共 3 个提交待更新（main）' }),
        start: (options) => {
            received = options;
            return { mode: 'pm2', pid: 4321 };
        },
        exit: async () => {},
    });
    await whenIdle();

    assert.deepEqual(received.notify, {
        accountId: 'qq-10000',
        sessionKey: 'group-mock-10001',
    });
});

test('框架更新：私聊触发的位置也记会话键', async (t) => {
    let received = null;
    const session = {
        ...fakeSession(),
        account: { id: 'qq-10000' },
        event: { session: { key: 'private-mock-20001' } },
    };
    t.after(() => whenIdle());

    await updateFrame(session, {
        ...idle(),
        pull: async () => checked({ summary: '共 1 个提交待更新（main）' }),
        start: (options) => {
            received = options;
            return { mode: 'pm2', pid: 4321 };
        },
        exit: async () => {},
    });
    await whenIdle();

    assert.deepEqual(received.notify, {
        accountId: 'qq-10000',
        sessionKey: 'private-mock-20001',
    });
});

test('框架更新：proc 模式拉起助手后让出进程', async (t) => {
    let reason = '';
    const session = fakeSession();
    t.after(() => whenIdle());

    await updateFrame(session, {
        ...idle(),
        pull: async () => checked({ summary: '共 3 个提交待更新（main）' }),
        start: () => ({ mode: 'proc', pid: 4321 }),
        exit: async (text) => {
            reason = text;
        },
    });
    await whenIdle();

    assert.match(reason, /重启助手接管/, '没有守护方时必须让出进程，助手才能拉起新进程');
    assert.deepEqual(session.replies, ['共 3 个提交待更新（main）', '已完成更新，正在重启.....']);
});

test('框架更新：proc 模式下没有退出实现时不拉起助手', async (t) => {
    let started = 0;
    const session = fakeSession();
    t.after(() => whenIdle());

    await updateFrame(session, {
        ...idle(),
        pull: async () => checked({ summary: '共 1 个提交待更新（main）' }),
        start: () => {
            started += 1;
            return { mode: 'proc' };
        },
    });
    await whenIdle();

    // 不能先拉起助手再报「不支持自动重启」：助手没人能接管
    assert.equal(started, 0, '无法让出进程时不应拉起助手');
    assert.match(session.replies.at(-1), /不支持自动重启/);
});

test('框架更新：上一轮助手还在跑时拒绝重复触发', async (t) => {
    let started = 0;
    let pullCalls = 0;
    const session = fakeSession();
    t.after(() => whenIdle());

    await updateFrame(session, {
        // 模拟助手已写了 `result: running` 的状态文件
        updating: () => true,
        pull: async () => {
            pullCalls += 1;
            return { ok: true, changed: false, summary: '不应该走到这里' };
        },
        start: () => {
            started += 1;
            return { mode: 'pm2' };
        },
    });

    assert.equal(pullCalls, 0, '已知有更新在跑时不应再拉取');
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

    // 第一个任务卡在拉取上，此时第二个应当被 busy 拦下
    void updateFrame(session, {
        ...idle(),
        pull: async () => {
            await gate;
            return { ok: true, changed: false, summary: 'done' };
        },
    });
    await updateFrame(session, { ...idle(), pull: async () => ({ ok: true, changed: false, summary: 'second' }) });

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
        pull: async () => {
            throw new Error('不应拉取');
        },
    });
    assert.match(blocked.replies[0], /更新进行中/);

    // 第二次：状态文件已清空，应当能正常拉取
    const session = fakeSession();
    let pullCalls = 0;
    await updateFrame(session, {
        ...idle(),
        pull: async () => {
            pullCalls += 1;
            return { ok: true, changed: false, summary: '已是最新' };
        },
    });
    await whenIdle();

    assert.equal(pullCalls, 1, '锁被上次拒绝泄漏的话这里会再次被拒');
    assert.match(session.replies.at(-1), /已是最新/);
});

test('框架更新：拉取成功但重启没触发时明确告知，不让代码与进程状态悄悄不一致', async (t) => {
    const session = fakeSession();
    t.after(() => whenIdle());

    await updateFrame(session, {
        ...idle(),
        pull: async () => checked({ summary: '共 8 个提交待更新（main）' }),
        start: () => {
            throw new Error('spawn 失败');
        },
        exit: async () => {},
    });
    await whenIdle();

    assert.deepEqual(session.replies, [
        '共 8 个提交待更新（main）',
        '已完成更新，正在重启.....',
        '代码已更新，但重启未能触发，请手动重启',
    ]);
});

test('框架更新：/update -f 把 force 交给拉取，并告知备份位置', async (t) => {
    let received = null;
    const session = fakeSession();
    t.after(() => whenIdle());

    await updateFrame(session, {
        ...idle(),
        force: true,
        pull: async (options) => {
            received = options;
            return checked({ stashed: true, summary: '共 2 个提交待更新（main）' });
        },
        start: () => ({ mode: 'pm2' }),
        exit: async () => {},
    });
    await whenIdle();

    assert.equal(received.force, true, 'force 必须传给拉取');
    assert.deepEqual(session.replies, [
        '共 2 个提交待更新（main）',
        '本地改动已备份到 git stash（git stash list 可查看）',
        '已完成更新，正在重启.....',
    ]);
});

test('框架更新：强制更新没产生备份时不提 stash', async (t) => {
    const session = fakeSession();
    t.after(() => whenIdle());

    await updateFrame(session, {
        ...idle(),
        force: true,
        pull: async () => checked({ stashed: false, summary: '共 1 个提交待更新（main）' }),
        start: () => ({ mode: 'pm2' }),
        exit: async () => {},
    });
    await whenIdle();

    assert.deepEqual(session.replies, ['共 1 个提交待更新（main）', '已完成更新，正在重启.....']);
});

test('框架更新：强制更新后拉取失败，仍告知改动在 stash 里', async (t) => {
    const session = fakeSession();
    t.after(() => whenIdle());

    await updateFrame(session, {
        ...idle(),
        force: true,
        pull: async () => ({
            ok: false,
            reason: '本地与远端已分叉',
            stashed: true,
            summary: '更新失败：本地与远端已分叉',
        }),
        start: () => {
            throw new Error('不该拉起助手');
        },
    });
    await whenIdle();

    assert.deepEqual(session.replies, [
        '更新失败：本地与远端已分叉',
        '本地改动已备份到 git stash（git stash list 可查看）',
    ]);
});

test('强制更新开关：-f / -force / --force 等价，其它写法不算', () => {
    for (const flag of ['-f', '-force', '--force']) {
        const { force, rest } = splitForceFlag([flag]);
        assert.equal(force, true, `${flag} 应视为强制更新`);
        assert.deepEqual(rest, [], '开关本身不进剩余参数');
    }

    // 开关出现在任意位置都能识别，且不影响其它参数
    assert.deepEqual(splitForceFlag(['example', '-f']), { force: true, rest: ['example'] });
    assert.deepEqual(splitForceFlag(['-f', 'all']), { force: true, rest: ['all'] });

    for (const args of [[], ['force'], ['-F'], ['--forc']]) {
        assert.deepEqual(
            splitForceFlag(args),
            { force: false, rest: args },
            `${JSON.stringify(args)} 不应视为强制更新`
        );
    }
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

test('插件更新：-f 透传给拉取，报告里注明备份', async (t) => {
    const session = fakeSession();
    const plugins = fakePlugins(['a']);
    let received = null;
    t.after(() => whenIdle());

    await updatePlugins(
        session,
        plugins,
        'a',
        async (targets, options) => {
            received = options;
            return {
                updated: [{ id: 'a', changed: true, commits: 2, branch: 'main', stashed: true }],
                skipped: [],
                failed: [],
            };
        },
        true
    );
    await whenIdle();

    assert.equal(received.force, true, 'force 必须交给 pullPlugins');
    assert.ok(session.replies[1].includes('● a 已更新（2 个提交，本地改动已备份到 stash）'));
});

test('插件更新：失败时也注明改动已在 stash 里', async (t) => {
    const session = fakeSession();
    const plugins = fakePlugins(['a']);
    t.after(() => whenIdle());

    await updatePlugins(
        session,
        plugins,
        'a',
        async () => ({
            updated: [],
            skipped: [],
            failed: [{ id: 'a', reason: '本地与远端已分叉', stashed: true }],
        }),
        true
    );
    await whenIdle();

    assert.ok(session.replies[1].includes('✕ a 失败：本地与远端已分叉，本地改动已备份到 stash'));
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
