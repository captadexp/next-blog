import {ITaskStorageAdapter, TaskStorageLifecycleConfig} from "./ITaskStorageAdapter.js";
import {CronTask} from "./types.js";
import {Logger, LogLevel} from "@supergrowthai/utils";
import {PrismaClient} from "@prisma/client/extension";
import type {ITaskLifecycleProvider} from "../core/lifecycle.js";

const logger = new Logger('PrismaAdapter', LogLevel.INFO);
const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;

// ---- Type utilities ----

/** A Prisma client that is guaranteed to have model delegate K. */
export type ClientWithModel<K extends keyof PrismaClient> =
    Pick<PrismaClient, K>;

/** Extract the entity (row) type from a model delegate. */
type EntityOf<D> =
    D extends { findUnique(args: any): Promise<infer U | null> } ? U :
        D extends { findFirst(args: any): Promise<infer U | null> } ? U :
            D extends { findMany(args?: any): Promise<(infer U)[]> } ? U :
                never;

/** Compile-time guard: model's entity must be compatible with the shape you require. */
type EnsureModelShape<Delegate, Needed> =
    EntityOf<Delegate> extends Needed ? unknown : never;

/**
 * Prisma task storage adapter for @supergrowthai/tq.
 *
 * @description Persists scheduled tasks to any Prisma model with status tracking.
 *

 *   or use a Kinesis-based solution with Redis lock provider.
 * @persistence Full - tasks stored in database until processed/expired
 * @requires Prisma client with a model matching CronTask structure
 *
 * @features
 * - Stale task recovery: tasks stuck in 'processing' for >2 days are reset
 * - Transaction support for batch updates
 * - Task expiration cleanup
 *
 * @typeParam TId - The ID type (string, number, etc.)
 * @typeParam K - The Prisma model key (e.g. 'scheduledTask')
 * @typeParam Msg - The task type extending CronTask<TId>
 *
 * @example
 * ```typescript
 * const adapter = new PrismaAdapter({
 *   prismaClient: prisma,
 *   messageModel: 'scheduledTask'
 * });
 * ```
 */
export class PrismaAdapter<
    TId = any,
    K extends keyof PrismaClient = never,
    Msg extends CronTask<TId> = CronTask<TId>
> implements ITaskStorageAdapter<TId> {
    private lifecycleProvider?: ITaskLifecycleProvider;
    private lifecycleMode: 'sync' | 'async' = 'async';

    constructor(
        private config: {
            prismaClient: ClientWithModel<K>;
            messageModel: K;
            /**
             * Phantom type param that enforces:
             *  - client has model K
             *  - entity type of client[K] extends Msg (which extends BaseMessage<TId>)
             * Do not pass at runtime.
             */
            _shapeCheck?: EnsureModelShape<PrismaClient[K], Msg> & (Msg extends CronTask<TId> & {
                id: TId
            } ? unknown : never);
        }
    ) {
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

    get prismaClient(): PrismaClient {
        return this.config.prismaClient;
    }

    get taskTableName(): string {
        return String(this.config.messageModel);
    }

    protected get delegate(): PrismaClient[K] {
        return this.config.prismaClient[this.config.messageModel];
    }

    /**
     * Persist tasks to the database as scheduled.
     *
     * **Default implementation:** Uses individual creates with duplicate detection
     * for maximum database compatibility (SQLite, Postgres, MySQL, etc.).
     *
     * **Performance note:** This is O(n) database round-trips. For high-throughput
     * scenarios (100+ tasks/batch), override this method with a batch implementation:
     *
     * @example PostgreSQL/MySQL optimization:
     * ```typescript
     * class OptimizedPrismaAdapter extends PrismaAdapter {
     *   async addTasksToScheduled(tasks) {
     *     if (!tasks.length) return [];
     *     await this.delegate.createMany({
     *       data: tasks.map(t => ({ ...t, id: t.id || this.generateId() })),
     *       skipDuplicates: true
     *     });
     *     return tasks;
     *   }
     * }
     * ```
     */
    async addTasksToScheduled(tasks: CronTask<TId>[]): Promise<CronTask<TId>[]> {
        if (!tasks.length) return [];

        return this.prismaClient.$transaction(tasks.map(task =>
            this.delegate.create({data: {...task, id: task.id ?? this.generateId(), updated_at: new Date()}})));
    }

    async scheduleTasks(tasks: CronTask<TId>[]) {
        return this.addTasksToScheduled(tasks);
    }

    async scan(queue: CronTask<TId>['queue_id'], status: CronTask<TId>['status'], limit: number, before?: Date): Promise<CronTask<TId>[]> {
        const field = status === 'scheduled' ? 'execute_at' : 'lease_until';
        return this.delegate.findMany({where: {queue_id: queue, status, ...(before ? {[field]: {lte: before}} : {})},
            orderBy: [{[field]: 'asc'}, {id: 'asc'}], take: limit});
    }

    async transition(task: CronTask<TId>, patch: Partial<CronTask<TId>>, guard?: 'live' | 'expired'): Promise<boolean> {
        if (task.id == null) throw new Error('Missing task identity');
        const now = new Date();
        const result = await this.delegate.updateMany({where: {
            id: task.id, status: task.status, revision: task.revision ?? null,
            ...(guard ? {lease_until: guard === 'live' ? {gt: now} : {lte: now}} : {})
        }, data: {...patch, updated_at: now}});
        return result.count === 1;
    }

    async markTasksAsProcessing(tasks: CronTask<TId>[], processingStartedAt: Date): Promise<void> {
        const taskIds = tasks.map(t => t.id).filter(Boolean);
        if (!taskIds.length) return;

        await this.delegate.updateMany({
            where: {id: {in: taskIds}, revision: null, status: {in: ['scheduled','processing']}},
            data: {
                status: 'processing',
                processing_started_at: processingStartedAt,
                updated_at: new Date()
            }
        });
    }

    async markTasksAsExecuted(tasks: CronTask<TId>[]): Promise<void> {
        const tasksWithIds = tasks.filter(t => t.id);
        if (!tasksWithIds.length) return;

        const now = new Date();
        const hasAnyResult = tasksWithIds.some(t => t.execution_result !== undefined);

        if (hasAnyResult) {
            // Any task carries a result → unified $transaction for entire batch (1 round-trip)
            await this.prismaClient.$transaction(
                tasksWithIds.map(t => this.delegate.updateMany({
                    where: {id: t.id, revision: null, status: {in: ['scheduled','processing']}},
                    data: {
                        status: 'executed',
                        updated_at: now,
                        ...(t.execution_result !== undefined && {execution_result: t.execution_result})
                    }
                }))
            );
        } else {
            // No results in batch → single updateMany (1 server op, 1 round-trip)
            await this.delegate.updateMany({
                where: {id: {in: tasksWithIds.map(t => t.id!)}, revision:null, status: {in:['scheduled','processing']}},
                data: {status: 'executed', updated_at: now}
            });
        }
    }

    async getTasksByIds(taskIds: TId[]): Promise<CronTask<TId>[]> {
        if (!taskIds.length) return [];

        return this.delegate.findMany({
            where: {id: {in: taskIds}}
        });
    }

    async updateTasks(updatesList: Array<{ id: TId; updates: Partial<CronTask<TId>> }>): Promise<void> {
        //fixme do we need a transaction. good but defo ?
        await this.prismaClient
            .$transaction(async (prisma) => {
                for (const {id, updates} of updatesList) {
                    await (prisma as any)[this.taskTableName]
                        .update({
                            where: {id: id, revision:null},
                            data: {...updates, updated_at: new Date()}
                        });
                }
            });
    }

    async upsertTasks(tasks: CronTask<TId>[]): Promise<void> {
        if (!tasks.length) return;

        const now = new Date();
        const delegate = this.delegate;

        await this.prismaClient.$transaction(async prisma => {
            const model = prisma[this.taskTableName];
            for (const task of tasks) {
                const id = task.id ?? this.generateId();
                await model.upsert({where: {id}, create: {...task, id, updated_at: now}, update: {}});
                await model.updateMany({where: {id, revision: null, status: {in:['scheduled','processing']}},
                    data: {status: task.status, execute_at: task.execute_at, execution_stats: task.execution_stats, updated_at: now}});
            }
        });
    }

    async getCleanupStats(): Promise<{ orphanedTasks: number; expiredTasks: number }> {
        const orphanedBefore = new Date(Date.now() - TWO_DAYS_MS);

        const [orphanedTasks, expiredTasks] = await Promise.all([
            this.delegate.count({
                where: {
                    status: 'processing',
                    processing_started_at: {lt: orphanedBefore}
                }
            }),
            this.delegate.count({
                where: {expires_at: {lt: new Date()}}
            })
        ]);

        return {orphanedTasks, expiredTasks};
    }

    async cleanupTasks(orphanedBefore: Date, expiredBefore: Date): Promise<void> {
        await this.delegate.deleteMany({where: {
            status: {in: ['executed', 'expired', 'discarded']}, expires_at: {lt: expiredBefore}
        }});
    }

    generateId(): TId {
        //needs to be overriden when prisma client is of mongodb
        return crypto.randomUUID() as TId;
    }

    async initialize(): Promise<void> {
    }

    async close(): Promise<void> {
    }
}
