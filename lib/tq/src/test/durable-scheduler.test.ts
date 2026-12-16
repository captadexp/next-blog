import {expect, test} from 'bun:test';
import {MatureTaskScheduler} from '../core/MatureTaskScheduler';
import type {CronTask} from '../adapters';
import {InMemoryAdapter} from '../adapters/InMemoryAdapter';
import {TaskHandler} from '../core/TaskHandler';
import {TaskQueuesManager} from '../core/TaskQueuesManager';
import {InMemoryQueue} from '@supergrowthai/mq';

test.each([true, false])('manual drain waits for durable descendants (step parent first: %s)', async stepParent => {
    const queue = new InMemoryQueue('manual');
    const store = new InMemoryAdapter();
    const registry = new TaskQueuesManager(queue);
    const handler = new TaskHandler({messageQueue: queue, taskQueuesManager: registry, storage: store, schedulerMode: 'manual'});
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const calls: string[] = [];
    const now = new Date();
    const task = (id: string): CronTask<string> => ({
        id, type: 'pk-task', queue_id: 'test-fix-queue', payload: {entity_id: id},
        status: 'scheduled', created_at: now, updated_at: now, execute_at: now
    });
    registry.register('test-fix-queue', 'pk-task', {
        multiple: false, parallel: false, durable: true,
        async onTask(row, actions) {
            calls.push(row.payload.entity_id);
            if (row.payload.entity_id === 'parent') {
                entered.resolve();
                await release.promise;
                actions.addTasks([task('child')]);
            } else if (row.payload.entity_id === 'child') {
                actions.addTasks([task('grandchild')]);
            }
            actions.success(row);
        }
    });
    await handler.start();
    try {
        await handler.addTasks([task('parent')]);
        expect(calls).toEqual([]);
        const options = stepParent ? {maxBatches: 1} : undefined;
        const drain = queue.drainTasks(options);
        await entered.promise;
        expect(queue.drainTasks(options)).toBe(drain);
        expect((await store.getTasksByIds(['parent']))[0].status).toBe('processing');
        release.resolve();
        await drain;
        if (stepParent) {
            expect(calls).toEqual(['parent']);
            expect((await store.getTasksByIds(['parent', 'child'])).map(row => row.status)).toEqual(['executed', 'dispatched']);
            await queue.drainTasks();
        }
        expect(calls).toEqual(['parent', 'child', 'grandchild']);
        expect((await store.getTasksByIds(calls)).map(row => row.status)).toEqual(['executed', 'executed', 'executed']);
    } finally {
        release.resolve();
        await handler.shutdown();
    }
});

test('continues other queues and releases a failed publication claim', async () => {
    const now = new Date();
    const task = (id: string, queue_id: 'test-fix-queue' | 'adapter-test-queue'): CronTask<string> => ({id, queue_id, type: 'pk-task', payload: {entity_id: id}, status: 'scheduled', created_at: now, updated_at: now, execute_at: now});
    const store = new InMemoryAdapter();
    await store.scheduleTasks([task('a', 'test-fix-queue'), task('b', 'adapter-test-queue')]);
    const published: string[] = [];
    const scheduler = new MatureTaskScheduler(store, async task => {
        if (task.id === 'a') throw new Error('offline');
        published.push(task.id!);
    }, async () => {}, () => {}, 30000);
    await Promise.all([
        expect(scheduler.runOnce('test-fix-queue', 10)).rejects.toThrow(),
        scheduler.runOnce('adapter-test-queue', 10)
    ]);
    expect(published).toEqual(['b']);
    const [a, b] = await store.getTasksByIds(['a','b']);
    expect(a.status).toBe('scheduled');
    expect(b.status).toBe('dispatched');
});

test('durable scheduling persists immediate tasks and rejects duplicate IDs', async () => {
    const queue = new InMemoryQueue();
    const store = new InMemoryAdapter();
    const handler = new TaskHandler({messageQueue: queue, taskQueuesManager: new TaskQueuesManager(queue), storage: store});
    const now = new Date();
    const task: CronTask<string> = {id: 'one', durable: true, type: 'pk-task', queue_id: 'test-fix-queue', payload: {entity_id: 'one'}, status: 'scheduled', created_at: now, updated_at: now, execute_at: now};
    await handler.addTasks([task]);
    await expect(handler.addTasks([{...task, payload: {entity_id: 'other'}}])).rejects.toThrow('Duplicate');
    expect((await store.getTasksByIds(['one']))[0].payload).toEqual({entity_id: 'one'});
});
