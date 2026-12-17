import type {QueueName} from '@supergrowthai/mq';
import type {CronTask, ITaskStorageAdapter} from '../adapters';
import type {ExhaustionPolicy} from './base/interfaces';
import {terminalFailurePatch} from './async/retry-utils';

type Task<ID> = CronTask<ID>;
type Patch<ID> = Partial<Task<ID>>;
type Event = 'dispatch_failed' | 'recovered' | 'stalled' | 'quarantined';

export class MatureTaskScheduler<ID> {
    private running = new Map<QueueName, Promise<number>>();

    constructor(
        private readonly store: ITaskStorageAdapter<ID>,
        private readonly publish: (task: Task<ID>) => Promise<void>,
        private readonly finalize: (task: Task<ID>) => Promise<void>,
        private readonly notify: (type: Event, task: Task<ID>, error?: unknown) => void,
        private readonly dispatchLeaseMs: number,
        private readonly onExhausted?: (task: Task<ID>) => ExhaustionPolicy | undefined,
    ) {}

    async runOnce(queue: QueueName, limit: number, signal?: AbortSignal): Promise<void> {
        await this.runCountedPass(queue, limit, signal);
    }

    runCountedPass(queue: QueueName, limit: number, signal?: AbortSignal): Promise<number> {
        const active = this.running.get(queue);
        if (active) return active;
        const work = this.poll(queue, limit, signal).finally(() => this.running.delete(queue));
        this.running.set(queue, work);
        return work;
    }

    async drain() {
        await Promise.allSettled([...this.running.values()]);
    }

    private async poll(queue: QueueName, limit: number, signal?: AbortSignal) {
        const now = new Date();
        let visited = 0;
        const errors: unknown[] = [];
        for (const status of ['processing', 'finalizing', 'dispatched', 'scheduled'] as const) {
            if (signal?.aborted) break;
            const candidates = await this.store.scan(queue, status, limit, status === 'scheduled' ? new Date() : now);
            visited += candidates.length;
            for (const task of candidates) {
                if (signal?.aborted) break;
                try {
                    if (status === 'processing') await this.recover(task);
                    else if (status === 'finalizing') await this.finalize(task);
                    else await this.dispatch(task);
                } catch (error) {
                    errors.push(error);
                    this.notify('dispatch_failed', task, error);
                }
            }
        }
        if (errors.length) throw new AggregateError(errors, 'Scheduler operations failed');
        return visited;
    }

    private async recover(task: Task<ID>) {
        const {attempt_count: attempts, retries} = task;
        if (attempts === undefined || retries === undefined) throw new Error('Missing persisted retry budget');
        const exhausted = attempts > retries;
        const patch: Patch<ID> = {
            revision: crypto.randomUUID(),
            execute_at: new Date(),
            lease_until: new Date(),
            status: exhausted ? 'finalizing' : 'scheduled',
            dispatch_id: crypto.randomUUID(),
            execution_stats: {...task.execution_stats, retry_count: attempts, last_error: 'Execution lease expired'},
            ...(exhausted ? terminalFailurePatch(task, this.onExhausted?.(task), new Date()) : {}),
        };
        if (!(await this.store.transition(task, patch, 'expired'))) return;
        this.notify('stalled', task);
        if (exhausted) await this.finalize(Object.assign({}, task, patch));
        else this.notify('recovered', task);
    }

    async dispatch(task: Task<ID>) {
        const expired = task.expires_at && task.expires_at <= new Date();
        const patch: Patch<ID> = {
            status: expired ? 'expired' : 'dispatched',
            revision: crypto.randomUUID(),
            dispatch_id: task.dispatch_id ?? crypto.randomUUID(),
            lease_until: new Date(Date.now() + this.dispatchLeaseMs),
        };
        if (
            !(await this.store.transition(task, patch, task.status === 'dispatched' ? 'expired' : undefined)) ||
            expired
        )
            return;
        const claimed = Object.assign({}, task, patch);
        try {
            await this.publish({...claimed, status: 'scheduled'});
        } catch (error) {
            await this.store.transition(claimed, {
                status: 'scheduled',
                execute_at: new Date(Date.now() + 1000),
                revision: crypto.randomUUID(),
            });
            throw error;
        }
    }
}
