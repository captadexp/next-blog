import {CronTask} from "./types.js";
import type {ITaskLifecycleProvider} from "../core/lifecycle.js";

/**
 * Lifecycle configuration for task storage adapters
 */
export interface TaskStorageLifecycleConfig {
    lifecycleProvider?: ITaskLifecycleProvider;
    mode?: 'sync' | 'async';
}

/**
 * Database adapter interface for task storage operations
 * @template ID - The type of the ID used for tasks (e.g., ObjectId, string, number)
 */
export interface ITaskStorageAdapter<ID = any> {
    /**
     * Set lifecycle provider for task events
     */
    setLifecycleConfig(config: TaskStorageLifecycleConfig): void;

    /**
     * Add tasks to the scheduled collection
     */
    addTasksToScheduled(tasks: CronTask<ID>[]): Promise<CronTask<ID>[]>;

    scheduleTasks(tasks: CronTask<ID>[]): Promise<CronTask<ID>[]>;

    scan(queue: CronTask<ID>['queue_id'], status: CronTask<ID>['status'], limit: number, before?: Date): Promise<CronTask<ID>[]>;
    transition(task: CronTask<ID>, patch: Partial<CronTask<ID>>, guard?: 'live' | 'expired'): Promise<boolean>;

    /**
     * Update task status to processing
     */
    markTasksAsProcessing(tasks: CronTask<ID>[], processingStartedAt: Date): Promise<void>;

    /**
     * Update task status to executed
     */
    markTasksAsExecuted(tasks: CronTask<ID>[]): Promise<void>;

    /**
     * Get tasks by IDs
     */
    getTasksByIds(taskIds: ID[]): Promise<CronTask<ID>[]>;

    /**
     * Update multiple tasks
     */
    updateTasks(updates: Array<{ id: ID; updates: Partial<CronTask<ID>> }>): Promise<void>;

    /**
     * Upsert tasks - insert if not exists, update if exists.
     */
    upsertTasks(tasks: CronTask<ID>[]): Promise<void>;

    /**
     * Get stats for cleanup
     */
    getCleanupStats(): Promise<{
        orphanedTasks: number;
        expiredTasks: number;
    }>;

    /**
     * Clean up orphaned and expired tasks
     */
    cleanupTasks(orphanedBefore: Date, expiredBefore: Date): Promise<void>;

    /**
     * Initialize database connection
     */
    initialize(): Promise<void>;

    /**
     * Close database connection
     */
    close(): Promise<void>;

    /**
     * Storage specific id generator
     */
    generateId(): ID
}
