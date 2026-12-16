import {ITaskStorageAdapter, TaskStorageLifecycleConfig} from "./ITaskStorageAdapter";
import {CronTask} from "./types";
import type {ITaskLifecycleProvider} from "../core/lifecycle.js";

/**
 * In-memory task storage adapter for @supergrowthai/tq.
 *
 * @description Stores scheduled tasks in memory using a Map.
 * Data is lost on process restart - use for development and testing only.
 *
 * @use-case Development, testing, and prototyping
 * @multi-instance NOT SAFE - data is not shared between processes
 * @persistence NONE - all tasks lost on restart
 *
 * @features
 * - Fast in-memory operations
 * - Simple cleanup implementation
 * - Auto-generated string IDs
 *
 * @example
 * ```typescript
 * const adapter = new InMemoryAdapter();
 * const taskHandler = new TaskHandler(queue, taskQueue, adapter, cache);
 * ```
 */
class InMemoryAdapter implements ITaskStorageAdapter<string> {
    private scheduledTasks: Map<string, CronTask<string>> = new Map();
    private lifecycleProvider?: ITaskLifecycleProvider;
    private lifecycleMode: 'sync' | 'async' = 'async';

    setLifecycleConfig(config: TaskStorageLifecycleConfig): void {
        this.lifecycleProvider = config.lifecycleProvider;
        this.lifecycleMode = config.mode || 'async';
    }

    private emitLifecycleEvent<T>(
        callback: ((ctx: T) => void | Promise<void>) | undefined,
        ctx: T
    ): void {
        if (!callback) return;
        try {
            const result = callback(ctx);
            if (result instanceof Promise) {
                result.catch(err => console.error(`[TQ] Lifecycle callback error: ${err}`));
            }
        } catch (err) {
            console.error(`[TQ] Lifecycle callback error: ${err}`);
        }
    }

    async addTasksToScheduled(tasks: CronTask<string>[]): Promise<CronTask<string>[]> {
        const addedTasks = tasks.map(task => {
            const id = task.id || this.generateId();
            const taskWithId = {...task, id};
            this.scheduledTasks.set(id, taskWithId);
            return taskWithId;
        });
        return addedTasks;
    }

    async scheduleTasks(tasks: CronTask<string>[]): Promise<CronTask<string>[]> {
        const prepared = tasks.map(task => ({...task, id: task.id ?? this.generateId()}));
        const ids = prepared.map(task => task.id);
        if (new Set(ids).size !== ids.length || ids.some(id => this.scheduledTasks.has(id))) {
            throw new Error('Duplicate scheduled task ID');
        }
        return this.addTasksToScheduled(prepared);
    }

    async scan(queue: CronTask<string>['queue_id'], status: CronTask<string>['status'], limit: number, before?: Date): Promise<CronTask<string>[]> {
        const field = status === 'scheduled' ? 'execute_at' : 'lease_until';
        return [...this.scheduledTasks.values()].filter(t => t.queue_id === queue && t.status === status &&
            (!before || (t[field] && t[field]! <= before)))
            .sort((a,b) => Number(a[field]) - Number(b[field])).slice(0, limit).map(t => ({...t}));
    }

    async transition(task: CronTask<string>, patch: Partial<CronTask<string>>, guard?: 'live' | 'expired'): Promise<boolean> {
        if (task.id == null) throw new Error('Missing task identity');
        const now = new Date();
        const current = this.scheduledTasks.get(task.id);
        if (!current || current.status !== task.status || current.revision !== task.revision) return false;
        if (guard && (!current.lease_until || (current.lease_until > now) !== (guard === 'live'))) return false;
        this.scheduledTasks.set(task.id, {...current, ...patch, updated_at: now} as CronTask<string>);
        return true;
    }

    async markTasksAsProcessing(tasks: CronTask<string>[], processingStartedAt: Date): Promise<void> {
        for (const task of tasks) {
            const existingTask = this.scheduledTasks.get(task.id!);
            if (existingTask && !existingTask.revision && ['scheduled','processing'].includes(existingTask.status)) {
                existingTask.status = 'processing';
                existingTask.processing_started_at = processingStartedAt;
                this.scheduledTasks.set(task.id!, existingTask);
            }
        }
    }

    async markTasksAsExecuted(tasks: CronTask<string>[]): Promise<void> {
        for (const task of tasks) {
            const existingTask = this.scheduledTasks.get(task.id!);
            if (existingTask && !existingTask.revision && ['scheduled','processing'].includes(existingTask.status)) {
                existingTask.status = 'executed';
                existingTask.execute_at = new Date();
                if (task.execution_result !== undefined) {
                    existingTask.execution_result = task.execution_result;
                }
                this.scheduledTasks.set(task.id!, existingTask);
            }
        }
    }

    async getTasksByIds(taskIds: string[]): Promise<CronTask<string>[]> {
        return taskIds.map(id => this.scheduledTasks.get(id)).filter(Boolean).map(t => ({...t})) as CronTask<string>[];
    }

    async updateTasks(updates: Array<{ id: string; updates: Partial<CronTask<string>> }>): Promise<void> {
        for (const {id, updates: taskUpdates} of updates) {
            const task = this.scheduledTasks.get(id);
            if (task && !task.revision) {
                Object.assign(task, taskUpdates);
                this.scheduledTasks.set(id, task);
            }
        }
    }

    async upsertTasks(tasks: CronTask<string>[]): Promise<void> {
        for (const task of tasks) {
            const id = task.id || this.generateId();
            const existing = this.scheduledTasks.get(id);
            if (existing) {
                if (existing.revision || !['scheduled','processing'].includes(existing.status)) continue;
                Object.assign(existing, {
                    status: task.status,
                    execute_at: task.execute_at,
                    execution_stats: task.execution_stats,
                    updated_at: new Date()
                });
            } else {
                this.scheduledTasks.set(id, {...task, id});
            }
        }
    }

    async getCleanupStats(): Promise<{ orphanedTasks: number; expiredTasks: number }> {
        let orphanedTasks = 0;
        let expiredTasks = 0;
        const now = Date.now();

        for (const task of Array.from(this.scheduledTasks.values())) {
            if (task.status === 'processing' && task.processing_started_at && (now - task.processing_started_at.getTime()) > 300000) {
                orphanedTasks++;
            }
            if (task.expires_at && now > task.expires_at.getTime()) {
                expiredTasks++;
            }
        }

        return {orphanedTasks, expiredTasks};
    }

    async cleanupTasks(orphanedBefore: Date, expiredBefore: Date): Promise<void> {
        for (const [id, task] of Array.from(this.scheduledTasks.entries())) {
            const shouldDelete = ['executed', 'discarded', 'expired'].includes(task.status) &&
                task.expires_at && task.expires_at < expiredBefore;

            if (shouldDelete) {
                this.scheduledTasks.delete(id);
            }
        }
    }

    async initialize(): Promise<void> {
        // No initialization needed for memory adapter
    }

    async close(): Promise<void> {
        this.scheduledTasks.clear();
    }

    generateId(): string {
        return `${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    }

}

export {InMemoryAdapter}
