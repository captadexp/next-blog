import {Collection, ObjectId} from "mongodb";
import {ITaskStorageAdapter, TaskStorageLifecycleConfig} from "./ITaskStorageAdapter.js";
import {CronTask} from "./types.js";
import {Logger, LogLevel} from "@supergrowthai/utils";
import type {ITaskLifecycleProvider} from "../core/lifecycle.js";
import {randomUUID} from 'node:crypto';
import type {QueueName} from '@supergrowthai/mq';
const logger = new Logger('MongoDbAdapter', LogLevel.INFO);

const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * Convert MongoDB document with _id to CronTask with id
 */
function toPublicTask<T>({_id, ...rest}: Omit<CronTask<T>, 'id'> & { _id: T }): CronTask<T> {
    return {...rest, id: _id} as CronTask<T>;
}

/**
 * MongoDB task storage adapter for @supergrowthai/tq.
 *
 * @description Persists scheduled tasks to MongoDB collection with status tracking.
 * Uses application-level locking designed for single-instance deployments.
 *
 * @use-case Single-instance production deployments
 * @multi-instance NOT SAFE - designed for single-instance use.
 *   For multi-instance deployments, implement a distributed locking strategy
 *   or use a Kinesis-based solution with Redis lock provider.
 * @persistence Full - tasks stored in MongoDB until processed/expired
 * @requires MongoDB connection via abstract `collection` getter
 *
 * @features
 * - Stale task recovery: tasks stuck in 'processing' for >2 days are reset
 * - Bulk operations for efficiency
 * - Task expiration cleanup
 *
 * @example
 * ```typescript
 * class MyTaskStorage extends MongoDbAdapter {
 *   get collection() { return db.collection('scheduled_tasks'); }
 * }
 * const adapter = new MyTaskStorage();
 * ```
 */
export abstract class MongoDbAdapter implements ITaskStorageAdapter<ObjectId> {
    private lifecycleProvider?: ITaskLifecycleProvider;
    private lifecycleMode: 'sync' | 'async' = 'async';

    protected constructor() {
    }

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
                result.catch(err => logger.error(`[TQ] Lifecycle callback error: ${err}`));
            }
        } catch (err) {
            logger.error(`[TQ] Lifecycle callback error: ${err}`);
        }
    }

    abstract get collection(): Promise<Collection<Omit<CronTask<ObjectId>, 'id'> & { _id?: ObjectId; }>> ;

    async addTasksToScheduled(tasks: CronTask<ObjectId>[]): Promise<CronTask<ObjectId>[]> {
        if (!tasks.length) return [];

        const collection = await this.collection;

        const transformedTasks = tasks.map(({id, ...task}) => ({
            ...task, _id: id ?? this.generateId(), updated_at: new Date()
        }));

        try {
            await collection.insertMany(transformedTasks, {ordered: false});
            return transformedTasks.map(toPublicTask);
        } catch (error: unknown) {
            if (error && typeof error === 'object' && 'writeErrors' in error) {
                const mongoError = error as { writeErrors: Array<{ index: number }> };
                const successfulTasks = transformedTasks.filter((_, index) =>
                    !mongoError.writeErrors.some((e) => e.index === index)
                );
                return successfulTasks.map(toPublicTask);
            }
            throw error;
        }
    }

    async scheduleTasks(tasks: CronTask<ObjectId>[]): Promise<CronTask<ObjectId>[]> {
        const inserted = await this.addTasksToScheduled(tasks);
        if (inserted.length !== tasks.length) throw new Error('Some scheduled tasks were not persisted');
        return inserted;
    }

    async scan(queue: CronTask<ObjectId>['queue_id'], status: CronTask<ObjectId>['status'], limit: number, before?: Date): Promise<CronTask<ObjectId>[]> {
        const field = status === 'scheduled' ? 'execute_at' : 'lease_until';
        const rows = await (await this.collection).find({queue_id: queue, status,
            ...(before ? {[field]: {$lte: before}} : {})}).sort({[field]: 1, _id: 1}).limit(limit).toArray();
        return rows.map(toPublicTask);
    }

    async transition(task: CronTask<ObjectId>, patch: Partial<CronTask<ObjectId>>, guard?: 'live' | 'expired'): Promise<boolean> {
        if (task.id == null) throw new Error('Missing task identity');
        const now = new Date();
        const result = await (await this.collection).updateOne({
            _id: task.id, status: task.status, revision: task.revision ?? {$exists: false},
            ...(guard ? {lease_until: guard === 'live' ? {$gt: now} : {$lte: now}} : {})
        }, {$set: {...patch, updated_at: now}});
        return result.matchedCount === 1;
    }

    async markTasksAsProcessing(tasks: CronTask<ObjectId>[], processingStartedAt: Date): Promise<void> {
        const collection = await this.collection;
        const taskIds = tasks.map(t => t.id).filter(Boolean) as ObjectId[];

        await collection.updateMany(
            {_id: {$in: taskIds}, revision: {$exists: false}, status: {$in: ['scheduled', 'processing']}},
            {
                $set: {
                    status: 'processing',
                    processing_started_at: processingStartedAt,
                    updated_at: new Date()
                }
            }
        );
    }

    async markTasksAsExecuted(tasks: CronTask<ObjectId>[]): Promise<void> {
        const collection = await this.collection;
        const tasksWithIds = tasks.filter(t => t.id);
        if (!tasksWithIds.length) return;

        const now = new Date();
        const hasAnyResult = tasksWithIds.some(t => t.execution_result !== undefined);

        if (hasAnyResult) {
            // Any task carries a result → unified bulkWrite for entire batch (1 round-trip)
            const bulkOps = tasksWithIds.map(t => ({
                updateOne: {
                    filter: {_id: t.id!, revision: {$exists: false}, status: {$in: ['scheduled' as const, 'processing' as const]}},
                    update: {
                        $set: {
                            status: 'executed' as const,
                            updated_at: now,
                            ...(t.execution_result !== undefined && {execution_result: t.execution_result})
                        }
                    }
                }
            }));
            await collection.bulkWrite(bulkOps, {ordered: false});
        } else {
            // No results in batch → single updateMany (1 server op, 1 round-trip)
            await collection.updateMany(
                {_id: {$in: tasksWithIds.map(t => t.id!)}, revision: {$exists: false}, status: {$in: ['scheduled', 'processing']}},
                {$set: {status: 'executed', updated_at: now}}
            );
        }
    }

    async getTasksByIds(taskIds: ObjectId[]): Promise<CronTask<ObjectId>[]> {
        const collection = await this.collection;

        return collection
            .find({_id: {$in: taskIds}})
            .toArray()
            .then(result => result.map(toPublicTask));
    }

    async getCleanupStats(): Promise<{ orphanedTasks: number; expiredTasks: number }> {
        const collection = await this.collection;

        const orphanedBefore = new Date(Date.now() - TWO_DAYS_MS);
        const orphanedTasks = await collection.countDocuments({
            status: 'processing',
            processing_started_at: {$lt: orphanedBefore}
        });

        const expiredTasks = await collection.countDocuments({
            expires_at: {$lt: new Date()}
        });

        return {orphanedTasks, expiredTasks};
    }

    async cleanupTasks(orphanedBefore: Date, expiredBefore: Date): Promise<void> {
        const collection = await this.collection;

        await collection.deleteMany({status: {$in: ['executed', 'expired', 'discarded']}, expires_at: {$lt: expiredBefore}});
    }

    async updateTasks(updates: Array<{ id: ObjectId; updates: Partial<CronTask<ObjectId>> }>): Promise<void> {
        const collection = await this.collection;

        const bulkOps = updates.map(({id, updates}) => ({
            updateOne: {
                filter: {_id: id, revision: {$exists:false}},
                update: {
                    $set: {
                        ...updates,
                        updated_at: new Date()
                    }
                }
            }
        }));

        if (bulkOps.length > 0) {
            // ordered: false allows remaining ops to continue if one fails (e.g., duplicate key)
            await collection.bulkWrite(bulkOps, {ordered: false});
        }
    }

    async upsertTasks(tasks: CronTask<ObjectId>[]): Promise<void> {
        if (!tasks.length) return;
        const collection = await this.collection;
        const now = new Date();

        const prepared = tasks.map(task => ({...task, id: task.id ?? this.generateId()}));
        await collection.bulkWrite(prepared.map(task => {
            const {id, ...stored} = task;
            return {updateOne: {filter: {_id: id}, update: {$setOnInsert: {...stored, _id: id}}, upsert: true}};
        }), {ordered: false});
        await collection.bulkWrite(prepared.map(task => ({
            updateOne: {
                filter: {_id: task.id, revision: {$exists: false}, status: {$in: ['scheduled', 'processing']}},
                update: {$set: {status: task.status, execute_at: task.execute_at, execution_stats: task.execution_stats, updated_at: now}},
            },
        })), {ordered: false});
    }

    generateId() {
        return new ObjectId();
    }

    async close() {
    }

    async initialize() {
    }

}
