import {getEnvironmentQueueName, type BatchOutcome} from '@supergrowthai/mq';
import {executionKey} from '../utils/task-id-gen';
import {MatureTaskScheduler} from './MatureTaskScheduler';
import {computeRetryDecision, retryPolicy, terminalFailurePatch} from './async/retry-utils';
import type {ITaskLockProvider, TaskLease} from './locks';
import type {IBaseExecutor} from './base/interfaces';
import {TaskStore} from "./TaskStore.js";
import {Logger, LogLevel} from "@supergrowthai/utils"
import {TaskRunner} from "./TaskRunner.js";
import {getEnabledQueues} from "./environment.js";
import type {MessageConsumer} from "@supergrowthai/mq";
import {IMessageQueue, QueueName} from "@supergrowthai/mq";
import type {MessageMetadata} from "@supergrowthai/mq";
import {ProcessedTaskResult} from "./task-processor-types.js";
import {CronTask, ITaskStorageAdapter} from "../adapters";
import {TaskQueuesManager} from "./TaskQueuesManager";
import {IAsyncTaskManager} from "./async/async-task-manager";
import {
    ITaskNotificationProvider,
    TaskQueueStats
} from "./ITaskNotificationProvider.js";
import type {
    ITaskLifecycleProvider,
    IWorkerLifecycleProvider,
    TaskContext,
    TaskHandlerConfig,
    WorkerInfo,
    WorkerStats,
    ConsumerInfo,
    ConsumerStats
} from "./lifecycle.js";
import type {IEntityProjectionProvider, EntityTaskProjection} from "./entity/IEntityProjectionProvider.js";
import {buildProjection, syncProjections} from "./entity/IEntityProjectionProvider.js";
import {FlowMiddleware} from "./flow/FlowMiddleware.js";
import * as os from "os";
import {isDeepStrictEqual} from 'node:util';

const STATS_THRESHOLD = parseInt(process.env.TQ_STATS_THRESHOLD || '1000');
const FAILURE_THRESHOLD = parseInt(process.env.TQ_STATS_FAILURE_THRESHOLD || '100');
const INSTANCE_ID = process.env.INSTANCE_ID || 'unknown';
const DEFAULT_EXECUTION_TIMEOUT_MS = 600000;

export interface TaskHandlerOptions<ID> extends TaskHandlerConfig {
    messageQueue: IMessageQueue<ID>;
    taskQueuesManager: TaskQueuesManager<ID>;
    storage: ITaskStorageAdapter<ID>;
    lockProvider?: ITaskLockProvider;
    notificationProvider?: ITaskNotificationProvider;
    asyncTaskManager?: IAsyncTaskManager<unknown, ID>;
    queues?: Record<string, {concurrency?: number; batchSize?: number}>;
    defaults?: Pick<IBaseExecutor<ID>, 'durable' | 'lock' | 'retries' | 'retryDelayMs'>;
    pollIntervalMs?: number;
    schedulerMode?: 'automatic' | 'manual';
    dispatchLeaseMs?: number;
    shutdownTimeoutMs?: number;
}

export class TaskHandler<ID> {
    private readonly logger: Logger;
    private taskRunner: TaskRunner<ID>;
    private readonly taskStore: TaskStore<ID>;
    private matureTaskTimer: NodeJS.Timeout | null = null;
    private heartbeatTimer: NodeJS.Timeout | null = null;
    private readonly config: TaskHandlerConfig;
    private readonly flowMiddleware?: FlowMiddleware<ID>;

    // Worker info
    private readonly workerId: string;
    private readonly workerStartedAt: Date;
    private enabledQueues: string[] = [];
    private workerStarted = false;

    // Worker stats
    private workerStats: WorkerStats = {
        tasks_processed: 0,
        tasks_succeeded: 0,
        tasks_failed: 0,
        avg_processing_ms: 0,
        current_task: undefined
    };
    private totalProcessingMs = 0;

    private readonly queueStats = new Map<QueueName, {
        success: number;
        failed: number;
        async: number;
        ignored: number;
    }>();

    // Consumer tracking (per consumer_id)
    private readonly consumerStatsMap = new Map<string, ConsumerStats & { started_at: Date }>();

    private readonly messageQueue: IMessageQueue<ID>;
    private readonly taskQueuesManager: TaskQueuesManager<ID>;
    private readonly databaseAdapter: ITaskStorageAdapter<ID>;
    private readonly notificationProvider?: ITaskNotificationProvider;
    private readonly scheduler: MatureTaskScheduler<ID>;
    private drainOperation?: {done: Promise<void>; maxPasses: number};
    private readonly drainErrors: Error[] = [];
    private closing?: Promise<void>;
    private readonly stop = new AbortController();
    private readonly queueLimits = new Map<QueueName, {concurrency?: number; batchSize?: number}>();
    private readonly paused = new Set<QueueName>();
    private readonly inFlight = new Set<Promise<unknown>>();
    private readonly active = new Map<QueueName, Set<Promise<unknown>>>();
    private readonly asyncCounts = new Map<string, number>();
    private readonly consumers = new Set<QueueName>();

    private readonly pollIntervalMs: number;
    private readonly dispatchLeaseMs: number;
    private readonly shutdownTimeoutMs: number;

    constructor(private readonly options: TaskHandlerOptions<ID>) {
        const {messageQueue, taskQueuesManager, storage: databaseAdapter} = options;
        const {pollIntervalMs = 1000, dispatchLeaseMs = 30000, shutdownTimeoutMs = 30000} = options;
        this.pollIntervalMs = pollIntervalMs;
        this.dispatchLeaseMs = dispatchLeaseMs;
        this.shutdownTimeoutMs = shutdownTimeoutMs;
        this.messageQueue = messageQueue;
        this.taskQueuesManager = taskQueuesManager;
        this.databaseAdapter = databaseAdapter;
        this.notificationProvider = options.notificationProvider;
        this.config = options;
        this.scheduler = new MatureTaskScheduler(databaseAdapter,
            task => messageQueue.addMessages(task.queue_id, [task]),
            task => this.finalize(task),
            (type, task, error) => this.event(type, task, error),
            dispatchLeaseMs, task => this.policy(task).onExhausted);
        const {queues = {}} = options;
        for (const [name, limits] of Object.entries(queues)) {
            this.queueLimits.set(getEnvironmentQueueName(name as QueueName), limits);
            for (const n of [limits.concurrency, limits.batchSize]) {
                if (n !== undefined && (!Number.isSafeInteger(n) || n < 1)) throw new Error('Invalid queue capacity');
            }
        }
        for (const n of [options.pollIntervalMs, options.dispatchLeaseMs, options.shutdownTimeoutMs,
            ...(typeof options.defaults?.durable === 'object' ? [options.defaults.durable.executionTimeoutMs, options.defaults.durable.leaseTimeoutMs] : []),
            ...(typeof options.defaults?.lock === 'object' ? [options.defaults.lock.ttlMs] : [])]) {
            if (n !== undefined && (!Number.isSafeInteger(n) || n < 1)) throw new Error('Invalid scheduler interval');
        }
        this.logger = new Logger('TaskHandler', LogLevel.INFO);

        // Initialize worker identity
        this.workerId = `${os.hostname()}-${process.pid}-${Date.now()}`;
        this.workerStartedAt = new Date();

        this.taskStore = new TaskStore<ID>(databaseAdapter);

        if (this.config.flowLifecycleProvider && !this.config.flowBarrierProvider) {
            throw new Error('[TQ] flowLifecycleProvider requires flowBarrierProvider — flow lifecycle events need flow orchestration enabled');
        }

        // Assemble FlowMiddleware internally — all deps provided at construction, no mutable setter
        this.flowMiddleware = this.config.flowBarrierProvider
            ? new FlowMiddleware<ID>(
                this.config.flowBarrierProvider,
                databaseAdapter.generateId.bind(databaseAdapter),
                this.config.flowLifecycleProvider,
                this.workerId,
            )
            : undefined;

        this.taskRunner = new TaskRunner<ID>({
            messageQueue,
            taskQueue: taskQueuesManager,
            taskStore: this.taskStore,

            generateId: databaseAdapter.generateId.bind(databaseAdapter),
            lifecycleProvider: this.config.lifecycleProvider,
            lifecycleConfig: this.config.lifecycle,
            entityProjection: this.config.entityProjection,
            entityProjectionConfig: this.config.entityProjectionConfig,
            flowMiddleware: this.flowMiddleware,
            flowLifecycleProvider: this.config.flowLifecycleProvider,
            workerId: this.workerId,
        });
    }

    // ============ Lifecycle Event Helpers ============

    private get lifecycleProvider(): ITaskLifecycleProvider | undefined {
        return this.config.lifecycleProvider;
    }

    private get workerProvider(): IWorkerLifecycleProvider | undefined {
        return this.config.workerProvider;
    }

    private get entityProjectionProvider(): IEntityProjectionProvider | undefined {
        return this.config.entityProjection;
    }

    /**
     * Validate and sanitize log_context on a task (RFC-005).
     * - >10 keys: truncate to first 10 alphabetically, warn
     * - >1024 bytes total: drop entire context, warn
     */
    private validateLogContext(task: CronTask<ID>): CronTask<ID> {
        const logCtx = task.metadata?.log_context;
        if (!logCtx) return task;

        let validatedCtx = logCtx;
        const keys = Object.keys(logCtx).sort();

        // Truncate to 10 keys
        if (keys.length > 10) {
            this.logger.warn(`[TQ] log_context has ${keys.length} keys (max 10), truncating for task type ${task.type}`);
            const truncated: Record<string, string> = {};
            for (let i = 0; i < 10; i++) truncated[keys[i]] = logCtx[keys[i]];
            validatedCtx = truncated;
        }

        // Check total size (1KB limit)
        const serialized = JSON.stringify(validatedCtx);
        if (serialized.length > 1024) {
            this.logger.warn(`[TQ] log_context exceeds 1KB (${serialized.length} chars), dropping for task type ${task.type}`);
            const {log_context: _, ...restMeta} = task.metadata!;
            return {...task, metadata: Object.keys(restMeta).length > 0 ? (restMeta as MessageMetadata) : undefined} as CronTask<ID>;
        }

        if (validatedCtx !== logCtx) {
            return {...task, metadata: {...task.metadata, log_context: validatedCtx}};
        }
        return task;
    }

    private policy(task: CronTask<ID>): Partial<IBaseExecutor<ID>> {
        const executor = this.taskQueuesManager.getExecutor(task.queue_id, task.type);
        return {...this.options.defaults, ...executor};
    }

    private event(type: Parameters<NonNullable<ITaskLifecycleProvider['onReliabilityEvent']>>[0]['type'], task: CronTask<ID>, error?: unknown) {
        if ((this.drainOperation || (this.options.schedulerMode === 'manual' && this.canDrain)) &&
            (type === 'quarantined' || type === 'retry' || type === 'dispatch_failed' || type === 'lease_lost')) {
            this.drainErrors.push(new Error(`Task ${task.id} (${task.type}): ${type}`, {
                cause: error === undefined ? task.execution_stats?.last_error : error
            }));
        }
        this.emitLifecycleEvent(this.lifecycleProvider?.onReliabilityEvent, {
            type, queue: task.queue_id, id: String(task.id), attempt: task.attempt_count ?? 0, error
        });
    }

    private requireFlowSupport(task: CronTask<ID>) {
        if (task.metadata?.flow_meta && !this.flowMiddleware) throw new Error('Flow barrier provider required');
    }

    async addTasks(tasks: CronTask<ID>[]) {
        await this.submit(tasks);
    }

    private async submitOnce(task: CronTask<ID>, origin: string) {
        if (task.id == null) throw new Error('Recoverable submission requires a task ID');
        this.requireFlowSupport(task);
        const matches = (existing: CronTask<ID>) => existing.origin_id === origin &&
            existing.queue_id === getEnvironmentQueueName(task.queue_id) && existing.type === task.type;
        const [existing] = await this.databaseAdapter.getTasksByIds([task.id]);
        if (existing) {
            if (!matches(existing)) throw new Error('Conflicting durable task identity');
            return;
        }
        try {
            await this.submit([{...task, durable: true}], origin);
        } catch (error) {
            const [saved] = await this.databaseAdapter.getTasksByIds([task.id]);
            if (!saved || !matches(saved)) throw error;
        }
    }

    private async submit(tasks: CronTask<ID>[], origin?: string) {
        const batches = new Map<QueueName, CronTask<ID>[]>();
        const scheduled: CronTask<ID>[] = [];
        const prepared: CronTask<ID>[] = [];
        for (const raw of tasks) {
            this.requireFlowSupport(raw);
            const task = this.validateLogContext(raw);
            const policy = this.policy(task);
            const durable = !!(policy.durable || task.durable || task.metadata?.flow_meta);
            const persist = durable || task.execute_at.getTime() > Date.now();
            const retry = retryPolicy(task, policy);
            if (!Number.isFinite(task.execute_at.getTime())) throw new Error('Invalid execution date');
            const next: CronTask<ID> = {
                ...task, id: task.id ?? this.databaseAdapter.generateId(),
                queue_id: getEnvironmentQueueName(task.queue_id), status: 'scheduled',
                durable,
                ...(task.retries != null || policy.retries != null ? {retries: retry.retries} : {}),
                ...(task.retry_after != null || policy.retryDelayMs != null ? {retry_after: retry.retry_after} : {}),
                ...(persist ? {revision: crypto.randomUUID(), attempt_count: 0} : {})
            };
            const partitionKey = policy.getPartitionKey?.(task);
            if (partitionKey != null) next.partition_key = partitionKey;
            else if (next.partition_key == null) delete next.partition_key;
            if (origin) next.origin_id = origin;
            else delete next.origin_id;
            delete next.dispatch_id;
            delete next.delivery_id;
            delete next.attempt_id;
            delete next.lease_until;
            delete next.deadline;
            delete next.quarantined_at;
            if (next.metadata?.discard_on_finalize) {
                next.metadata = {...next.metadata};
                delete next.metadata.discard_on_finalize;
            }
            delete next.pending_children;
            delete next.join_id;
            prepared.push(next);
            if (persist) scheduled.push(next);
            else {
                const batch = batches.get(next.queue_id) ?? [];
                batch.push(next);
                batches.set(next.queue_id, batch);
            }
        }
        if (scheduled.length) await this.databaseAdapter.scheduleTasks(scheduled);
        if (this.entityProjectionProvider) {
            const projections = prepared.map(task => buildProjection(task, 'scheduled', {
                includePayload: this.config.entityProjectionConfig?.includePayload
            })).filter(p => p !== null);
            await syncProjections(projections, this.entityProjectionProvider, this.logger);
        }
        for (const [queue, batch] of batches) await this.messageQueue.addMessages(queue, batch);
        for (const task of scheduled) {
            const deferUntilIdle = this.awaitsConsumer && !this.nestedPublication && this.active.get(task.queue_id)?.size;
            if (task.execute_at <= new Date() && !this.paused.has(task.queue_id) && !deferUntilIdle) {
                try { await this.scheduler.dispatch(task); }
                catch (error) { this.event('dispatch_failed', task, error); }
            }
        }
        if (this.lifecycleProvider?.onTaskScheduled) for (const task of prepared) {
            this.emitLifecycleEvent(this.lifecycleProvider.onTaskScheduled, this.buildTaskContext(task));
        }
    }

    private async finalize(row: CronTask<ID>) {
        this.requireFlowSupport(row);
        const owned = {...row, revision: crypto.randomUUID(), lease_until: new Date(Date.now() + this.dispatchLeaseMs),
            ...(row.metadata?.flow_meta ? {join_id: row.join_id ?? this.databaseAdapter.generateId()} : {})};
        if (!await this.databaseAdapter.transition(row, {revision: owned.revision, lease_until: owned.lease_until, ...(owned.join_id != null ? {join_id: owned.join_id} : {})}, 'expired')) return;
        const status = row.quarantined_at ? 'quarantined' : row.metadata?.discard_on_finalize ? 'discarded' : 'executed';
        const failed = status !== 'executed';
        const terminal: CronTask<ID> = {...owned, status};
        await this.emitResults(failed ? [] : [terminal], failed ? [terminal] : []);
        if (row.pending_children?.length) {
            if (!row.attempt_id) throw new Error('Missing child submission lineage');
            for (const [index, child] of row.pending_children.entries()) {
                await this.submitOnce({...child, execute_at: new Date(child.execute_at)}, `child:${row.attempt_id}:${index}`);
            }
        }
        if (await this.databaseAdapter.transition(owned, {
            status: terminal.status, revision: crypto.randomUUID(), pending_children: []
        }, 'live') && status === 'quarantined') this.event('quarantined', row);
    }

    private async finish(task: CronTask<ID>, success: boolean, children: CronTask<ID>[]) {
        const executor = this.policy(task);
        const policy = retryPolicy(task, executor);
        const decision = success ? undefined : computeRetryDecision({...task, ...policy}, policy.retries);
        const retry = decision?.retryTask;
        const now = new Date();
        const patch: Partial<CronTask<ID>> = {
            revision: crypto.randomUUID(), dispatch_id: crypto.randomUUID(),
            status: retry ? 'scheduled' : 'finalizing',
            execution_stats: retry?.execution_stats ?? task.execution_stats,
            execution_result: task.execution_result,
            execute_at: retry?.execute_at ?? now, lease_until: now,
            ...(decision?.action === 'fail'
                ? terminalFailurePatch(task, executor.onExhausted, now) : {}),
            pending_children: children.map(child => ({...child, id: child.id ?? this.databaseAdapter.generateId()}))
        };
        const row = Object.assign({}, task, patch);
        if (task.attempt_id) {
            if (!await this.databaseAdapter.transition(task, patch, 'live')) throw new Error('Execution lease lost');
        } else {
            row.id ??= this.databaseAdapter.generateId();
            row.attempt_count = 1;
            row.durable = true;
            row.queue_id = getEnvironmentQueueName(row.queue_id);
            Object.assign(row, policy);
            try { await this.databaseAdapter.scheduleTasks([row]); }
            catch (error) {
                const [existing] = await this.databaseAdapter.getTasksByIds([row.id]);
                if (!row.delivery_id || !existing?.delivery_id || existing.queue_id !== row.queue_id || existing.type !== row.type) throw error;
                if (existing.delivery_id !== row.delivery_id && !isDeepStrictEqual(existing.payload, row.payload)) throw error;
                return;
            }
        }
        if (retry) this.event('retry', row);
        else await this.finalize(row);
    }

    async postProcessTasks({failedTasks, newTasks, successTasks}: ProcessedTaskResult<ID>) {
        for (const task of newTasks) this.requireFlowSupport(task);
        const standard: CronTask<ID>[] = [];
        let children = newTasks;
        for (const task of successTasks) {
            if (task.attempt_id) {
                await this.finish(task, true, children);
                children = [];
            } else standard.push(task);
        }
        for (const task of failedTasks) await this.finish(task, false, []);
        if (standard.length) await this.emitResults(standard, []);
        if (children.length) {
            await this.addTasks(this.awaitsConsumer ? children.map(child => ({...child, durable: true})) : children);
        }
    }

    private async emitResults(successTasks: CronTask<ID>[], finalFailedTasks: CronTask<ID>[]) {
        // RFC-003: Emit terminal entity projections
        if (this.entityProjectionProvider) {
            try {
                const includePayload = this.config.entityProjectionConfig?.includePayload;
                const terminalProjections: EntityTaskProjection[] = [];

                // Success tasks → 'executed'
                for (const task of successTasks) {
                    const p = buildProjection(task, 'executed', {
                        includePayload,
                        result: task.execution_result,
                    });
                    if (p) terminalProjections.push(p);
                }

                // Final failed tasks (with id, exhausted retries) → 'failed'
                for (const task of finalFailedTasks) {
                    const p = buildProjection(task, 'failed', {
                        includePayload,
                        error: task.execution_stats?.last_error as string || 'Task failed',
                    });
                    if (p) terminalProjections.push(p);
                }

                await syncProjections(terminalProjections, this.entityProjectionProvider, this.logger);
            } catch (err) {
                this.logger.error(`[TQ] Entity projection failed (non-fatal): ${err}`);
            }
        }

        // RFC-002: Flow middleware — process completed tasks for barrier tracking and join dispatch
        if (this.flowMiddleware) {
            const pending = successTasks[0] ?? finalFailedTasks[0];
            const owner = pending?.join_id?.toString();
            const flowResult = await this.flowMiddleware.onPostProcess({successTasks, failedTasks: finalFailedTasks, owner});

            if (flowResult.projections.length > 0 && this.entityProjectionProvider) {
                await syncProjections(flowResult.projections, this.entityProjectionProvider, this.logger);
            }

            if (flowResult.joinTasks.length > 0) {
                for (const join of flowResult.joinTasks) {
                    if (pending?.join_id != null && owner) {
                        join.id = pending.join_id;
                        this.event('join_pending', pending);
                        await this.submitOnce(join, `join:${owner}`);
                        const flowId = join.metadata?.flow_meta?.flow_id;
                        if (!this.config.flowBarrierProvider || typeof flowId !== 'string') throw new Error('Invalid join context');
                        await this.config.flowBarrierProvider.confirmJoin(flowId, owner);
                    } else await this.addTasks([join]);
                }
            }
        }
    }

    private limits(queue: QueueName) {
        const {concurrency = 1, batchSize = 10000} = {...this.queueLimits.get(queue)};
        return {concurrency, batchSize};
    }

    private async withCapacity<T>(queue: QueueName, signal: AbortSignal, fn: () => Promise<T>) {
        const {concurrency} = this.limits(queue);
        let active = this.active.get(queue);
        if (!active) {
            active = new Set();
            this.active.set(queue, active);
        }
        while (active.size >= concurrency && !signal.aborted) {
            await Promise.race(active).catch(() => {});
        }
        if (signal.aborted || this.paused.has(queue)) throw new Error('Queue stopped');
        const work = Promise.resolve().then(fn);
        active.add(work);
        try { return await work; }
        finally { active.delete(work); }
    }

    private async drainCancelled(run: Promise<unknown>) {
        const signal = this.stop.signal;
        if (signal.aborted) return;
        let stop!: () => void;
        const shutdown = new Promise<void>(resolve => { stop = resolve; });
        signal.addEventListener('abort', stop, {once: true});
        try { await Promise.race([run, shutdown]); }
        finally { signal.removeEventListener('abort', stop); }
    }

    private async execute(id: string, tasks: CronTask<ID>[], signal: AbortSignal) {
        const startedAt = Date.now();
        const first = tasks[0];
        const policy = this.policy(first);
        if (!first.dispatch_id && (policy.durable || first.durable || first.metadata?.flow_meta)) {
            await this.submitOnce(first, `delivery:${first.delivery_id}`);
            return true;
        }
        const durable = typeof policy.durable === 'object' ? policy.durable : {};
        const {leaseTimeoutMs: ttl = 30000, executionTimeoutMs: timeout = DEFAULT_EXECUTION_TIMEOUT_MS} = durable;
        const controller = new AbortController();
        const asyncKey = JSON.stringify([first.queue_id, first.type]);
        let releaseSlot: (() => void) | undefined;
        const combined = AbortSignal.any([signal, controller.signal]);
        const timers: ReturnType<typeof setInterval>[] = [];
        let lock: TaskLease | null = null;
        const heartbeat = (ttl: number, renew: () => Promise<boolean>, signal: AbortSignal) => {
            let renewing = false;
            timers.push(setInterval(async () => {
                if (renewing || signal.aborted) return;
                renewing = true;
                try { if (!await renew()) controller.abort(); }
                catch { controller.abort(); }
                finally { renewing = false; }
            }, Math.max(1, Math.floor(ttl / 3))));
        };
        try {
            if (policy.lock) {
                const config = typeof policy.lock === 'object' ? policy.lock : {};
                const {ttlMs = ttl} = config;
                const key = config.key ? config.key(first) : String(first.id);
                if (!this.options.lockProvider) throw new Error('Lock provider required');
                lock = await this.options.lockProvider.acquire(key, ttlMs);
                if (!lock) return false;
                heartbeat(ttlMs, lock.renew.bind(lock), this.stop.signal);
            }
            if (policy.asyncConfig) {
                const count = this.asyncCounts.get(asyncKey) ?? 0;
                const {maxConcurrentAsync} = policy.asyncConfig;
                if (maxConcurrentAsync !== undefined && count >= maxConcurrentAsync) return false;
                const manager = this.options.asyncTaskManager;
                const reservation = new Promise<void>(resolve => { releaseSlot = resolve; });
                if (manager && !manager.handoffTask(first, reservation, timeout)) {
                    releaseSlot = undefined;
                    return false;
                }
                this.asyncCounts.set(asyncKey, count + 1);
            }
            if (first.dispatch_id) {
                const rows = await this.databaseAdapter.getTasksByIds(tasks.map(task => task.id!));
                const byId = new Map(rows.map(row => [String(row.id), row]));
                const claimed: CronTask<ID>[] = [];
                const deadline = new Date(Date.now() + timeout);
                const until = () => new Date(Math.min(Date.now() + ttl, deadline.getTime()));
                const renewClaims = async () => {
                    const renewed = await Promise.all(claimed.map(async row => {
                        const lease_until = until();
                        if (!await this.databaseAdapter.transition(row, {lease_until}, 'live')) return false;
                        row.lease_until = lease_until;
                        return true;
                    }));
                    return renewed.every(Boolean);
                };
                timers.push(setTimeout(() => controller.abort(), timeout));
                for (const task of tasks) {
                    if (combined.aborted || Date.now() >= deadline.getTime()) return false;
                    const row = byId.get(String(task.id));
                    if (!row) throw new Error('Missing dispatch record');
                    if (row.type !== task.type || row.queue_id !== task.queue_id) throw new Error('Dispatch identity mismatch');
                    if (row.status !== 'dispatched' || row.dispatch_id !== task.dispatch_id) continue;
                    this.requireFlowSupport(row);
                    const retry = retryPolicy(row, policy);
                    if (row.expires_at && row.expires_at <= new Date()) {
                        await this.databaseAdapter.transition(row, {status: 'expired'});
                        continue;
                    }
                    const patch = {...retry, revision: crypto.randomUUID(), status: 'processing' as const,
                        worker_id: this.workerId, attempt_id: crypto.randomUUID(), attempt_count: (row.attempt_count ?? 0) + 1,
                        processing_started_at: new Date(), lease_until: until(), deadline};
                    if (!await this.databaseAdapter.transition(row, patch)) continue;
                    const owned = {...row, ...patch};
                    claimed.push(owned);
                    if (claimed.length === 1) heartbeat(ttl, renewClaims, combined);
                    this.event('claimed', owned);
                }
                if (!claimed.length) return true;
                if (claimed.some(row => !row.lease_until || row.lease_until.getTime() <= Date.now())) return false;
                tasks = claimed;
            } else {
                timers.push(setTimeout(() => controller.abort(), timeout));
            }
            if (combined.aborted) return false;
            const run = tasks[0].metadata?.flow_meta?.is_timeout
                ? Promise.resolve({successTasks: tasks, failedTasks: [] as CronTask<ID>[], newTasks: [], flowProjections: []})
                : this.taskRunner.run(id, tasks, undefined, combined);
            const result = await Promise.race([run, new Promise<null>(resolve =>
                combined.addEventListener('abort', () => resolve(null), {once: true}))]);
            if (!result || combined.aborted) {
                this.event('lease_lost', tasks[0]);
                if (lock || releaseSlot) {
                    await this.drainCancelled(run);
                    if (this.stop.signal.aborted) lock = null;
                }
                return false;
            }
            if (result.flowProjections.length && this.entityProjectionProvider) {
                await syncProjections(result.flowProjections, this.entityProjectionProvider, this.logger);
            }
            const resolved = new Set([...result.successTasks, ...result.failedTasks].map(executionKey));
            for (const task of tasks) if (!resolved.has(executionKey(task))) {
                task.execution_stats = {...task.execution_stats, last_error: 'Missing executor or outcome'};
                result.failedTasks.push(task);
            }
            await this.postProcessTasks(result);
            this.updateWorkerStats(result.successTasks.length, result.failedTasks.length, Date.now() - startedAt);
            this.updateConsumerStats(id, result.successTasks.length, result.failedTasks.length);
            const stats = this.queueStats.get(first.queue_id) ?? {success: 0, failed: 0, async: 0, ignored: 0};
            stats.success += result.successTasks.length;
            stats.failed += result.failedTasks.length;
            this.queueStats.set(first.queue_id, stats);
            return true;
        } finally {
            if (releaseSlot) {
                releaseSlot();
                this.asyncCounts.set(asyncKey, this.asyncCounts.get(asyncKey)! - 1);
            }
            for (const timer of timers) clearInterval(timer);
            await lock?.release();
        }
    }

    private async consume(queue: QueueName, id: string, tasks: CronTask<ID>[], signal: AbortSignal): Promise<BatchOutcome> {
        const start = Date.now();
        const acknowledged: string[] = [];
        const retry: string[] = [];
        this.registerConsumerIfNew(id, queue);
        if (this.workerProvider?.onBatchStarted) this.emitLifecycleEvent(this.workerProvider.onBatchStarted, {
            ...this.buildWorkerInfo(), batch_size: tasks.length, task_types: [...new Set(tasks.map(t => t.type))]
        });
        const groups = new Map<string, CronTask<ID>[]>();
        for (const task of tasks) {
            if (!task.delivery_id) throw new Error('Missing MQ delivery identity');
            if (!task.dispatch_id) {
                delete task.origin_id;
                delete task.attempt_id;
                delete task.attempt_count;
            }
            task.queue_id = queue;
            task.id ??= this.databaseAdapter.generateId();
            if (!task.dispatch_id && task.expires_at && task.expires_at <= new Date()) {
                acknowledged.push(task.delivery_id);
                continue;
            }
            const key = task.type + (task.dispatch_id ? ':stored' : ':direct');
            const group = groups.get(key) ?? [];
            group.push(task);
            groups.set(key, group);
        }
        const work: CronTask<ID>[][] = [];
        const {batchSize, concurrency} = this.limits(queue);
        for (const group of groups.values()) {
            const policy = this.policy(group[0]);
            let batch: CronTask<ID>[] = [];
            for (const task of group) {
                if (policy.lock || policy.asyncConfig || (!policy.multiple && task.dispatch_id) || (!task.dispatch_id && (policy.durable || task.durable || task.metadata?.flow_meta))) work.push([task]);
                else {
                    batch.push(task);
                    if (batch.length === batchSize) { work.push(batch); batch = []; }
                }
            }
            if (batch.length) work.push(batch);
        }
        let cursor = 0;
        const drain = async () => {
            while (cursor < work.length) {
                const batch = work[cursor++];
                let ok = false;
                try {
                    ok = await this.withCapacity(queue, signal, () => this.execute(id, batch, signal));
                } catch (error) { this.logger.error('Unresolved delivery', error); }
                for (const task of batch) (ok ? acknowledged : retry).push(task.delivery_id!);
            }
        };
        await Promise.all(Array.from({length: Math.min(concurrency, work.length)}, drain));
        await this.reportQueueStats(queue);
        if (this.workerProvider?.onBatchCompleted) this.emitLifecycleEvent(this.workerProvider.onBatchCompleted, {
            ...this.buildWorkerInfo(), batch_size: tasks.length, succeeded: acknowledged.length,
            failed: retry.length, duration_ms: Date.now() - start
        });
        return {acknowledged, retry};
    }

    async startConsumingTasks(name: QueueName, abortSignal?: AbortSignal) {
        const queue = getEnvironmentQueueName(name);
        for (const type of this.taskQueuesManager.getTaskTypesForQueue(queue)) {
            const executor = this.taskQueuesManager.getExecutor(queue, type)!;
            const {durable} = {...this.options.defaults, ...executor};
            const {executionTimeoutMs = DEFAULT_EXECUTION_TIMEOUT_MS} = typeof durable === 'object' ? durable : {};
            const {processorTimeoutMs} = this.messageQueue;
            if (processorTimeoutMs !== undefined && processorTimeoutMs <= executionTimeoutMs) {
                throw new Error('MQ batch timeout must exceed the task execution timeout');
            }
            if ((executor.lock ?? this.options.defaults?.lock) && !this.options.lockProvider) throw new Error('Lock provider required');
        }
        const signal = abortSignal ? AbortSignal.any([this.stop.signal, abortSignal]) : this.stop.signal;
        if (signal.aborted || this.consumers.has(queue)) return;
        this.consumers.add(queue);
        signal.addEventListener('abort', () => this.consumers.delete(queue), {once: true});
        await this.messageQueue.consumeMessagesStream(queue, async (id, tasks, deliverySignal) => {
            const work = this.consume(queue, id, tasks, deliverySignal ? AbortSignal.any([signal, deliverySignal]) : signal);
            this.inFlight.add(work);
            try { return await work; } finally { this.inFlight.delete(work); }
        }, signal, this.limits(queue).batchSize, this.nestedPublication);
        this.startPolling();
    }

    async runSchedulerOnce() {
        await this.schedulerPass();
    }

    private async schedulerPass() {
        const counts = await Promise.all([...this.consumers].filter(queue => !this.paused.has(queue)).map(queue =>
            this.scheduler.runCountedPass(queue, Math.min(100, this.limits(queue).batchSize), this.stop.signal)));
        return counts.reduce((total, count) => total + count, 0);
    }

    private get awaitsConsumer(): boolean {
        return this.messageQueue.awaitsConsumer === undefined
            ? this.messageQueue.name() === 'immediate' : this.messageQueue.awaitsConsumer;
    }

    private get nestedPublication(): 'deferred' | undefined {
        return this.options.schedulerMode === 'manual' && this.messageQueue.awaitsConsumer === true ? 'deferred' : undefined;
    }

    private get canDrain(): boolean {
        return this.messageQueue.awaitsConsumer === true ||
            (this.messageQueue.manualDelivery === true && this.messageQueue.drainTasks !== undefined);
    }

    drainTasks({maxPasses = 1000}: {maxPasses?: number} = {}): Promise<void> {
        if (!Number.isSafeInteger(maxPasses) || maxPasses < 1) throw new RangeError('maxPasses must be a positive integer');
        if (!this.consumers.size || this.closing) throw new Error('A running consumer is required to drain tasks');
        if (!this.canDrain) {
            throw new Error('Task draining requires an immediate or manually drained queue');
        }
        if (this.drainOperation && this.drainOperation.maxPasses !== maxPasses) {
            throw new Error('A task drain with a different pass limit is already running');
        }
        if (!this.drainOperation) {
            const done = this.drainEligible(maxPasses).finally(() => { this.drainOperation = undefined; });
            this.drainOperation = {done, maxPasses};
        }
        return this.drainOperation.done;
    }

    private async drainEligible(maxPasses: number) {
        try {
            for (let pass = 0; pass < maxPasses; pass++) {
                await Promise.all([...this.inFlight]);
                await this.messageQueue.waitForIdle?.();
                const visited = await this.schedulerPass();
                const delivered = this.messageQueue.manualDelivery && this.messageQueue.drainTasks
                    ? await this.messageQueue.drainTasks({maxBatches: 1}) : 0;
                if (!visited && !delivered && !this.inFlight.size) {
                    if (this.drainErrors.length) throw new AggregateError(this.drainErrors.splice(0), 'Task drain observed failures');
                    return;
                }
            }
            throw new Error(`Task drain exceeded ${maxPasses} scheduler passes`);
        } catch (error) {
            if (this.drainErrors.length) throw new AggregateError([error, ...this.drainErrors.splice(0)], 'Task drain observed failures');
            throw error;
        }
    }

    private startPolling() {
        if (this.options.schedulerMode === 'manual' || this.matureTaskTimer || this.stop.signal.aborted) return;
        this.matureTaskTimer = setInterval(() => {
            this.runSchedulerOnce().catch(error => this.logger.error('Scheduler failed', error));
        }, this.pollIntervalMs);
        this.matureTaskTimer.unref();
    }

    async start(abortSignal?: AbortSignal) {
        if (this.closing) throw new Error('Closed worker');
        if (this.workerStarted || abortSignal?.aborted) return;
        const queues = this.options.queues ? Object.keys(this.options.queues) as QueueName[] :
            process.env.ENABLED_QUEUES ? getEnabledQueues() : this.taskQueuesManager.getQueues();
        if (!queues.length) throw new Error('No queues enabled');

        await this.databaseAdapter.initialize();
        this.enabledQueues = queues;
        this.workerStarted = true;
        this.emitWorkerStarted();
        this.startHeartbeat();
        abortSignal?.addEventListener('abort', () => void this.shutdown(), {once: true});
        try {
            await Promise.all(queues.map(queue => this.startConsumingTasks(queue)));
            if (this.options.schedulerMode !== 'manual') await this.runSchedulerOnce();
        } catch (error) {
            await this.shutdown();
            throw error;
        }
    }

    pause(queue: QueueName) { this.paused.add(getEnvironmentQueueName(queue)); }
    resume(queue: QueueName) { this.paused.delete(getEnvironmentQueueName(queue)); }
    getQueueStats() { return new Map([...this.queueStats].map(([q, stats]) => [q, {...stats}])); }
    getWorkerStats() { return {...this.workerStats}; }
    async getQueueLag(queue: QueueName) {
        const physical = getEnvironmentQueueName(queue);
        const [oldest] = await this.databaseAdapter.scan(physical, 'scheduled', 1);
        return {active: this.active.get(physical)?.size ?? 0, paused: this.paused.has(physical),
            oldestDueMs: oldest ? Math.max(0, Date.now() - oldest.execute_at.getTime()) : 0};
    }
    getQuarantinedTasks(queue: QueueName, limit = 100) {
        return this.databaseAdapter.scan(getEnvironmentQueueName(queue), 'quarantined', limit);
    }
    getStalledTasks(queue: QueueName, limit = 100) {
        return this.databaseAdapter.scan(getEnvironmentQueueName(queue), 'processing', limit, new Date());
    }

    async retryQuarantinedTask(id: ID) {
        const [row] = await this.databaseAdapter.getTasksByIds([id]);
        if (row?.status !== 'quarantined') return false;
        const replayed = await this.databaseAdapter.transition(row, {
            revision: crypto.randomUUID(), status: 'scheduled', dispatch_id: crypto.randomUUID(),
            attempt_count: 0, execute_at: new Date(), execution_stats: {retry_count: 0, replayed_at: new Date(),
                previous_error: row.execution_stats?.last_error}, quarantined_at: null
        });
        if (replayed) this.event('replayed', row);
        return replayed;
    }

    async discardQuarantinedTask(id: ID) {
        const [row] = await this.databaseAdapter.getTasksByIds([id]);
        return row?.status === 'quarantined' && this.databaseAdapter.transition(row, {status: 'discarded'});
    }

    shutdown() {
        return this.closing ??= this.closeWorker();
    }

    private async closeWorker() {
        if (this.matureTaskTimer) clearInterval(this.matureTaskTimer);
        this.stopHeartbeat();
        for (const queue of this.consumers) this.paused.add(queue);
        const timeout = setTimeout(() => this.stop.abort(), this.shutdownTimeoutMs);
        try {
            await this.scheduler.drain();
            await Promise.all([this.messageQueue.shutdown(), Promise.allSettled([...this.inFlight])]);
        } finally {
            clearTimeout(timeout);
            this.stop.abort();
        }
        await this.options.asyncTaskManager?.shutdown();
        await this.sendFinalStats();
        this.emitAllConsumersStopped('shutdown');
        this.emitWorkerStopped('shutdown');
        await this.databaseAdapter.close();
    }

    private buildWorkerInfo(): WorkerInfo {
        return {
            worker_id: this.workerId,
            hostname: os.hostname(),
            pid: process.pid,
            started_at: this.workerStartedAt,
            enabled_queues: this.enabledQueues
        };
    }

    private emitWorkerStarted(): void {
        if (!this.workerProvider?.onWorkerStarted) return;
        this.emitLifecycleEvent(this.workerProvider.onWorkerStarted, this.buildWorkerInfo());
    }

    private emitWorkerStopped(reason: 'shutdown' | 'error' | 'idle_timeout'): void {
        if (!this.workerProvider?.onWorkerStopped) return;
        this.emitLifecycleEvent(
            this.workerProvider.onWorkerStopped,
            {
                ...this.buildWorkerInfo(),
                reason,
                final_stats: {...this.workerStats}
            }
        );
    }

    private emitWorkerHeartbeat(): void {
        if (!this.workerProvider?.onWorkerHeartbeat) return;

        const memUsage = process.memoryUsage();
        this.emitLifecycleEvent(
            this.workerProvider.onWorkerHeartbeat,
            {
                ...this.buildWorkerInfo(),
                stats: {...this.workerStats},
                memory_usage_mb: memUsage.heapUsed / 1024 / 1024,
                active_consumers: this.getActiveConsumerStats()
            }
        );
    }

    private startHeartbeat(): void {
        if (this.heartbeatTimer) return;

        const intervalMs = this.config.lifecycle?.heartbeat_interval_ms || 5000;
        this.heartbeatTimer = setInterval(() => {
            this.emitWorkerHeartbeat();
        }, intervalMs);
    }

    private stopHeartbeat(): void {
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
    }

    private updateWorkerStats(succeeded: number, failed: number, processingMs: number): void {
        this.workerStats.tasks_processed += succeeded + failed;
        this.workerStats.tasks_succeeded += succeeded;
        this.workerStats.tasks_failed += failed;
        this.totalProcessingMs += processingMs;

        if (this.workerStats.tasks_processed > 0) {
            this.workerStats.avg_processing_ms = this.totalProcessingMs / this.workerStats.tasks_processed;
        }
    }

    // ============ Consumer Tracking ============

    private registerConsumerIfNew(consumerId: string, queueId: string): void {
        if (this.consumerStatsMap.has(consumerId)) return;

        const now = new Date();
        this.consumerStatsMap.set(consumerId, {
            consumer_id: consumerId,
            queue_id: queueId,
            tasks_processed: 0,
            tasks_succeeded: 0,
            tasks_failed: 0,
            started_at: now,
        });

        if (this.workerProvider?.onConsumerStarted) {
            this.emitLifecycleEvent(
                this.workerProvider.onConsumerStarted,
                {
                    consumer_id: consumerId,
                    queue_id: queueId,
                    worker_id: this.workerId,
                    started_at: now,
                }
            );
        }
    }

    private updateConsumerStats(consumerId: string, succeeded: number, failed: number): void {
        const stats = this.consumerStatsMap.get(consumerId);
        if (!stats) return;
        stats.tasks_processed += succeeded + failed;
        stats.tasks_succeeded += succeeded;
        stats.tasks_failed += failed;
        stats.last_task_at = new Date();
    }

    private getActiveConsumerStats(): ConsumerStats[] {
        return Array.from(this.consumerStatsMap.values()).map(({started_at, ...stats}) => stats);
    }

    private emitAllConsumersStopped(reason: 'shutdown' | 'error' | 'idle_timeout'): void {
        if (!this.workerProvider?.onConsumerStopped) return;

        for (const entry of this.consumerStatsMap.values()) {
            const {started_at, ...stats} = entry;
            this.emitLifecycleEvent(
                this.workerProvider.onConsumerStopped,
                {
                    consumer_id: entry.consumer_id,
                    queue_id: entry.queue_id,
                    worker_id: this.workerId,
                    started_at,
                    reason,
                    stats,
                }
            );
        }
    }

    private emitLifecycleEvent<T>(
        callback: ((ctx: T) => void | Promise<void>) | undefined,
        ctx: T
    ): void {
        if (!callback) return;

        try {
            const result = callback(ctx);
            if (this.config.lifecycle?.mode === 'sync' && result instanceof Promise) {
                result.catch(err => {
                    this.logger.error(`[TQ] Lifecycle callback error: ${err}`);
                });
            } else if (result instanceof Promise) {
                result.catch(err => {
                    this.logger.error(`[TQ] Lifecycle callback error: ${err}`);
                });
            }
        } catch (err) {
            this.logger.error(`[TQ] Lifecycle callback error: ${err}`);
        }
    }

    private buildTaskContext(task: CronTask<ID>): TaskContext {
        const maxRetries = retryPolicy(task, this.policy(task)).retries;
        const retryCount = (task.execution_stats && typeof task.execution_stats.retry_count === 'number')
            ? task.execution_stats.retry_count
            : 0;
        const payload = task.payload as Record<string, unknown>;

        return {
            task_id: task.id?.toString() || '',
            task_hash: payload?.task_hash as string | undefined,
            task_type: task.type,
            queue_id: task.queue_id,
            payload: this.config.lifecycle?.include_payload ? payload : {},
            attempt: retryCount + 1,
            max_retries: maxRetries,
            scheduled_at: task.created_at || new Date(),
            worker_id: this.workerId,
            log_context: task.metadata?.log_context,
        };
    }

    processBatch(queueId: QueueName, processor: MessageConsumer<ID>, limit?: number, abortSignal?: AbortSignal): Promise<void> {
        if (abortSignal?.aborted) {
            this.logger.info(`AbortSignal already aborted, skipping batch processing for queue ${queueId}`);
            return Promise.resolve();
        }
        return this.messageQueue.consumeMessagesBatch(queueId, processor, limit);
    }

    private async reportQueueStats(queueName: QueueName, forceSend: boolean = false): Promise<void> {
        const stats = this.queueStats.get(queueName);
        if (!stats) return;

        const total = stats.success + stats.failed + stats.async + stats.ignored;
        if (total === 0) return;

        if (!forceSend && total < STATS_THRESHOLD && stats.failed < FAILURE_THRESHOLD) return;

        try {
            if (this.notificationProvider?.onQueueStats) {
                const queueStats: TaskQueueStats = {
                    queueName,
                    success: stats.success,
                    failed: stats.failed,
                    async: stats.async,
                    ignored: stats.ignored,
                    instanceId: INSTANCE_ID
                };
                await this.notificationProvider.onQueueStats(queueStats);
            }
            this.logger.info(`Sent stats for ${queueName}`);
        } catch (err) {
            this.logger.error(`Failed to send stats: ${err}`);
        }

        if (!forceSend) {
            stats.success = 0;
            stats.failed = 0;
            stats.async = 0;
            stats.ignored = 0;
        }
    }

    private async sendFinalStats(): Promise<void> {
        for (const queueName of this.queueStats.keys()) {
            await this.reportQueueStats(queueName, true);
        }

        if (this.queueStats.size === 0) {
            try {
                if (this.notificationProvider?.onFinalStats) {
                    await this.notificationProvider.onFinalStats([]);
                }
                this.logger.info('Sent final TQ stats (no tasks)');
            } catch (err) {
                this.logger.error(`Failed to send final stats: ${err}`);
            }
        }
    }
}
