import test from 'node:test';
import assert from 'node:assert/strict';
import { Semaphore } from '../../src/shared/semaphore.js';

test('未设置上限时直接放行', async () => {
    const sem = new Semaphore(0);
    assert.equal(sem.enabled, false);
    let peak = 0;
    let active = 0;
    await Promise.all(
        Array.from({ length: 20 }, () =>
            sem.run(async () => {
                active += 1;
                peak = Math.max(peak, active);
                await new Promise((resolve) => setTimeout(resolve, 5));
                active -= 1;
            })
        )
    );
    assert.equal(peak, 20, '无限制时应全部并发');
});

test('限制并发数', async () => {
    const sem = new Semaphore(2);
    let peak = 0;
    let active = 0;
    await Promise.all(
        Array.from({ length: 8 }, () =>
            sem.run(async () => {
                active += 1;
                peak = Math.max(peak, active);
                await new Promise((resolve) => setTimeout(resolve, 5));
                active -= 1;
            })
        )
    );
    assert.equal(peak, 2, '同时在跑的应不超过 2');
    assert.equal(sem.active, 0, '全部结束后名额应已归还');
});

test('任务抛错也会归还名额', async () => {
    const sem = new Semaphore(1);
    await assert.rejects(() =>
        sem.run(async () => {
            throw new Error('boom');
        })
    );
    assert.equal(sem.active, 0);
    // 名额确实可用：再跑一个不会卡住
    assert.equal(await sem.run(async () => 'ok'), 'ok');
});

test('同一批任务按先后顺序拿到名额', async () => {
    const sem = new Semaphore(1);
    const order = [];
    await Promise.all(
        [1, 2, 3].map((n) =>
            sem.run(async () => {
                order.push(n);
                await new Promise((resolve) => setTimeout(resolve, 2));
            })
        )
    );
    assert.deepEqual(order, [1, 2, 3]);
});

test('非法上限视为不限制', () => {
    assert.equal(new Semaphore(undefined).enabled, false);
    assert.equal(new Semaphore(-3).enabled, false);
    assert.equal(new Semaphore('abc').enabled, false);
    assert.equal(new Semaphore(4).enabled, true);
});

test('多释放不会让计数变负（否则闸门永久失效）', async () => {
    const sem = new Semaphore(1);
    await sem.acquire();
    sem.release();
    assert.equal(sem.active, 0);

    sem.release();
    assert.equal(sem.active, 0, '多释放一次仍为 0');

    // 关键：计数为 0 后，闸门必须仍然生效
    let peak = 0;
    let active = 0;
    await Promise.all(
        Array.from({ length: 4 }, () =>
            sem.run(async () => {
                active += 1;
                peak = Math.max(peak, active);
                await new Promise((resolve) => setTimeout(resolve, 5));
                active -= 1;
            })
        )
    );
    assert.equal(peak, 1, '上限仍为 1');
});
