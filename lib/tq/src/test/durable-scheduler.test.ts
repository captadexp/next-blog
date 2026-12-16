import {expect, test} from 'bun:test';
import {MatureTaskScheduler} from '../core/MatureTaskScheduler';
import type {CronTask} from '../adapters';
import {InMemoryAdapter} from '../adapters/InMemoryAdapter';
import {TaskHandler} from '../core/TaskHandler';
import {TaskQueuesManager} from '../core/TaskQueuesManager';
import {InMemoryQueue} from '@supergrowthai/mq';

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
