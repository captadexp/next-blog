import {InMemoryAdapter} from '../src/adapters/InMemoryAdapter';
import {TaskQueuesManager} from '../src/core/TaskQueuesManager';
import type {CronTask} from '../src/adapters';

import {TaskHandler} from '../src/core/TaskHandler';
import {ImmediateQueue} from '@supergrowthai/mq';

const queue = new ImmediateQueue<string>();
const registry = new TaskQueuesManager(queue);
const handler = new TaskHandler({messageQueue: queue, taskQueuesManager: registry, storage: new InMemoryAdapter()});
let processed = 0;
registry.register('test-fix-queue', 'pk-task', {
    multiple: true,
    async onTasks(tasks, actions) {
        processed += tasks.length;
        actions.successAll();
    },
});
async function benchmark() {
    await handler.start();
    try {
        for (const size of [100, 1000, 2500, 5000, 10000]) {
            const now = new Date();
            const tasks: CronTask<string>[] = Array.from({length: size}, (_, i) => ({
                id: String(i),
                type: 'pk-task',
                queue_id: 'test-fix-queue',
                status: 'scheduled',
                payload: {entity_id: String(i)},
                created_at: now,
                updated_at: now,
                execute_at: now,
            }));
            processed = 0;
            const start = performance.now();
            await handler.addTasks(tasks);
            if (processed !== size) throw new Error('Incomplete batch');
            console.log(JSON.stringify({size, processed, ms: Math.round(performance.now() - start)}));
        }
    } finally {
        await handler.shutdown();
    }
}
benchmark().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
