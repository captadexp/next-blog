import {expect, test} from 'bun:test';
import {InMemoryAdapter} from '../adapters/InMemoryAdapter';
import {TaskStore} from '../core/TaskStore';

test('preserves an omitted retry budget separately from an explicit zero', async () => {
    const store = new TaskStore(new InMemoryAdapter());
    const now = new Date();
    const base = {type: 'pk-task' as const, queue_id: 'test-fix-queue' as const, payload: {entity_id: '1'}, status: 'scheduled' as const, created_at: now, updated_at: now, execute_at: now};
    const saved = await store.addTasksToScheduled([base, {...base, retries: 0}]);
    expect(saved[0].retries).toBeUndefined();
    expect(saved[1].retries).toBe(0);
});
