import {expect, test} from 'bun:test';
import {tId} from '../utils/task-id-gen';

test('tasks without an explicit ID or hash retain their Memoose 3 identity', () => {
    const created = new Date('2026-01-01T00:00:00Z');
    expect(tId({
        type: 'pk-task',
        queue_id: 'test-fix-queue',
        payload: {entity_id: 'invoice-42'},
        status: 'scheduled',
        created_at: created,
        updated_at: created,
        execute_at: created,
    })).toBe('{task-id-gen}:03611a5de7714801ad32c565c982cb7d');
});
