import {retryPolicy} from './core/async/retry-utils';
import type {CronTask, ITaskStorageAdapter} from './adapters';

export async function migrateV1Tasks<ID>(
    store: ITaskStorageAdapter<ID>,
    rows: Iterable<CronTask<ID>> | AsyncIterable<CronTask<ID>>,
    options: {apply?: boolean; drained?: boolean; retries?: (task: CronTask<ID>) => number} = {},
) {
    if (options.apply && !options.drained) throw new Error('Drain v1 before applying the migration');
    const report = {scheduled: 0, processing: 0, terminal: 0, migrated: 0, existing: 0, unresolvedFlows: 0};
    for await (const row of rows) {
        if (row.revision) {
            report.existing++;
            continue;
        }
        if (row.status !== 'scheduled' && row.status !== 'processing') {
            report.terminal++;
            continue;
        }
        if (row.metadata?.flow_meta) {
            report.unresolvedFlows++;
            continue;
        }
        report[row.status]++;
        const count = Number(row.execution_stats?.retry_count ?? 0);
        const policy = retryPolicy(row, {retries: row.retries == null ? options.retries?.(row) : row.retries});
        if (row.id == null || !Number.isSafeInteger(count) || count < 0) {
            throw new Error('Invalid v1 task ' + row.id);
        }
        if (!options.apply) continue;
        const changed = await store.transition(row, {
            revision: crypto.randomUUID(),
            status: 'scheduled',
            durable: true,
            dispatch_id: crypto.randomUUID(),
            attempt_count: count,
            ...policy,
            execution_stats: {...row.execution_stats, retry_count: count},
        });
        if (!changed) throw new Error('Task changed during migration: ' + row.id);
        report.migrated++;
    }
    return report;
}
