import type {CronTask, ITaskStorageAdapter} from "../adapters";
import type {TerminalFailure} from './base/interfaces';
import {getEnvironmentQueueName} from "@supergrowthai/mq";

class TaskStore<ID> {

    constructor(readonly databaseAdapter: ITaskStorageAdapter<ID>) {
    }

    /**
     * Adds multiple tasks to the scheduled queue
     */
    async addTasksToScheduled(tasks: CronTask<ID>[], durable = false): Promise<CronTask<ID>[]> {
        if (!tasks.length) return [];

        const transformedTasks = tasks.map(task => ({
            ...task,
            queue_id: getEnvironmentQueueName(task.queue_id),
            status: task.status ?? 'scheduled',
            created_at: task.created_at ?? new Date(),
            updated_at: task.updated_at ?? new Date(),
            processing_started_at: task.processing_started_at ?? new Date(),
        }));

        if (durable) return this.databaseAdapter.scheduleTasks(transformedTasks);
        return await this.databaseAdapter.addTasksToScheduled(transformedTasks);
    }

    /**
     * Marks tasks as processing with current timestamp
     */
    async markTasksAsProcessing(tasks: CronTask<ID>[]): Promise<void> {
        await this.databaseAdapter.markTasksAsProcessing(tasks, new Date());
    }

    /**
     * Marks tasks as executed/completed
     */
    async markTasksAsExecuted(tasks: CronTask<ID>[]): Promise<void> {
        await this.databaseAdapter.markTasksAsExecuted(tasks);
    }

    async markTasksAsFailed(tasks: CronTask<ID>[], disposition?: TerminalFailure['disposition']): Promise<void> {
        const status = disposition === 'quarantine' ? 'quarantined' : disposition === 'discard' ? 'discarded' : 'failed';
        const tasksWithStatus = tasks.map((task): CronTask<ID> => ({
            ...task,
            status,
            ...(disposition === 'quarantine' ? {quarantined_at: new Date()} : {}),
            execution_stats: {
                ...(task.execution_stats || {}),
                failed_at: new Date()
            }
        }));
        await this.databaseAdapter.upsertTasks(tasksWithStatus);
    }

    /**
     * Marks tasks as successful/completed
     */
    async markTasksAsSuccess(tasks: CronTask<ID>[]): Promise<void> {
        await this.databaseAdapter.markTasksAsExecuted(tasks);
    }

    /**
     * Marks tasks as ignored with proper task context
     */
    async markTasksAsIgnored(tasks: CronTask<ID>[]): Promise<void> {
        const tasksWithStatus = tasks.map(task => ({
            ...task,
            status: 'ignored' as const,
            execution_stats: {
                ...(task.execution_stats || {}),
                error: 'No executor found for task type',
                ignored_reason: 'unknown_executor',
                ignored_at: new Date()
            }
        }));

        await this.databaseAdapter.upsertTasks(tasksWithStatus);
    }

    /**
     * Updates multiple tasks with specific updates
     */
    async updateTasks(updates: Array<{ id: ID; updates: Partial<CronTask<ID>> }>): Promise<void> {
        await this.databaseAdapter.updateTasks(updates);
    }

    /**
     * Gets tasks by their IDs
     */
    async getTasksByIds(taskIds: ID[]): Promise<CronTask<ID>[]> {
        return await this.databaseAdapter.getTasksByIds(taskIds);
    }

    /**
     * Gets cleanup statistics
     */
    async getCleanupStats(): Promise<{ orphanedTasks: number; expiredTasks: number }> {
        return await this.databaseAdapter.getCleanupStats();
    }

    /**
     * Cleans up orphaned and expired tasks
     */
    async cleanupTasks(): Promise<void> {
        const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
        const now = new Date();

        await this.databaseAdapter.cleanupTasks(twoDaysAgo, now);
    }

    async updateTasksForRetry(tasks: CronTask<ID>[]): Promise<void> {
        await this.databaseAdapter.upsertTasks(tasks);
    }

}

export {TaskStore};
