import {decodeBatch, type MalformedSink} from './_kinesis/delivery';
import {
    GetRecordsCommand,
    GetShardIteratorCommand,
    KinesisClient,
    PutRecordsCommand,
    ShardIteratorType
} from '@aws-sdk/client-kinesis';
import * as NodeUtils from 'node:util';
import type {IShardLockProvider} from "../../shard";
import {ShardLeaser} from '../../shard';
import {
    BaseMessage,
    getEnvironmentQueueName,
    IMessageQueue,
    IQueueLifecycleProvider,
    MessageConsumer as Processor,
    QueueLifecycleConfig,
    QueueName,
    QueueNotifier
} from '../../core';
import type {IAdaptiveStrategy} from '../../core/interfaces/adaptive-strategy.js';
import {EJSON} from "bson";
import {Logger, LogLevel} from "@supergrowthai/utils";
import {KinesisShardManager} from './_kinesis/KinesisShardManager.ts';
import {KinesisShardRebalancer} from './_kinesis/KinesisShardRebalancer.ts';
import type {ConsumerConfig} from './_kinesis/KinesisShardConsumer.ts';
import type {KinesisShardConsumer} from './_kinesis/KinesisShardConsumer.ts';
import {KinesisReadPacer} from './_kinesis/KinesisReadPacer.ts';
import {LOCK_RENEWAL_INTERVAL, LOCK_TTL_MS} from './_kinesis/constants.ts';

const logger = new Logger('KinesisQueue', LogLevel.INFO)

export interface KinesisConfig<ID = unknown> {
    instanceId?: string;
    shardLockProvider: IShardLockProvider;
    notifier?: QueueNotifier;
    signal?: AbortSignal;

    defaultPartitionKey?: (message: BaseMessage<ID>) => string;
    /** Consumer-side adaptive processing strategy */
    adaptiveStrategy?: IAdaptiveStrategy;
    kinesisClient?: KinesisClient;
    shardManager?: KinesisShardManager;
    createConsumer?: (config: ConsumerConfig<ID>) => KinesisShardConsumer<ID>;
    waitForParents?: boolean;
    shutdownTimeoutMs?: number;
    processorTimeoutMs?: number;

    quarantineMalformed?: MalformedSink;
    minReadIntervalMs?: number;
}

/**
 * AWS Kinesis-based distributed message queue.
 *
 * @description High-throughput, distributed message queue using AWS Kinesis streams.
 * Supports multiple consumers via shard-based distribution with distributed locking.
 *
 * @use-case Multi-server production deployments requiring horizontal scaling
 * @multi-instance SAFE - uses shard-based distribution with distributed locking
 * @persistence Kinesis stream retention (configurable, default 24h-7d)
 * @requires AWS Kinesis stream, distributed lock provider (Redis recommended)
 *
 * @features
 * - Shard-based parallel processing
 * - Automatic shard rebalancing across instances
 * - Checkpoint-based recovery after failures
 * - Lock renewal with ownership verification
 * - Graceful shutdown with lock release
 *
 * @typeParam ID - The message ID type
 *
 * @example
 * ```typescript
 * const lockProvider = new RedisClusterShardLockProvider(redis);
 * const queue = new KinesisQueue({
 *   streamName: 'my-stream',
 *   lockProvider,
 *   instanceId: 'worker-1'
 * });
 * ```
 */
export class KinesisQueue<ID> implements IMessageQueue<ID> {
    private readonly kinesis: KinesisClient;
    private textEncoder: NodeUtils.TextEncoder;
    private readonly textDecoder: NodeUtils.TextDecoder;
    private readonly instanceId: string;
    private shardLeasers: Map<QueueName, ShardLeaser> = new Map();
    private isRunning = false;
    private heldShardsByStream: Map<QueueName, Set<string>> = new Map();
    private registeredQueues: Set<QueueName> = new Set();
    private lifecycleProvider?: IQueueLifecycleProvider;
    private lifecycleMode: 'sync' | 'async' = 'async';

    // Utility instances
    private shardManager: KinesisShardManager;
    private shardRebalancer: KinesisShardRebalancer<ID>;
    private readonly shardLockProvider: IShardLockProvider;

    // Stats tracking
    private queueStats = new Map<QueueName, {
        processed: number;
        produced: number;
    }>();
    private readonly notifier?: QueueNotifier;
    private readonly signal?: AbortSignal;
    private readonly config: KinesisConfig<ID>;
    private shutdownOperation?: Promise<void>;
    private readonly activeBatches = new Set<Promise<unknown>>();
    private readonly pacingStop = new AbortController();
    private readonly readPacer?: KinesisReadPacer;

    get processorTimeoutMs() { return this.config.processorTimeoutMs; }

    constructor(config: KinesisConfig<ID>) {
        const {processorTimeoutMs} = config;
        if (processorTimeoutMs !== undefined && (!Number.isSafeInteger(processorTimeoutMs) || processorTimeoutMs < 1 || processorTimeoutMs > 2147483647)) {
            throw new Error('Invalid processor timeout');
        }
        if (config.shutdownTimeoutMs !== undefined && (!Number.isSafeInteger(config.shutdownTimeoutMs) || config.shutdownTimeoutMs < 1)) {
            throw new Error('Shutdown timeout must be a positive integer');
        }
        this.config = config;
        if (config.minReadIntervalMs !== undefined) this.readPacer = new KinesisReadPacer(config.minReadIntervalMs);
        this.shardLockProvider = config.shardLockProvider;
        this.notifier = config.notifier;
        this.signal = config.signal;
        this.kinesis = config.kinesisClient ?? new KinesisClient({
            region: process.env.AWS_REGION
        });
        this.textEncoder = new NodeUtils.TextEncoder();
        this.textDecoder = new NodeUtils.TextDecoder('utf-8');
        this.instanceId = config?.instanceId || process.env.INSTANCE_ID || `instance-${Date.now()}`;

        // Initialize utilities
        this.shardManager = config.shardManager ?? new KinesisShardManager(this.kinesis, this.instanceId);
        this.shardRebalancer = new KinesisShardRebalancer<ID>({
            instanceId: this.instanceId,
            kinesis: this.kinesis,
            shardManager: this.shardManager,
            createConsumer: config.createConsumer,
            processorTimeoutMs: config.processorTimeoutMs,
            waitForParents: config.waitForParents,
            minReadIntervalMs: config.minReadIntervalMs,
            readPacer: this.readPacer,
            quarantineMalformed: this.config.quarantineMalformed,
            textDecoder: this.textDecoder,
            isRunningCheck: () => this.isRunning,
            isShardHeldCheck: (streamId, shardId) => this.heldShardsByStream.get(streamId)?.has(shardId) || false,
            onShardLost: (streamId, shardId) => {
                this.emitLifecycleEvent(this.lifecycleProvider?.onShardEvent, {queue_id: streamId, shard_id: shardId, type:'lease_lost' as const});
                this.handleShardLost(streamId, shardId);
            },
            onShardComplete: (queue_id, shard_id) => this.emitLifecycleEvent(this.lifecycleProvider?.onShardEvent, {queue_id, shard_id, type:'complete' as const}),
            onShardConnected: (streamId, shardId) => {
                if (this.lifecycleProvider?.onConsumerConnected) {
                    this.emitLifecycleEvent(this.lifecycleProvider.onConsumerConnected, {
                        consumer_id: `${this.instanceId}:${shardId}`,
                        consumer_type: 'shard' as const,
                        queue_id: streamId,
                        shard_id: shardId,
                        parent_consumer_id: this.instanceId,
                    });
                }
            },
            onShardDisconnected: (streamId, shardId, reason) => {
                if (this.lifecycleProvider?.onConsumerDisconnected) {
                    this.emitLifecycleEvent(this.lifecycleProvider.onConsumerDisconnected, {
                        consumer_id: `${this.instanceId}:${shardId}`,
                        consumer_type: 'shard' as const,
                        queue_id: streamId,
                        shard_id: shardId,
                        parent_consumer_id: this.instanceId,
                        reason,
                    });
                }
            },
            adaptiveStrategy: config.adaptiveStrategy,
            onRepeatedFailure: (streamId, shardId, checkpoint, recordCount) => {
                this.emitLifecycleEvent(this.lifecycleProvider?.onShardEvent, {queue_id:streamId, shard_id:shardId, type:'repeated_failure' as const, checkpoint});
                logger.warn(`[${this.instanceId}] [${streamId}] [${shardId}] Poison pill detected at checkpoint ${checkpoint}, ${recordCount} records remain uncheckpointed`);
            },
            onCheckpoint: (streamId, shardId, checkpoint, recordCount) => {
                if (this.lifecycleProvider?.onConsumerCheckpoint) {
                    this.emitLifecycleEvent(this.lifecycleProvider.onConsumerCheckpoint, {
                        queue_id: streamId,
                        consumer_id: `${this.instanceId}:${shardId}`,
                        shard_id: shardId,
                        checkpoint,
                        records_since_last: recordCount,
                    });
                }
            },
        });

        // Listen for abort signal
        if (this.signal) {
            this.signal.addEventListener('abort', () => {
                this.shutdown()
                    .catch(err => {
                        logger.error(`Error during abort-triggered shutdown: ${err}`);
                    });
            });
        }

        logger.info(`[${this.instanceId}] KinesisQueue initialized.`);
    }

    /**
     * Set lifecycle configuration for queue events
     */
    setLifecycleConfig(config: QueueLifecycleConfig): void {
        this.lifecycleProvider = config.lifecycleProvider;
        this.lifecycleMode = config.mode || 'async';
    }

    /**
     * Adds a batch of messages to the Kinesis stream
     * @param streamId - The Kinesis stream name
     * @param messages - Array of messages to add to the stream
     */
    async addMessages(streamId: QueueName, messages: BaseMessage<ID>[]): Promise<void> {
        if (!streamId) {
            throw new Error('streamId is required');
        }
        if (!Array.isArray(messages)) {
            throw new Error('messages must be an array');
        }
        if (!messages.length) {
            throw new Error('Empty messages array provided - this should not happen');
        }

        const envStreamId = getEnvironmentQueueName(streamId);

        const params = {
            StreamName: envStreamId as unknown as string,
            Records: messages
                .map((message) => ({
                    PartitionKey: this.generatePartitionKey(message),
                    Data: this.textEncoder.encode(EJSON.stringify(message)),
                })),
        };

        const batches: typeof params.Records[] = [];
        let batch: typeof params.Records = [];
        let bytes = 0;
        for (const record of params.Records) {
            const size = record.Data.byteLength + Buffer.byteLength(record.PartitionKey);
            if (size > 10 * 1024 * 1024) throw new Error('Kinesis record exceeds the request byte limit');
            if (batch.length === 500 || bytes + size > 10 * 1024 * 1024) {
                batches.push(batch);
                batch = [];
                bytes = 0;
            }
            batch.push(record);
            bytes += size;
        }
        if (batch.length) batches.push(batch);

        const MAX_RETRIES = 3;
        try {
            for (const batch of batches) {
                let records = batch;
                let lastResult;

                for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
                    lastResult = await this.kinesis.send(new PutRecordsCommand({...params, Records: records}));

                    if (lastResult.FailedRecordCount === undefined) throw new Error('Kinesis did not report publication outcomes');
                    if (!lastResult.Records || lastResult.Records.length !== records.length ||
                        lastResult.Records.some(record => !record.ErrorCode && (!record.ShardId || !record.SequenceNumber)) ||
                        lastResult.Records.filter(record => record.ErrorCode).length !== lastResult.FailedRecordCount) {
                        throw new Error('Kinesis returned incomplete publication outcomes');
                    }
                    if (lastResult.FailedRecordCount === 0) {
                        break;
                    }

                    const failedRecords = records.filter((_, i) => lastResult!.Records![i].ErrorCode);
                    logger.error(`[${this.instanceId}] [${envStreamId}] PutRecords attempt ${attempt + 1}: ${failedRecords.length} failed records`);
                    lastResult.Records?.forEach((record, index) => {
                        if (record.ErrorCode) {
                            logger.error(`[${this.instanceId}] [${envStreamId}] Record ${index} failed: ${record.ErrorCode} - ${record.ErrorMessage}`);
                        }
                    });

                    records = failedRecords;

                    if (attempt < MAX_RETRIES - 1) {
                        await new Promise(resolve => setTimeout(resolve, 200 * Math.pow(2, attempt)));
                    }
                }

                if (lastResult?.FailedRecordCount && lastResult.FailedRecordCount > 0) {
                    throw new Error(`Failed to publish ${records.length} records to ${envStreamId} after ${MAX_RETRIES} attempts`);
                }
            }

            logger.info(`[${this.instanceId}] [${envStreamId}] Produced ${messages.length} messages.`);

            // Emit onMessagePublished for each message
            if (this.lifecycleProvider?.onMessagePublished) {
                for (const msg of messages) {
                    this.emitLifecycleEvent(
                        this.lifecycleProvider.onMessagePublished,
                        {
                            queue_id: envStreamId,
                            provider: 'kinesis' as const,
                            message_type: msg.type,
                            message_id: msg.id as string | undefined
                        }
                    );
                }
            }

            // Track produced messages
            if (!this.queueStats.has(envStreamId)) {
                this.queueStats.set(envStreamId, {processed: 0, produced: 0});
            }
            this.queueStats.get(envStreamId)!.produced += messages.length;
        } catch (error) {
            logger.error(`[${this.instanceId}] [${envStreamId}] Error producing tasks:`, error);
            throw error;
        }
    }

    register(queueId: QueueName): void {
        const normalizedQueueId = getEnvironmentQueueName(queueId);
        this.registeredQueues.add(normalizedQueueId);
        logger.info(`Registered queue ${normalizedQueueId}`);
    }

    /**
     * Returns the name of this queue implementation
     */
    name(): string {
        return "kinesis";
    }

    /**
     * Consumes messages from the Kinesis stream
     * @param streamId - The Kinesis stream name (base name)
     * @param processor - Function to process the messages
     */
    async consumeMessagesStream(streamId: QueueName, processor: Processor<ID>, signal?: AbortSignal): Promise<void> {
        if (this.shutdownOperation) throw new Error('Kinesis queue is shutting down');
        const envStreamId = getEnvironmentQueueName(streamId); // Use prefixed name
        logger.info(`[${this.instanceId}] Starting task consumption for stream: ${envStreamId}`);

        // Create a new shard leaser for this stream if it doesn't exist
        if (!this.shardLeasers.has(envStreamId)) {
            logger.info(`[${this.instanceId}] [${envStreamId}] Creating new ShardLeaser.`);
            this.shardLeasers.set(
                envStreamId,
                // Use the lock provider instance, pass TTL
                new ShardLeaser(this.shardLockProvider, envStreamId, this.instanceId, LOCK_TTL_MS)
            );
            // Initialize the shard set for this stream if not present
            if (!this.heldShardsByStream.has(envStreamId)) {
                this.heldShardsByStream.set(envStreamId, new Set());
            }
        }

        const shardLeaser = this.shardLeasers.get(envStreamId)!;
        // Use provided signal or the constructor signal
        const abortSignal = signal || this.signal;

        if (abortSignal?.aborted) {
            logger.warn(`[${this.instanceId}] [${envStreamId}] Cannot start consumption - already aborted`);
            return;
        }

        this.isRunning = true;

        // Emit consumer connected for the main worker
        if (this.lifecycleProvider?.onConsumerConnected) {
            this.emitLifecycleEvent(
                this.lifecycleProvider.onConsumerConnected,
                {
                    consumer_id: this.instanceId,
                    consumer_type: 'worker' as const,
                    queue_id: envStreamId
                }
            );
        }

        // Start the rebalancing process using the new utility
        this.shardRebalancer.startRebalancing(envStreamId, shardLeaser, processor, this.heldShardsByStream)
            .catch(err => {
                logger.error(`[${this.instanceId}] [${envStreamId}] CRITICAL: Rebalancing loop failed unexpectedly:`, err);
            });
        return;
    }

    /**
     * Stops consuming messages and actively releases all tracked shard locks.
     */
    async shutdown(): Promise<void> {
        this.pacingStop.abort();
        this.shutdownOperation ??= this.finishShutdown();
        if (this.config.shutdownTimeoutMs === undefined) return this.shutdownOperation;
        const operation = this.shutdownOperation;
        const timeoutMs = this.config.shutdownTimeoutMs;
        return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`Kinesis shutdown exceeded ${timeoutMs}ms`)), timeoutMs);
            operation.then(() => { clearTimeout(timer); resolve(); }, error => { clearTimeout(timer); reject(error); });
        });
    }

    private async finishShutdown(): Promise<void> {
        logger.info(`[${this.instanceId}] Initiating shutdown...`);
        if (!this.isRunning && this.shardLeasers.size === 0 && !this.activeBatches.size) {
            logger.info(`[${this.instanceId}] Shutdown already in progress or completed.`);
            return;
        }
        this.isRunning = false; // Signal loops to stop

        // Report final stats before shutdown - always send at least a shutdown notification
        let statsMessage = `[${this.instanceId}] Kinesis Shutdown initiated\n`;

        if (this.queueStats.size > 0) {
            let hasStats = false;
            for (const [queue, stats] of this.queueStats) {
                if (stats.produced > 0 || stats.processed > 0) {
                    statsMessage += `${queue}: Produced ${stats.produced}, Processed ${stats.processed}\n`;
                    hasStats = true;
                }
            }
            if (!hasStats) {
                statsMessage += `No messages processed during this session\n`;
            }
        } else {
            statsMessage += `No messages processed during this session\n`;
        }

        // Notify via callback if provided
        if (this.notifier?.onShutdown) {
            try {
                const allStats = Array.from(this.queueStats.entries()).map(([queue, stats]) => ({
                    queueName: queue,
                    messagesProduced: stats.produced,
                    messagesProcessed: stats.processed
                }));

                // Send individual stats for each queue
                await Promise.all(allStats.map(stat =>
                    this.notifier!.onShutdown!(this.instanceId, stat)
                ));
            } catch (err) {
                logger.error(`Failed to send shutdown notification: ${err}`);
            }
        }

        // Stop all active consumers in the rebalancer
        await this.shardRebalancer.stopAllConsumers();
        await Promise.allSettled([...this.activeBatches]);

        const releasePromises: Promise<void>[] = [];
        logger.info(`[${this.instanceId}] Releasing actively tracked locks...`);

        // Iterate through the class-level tracking map
        for (const [streamId, heldShards] of this.heldShardsByStream.entries()) {
            const shardLeaser = this.shardLeasers.get(streamId);
            if (!shardLeaser) {
                logger.warn(`[${this.instanceId}] [${streamId}] No shardLeaser found during shutdown`);
                continue;
            }
            if (heldShards.size === 0) {
                logger.info(`[${this.instanceId}] [${streamId}] No shards currently tracked`);
                continue;
            }

            logger.info(`[${this.instanceId}] [${streamId}] Attempting to release ${heldShards.size} tracked shards: ${Array.from(heldShards).join(', ')}`);
            for (const shardId of heldShards) {
                logger.debug(`[${this.instanceId}] [${streamId}] [${shardId}] Releasing lock during shutdown`);
                releasePromises.push(
                    shardLeaser.releaseLock(shardId)
                        .then(() => {
                            logger.debug(`[${this.instanceId}] [${streamId}] [${shardId}] Successfully released lock during shutdown`);
                        })
                        .catch(err => {
                            logger.error(`[${this.instanceId}] [${streamId}] [${shardId}] Error releasing lock during shutdown:`, err);
                        })
                );
            }
        }

        // Wait for all release attempts to settle
        const results = await Promise.allSettled(releasePromises);
        logger.info(`[${this.instanceId}] Lock release attempts completed (${results.filter(r => r.status === 'fulfilled').length} success, ${results.filter(r => r.status === 'rejected').length} failed)`);

        // Cleanup leasers (stop heartbeats etc.)
        logger.info(`[${this.instanceId}] Cleaning up shard leasers (${this.shardLeasers.size})`);
        for (const [streamId, shardLeaser] of this.shardLeasers.entries()) {
            logger.info(`[${this.instanceId}] [${streamId}] Cleaning up leaser`);
            shardLeaser.cleanup();
        }

        this.shardLeasers.clear();
        this.heldShardsByStream.clear();

        // Emit consumer disconnected for all queues this worker was consuming
        if (this.lifecycleProvider?.onConsumerDisconnected) {
            for (const queueId of this.registeredQueues) {
                this.emitLifecycleEvent(
                    this.lifecycleProvider.onConsumerDisconnected,
                    {
                        consumer_id: this.instanceId,
                        consumer_type: 'worker' as const,
                        queue_id: queueId,
                        reason: 'shutdown' as const
                    }
                );
            }
        }

        logger.info(`[${this.instanceId}] Shutdown complete`);
    }

    /**
     * Process a batch of messages from the queue and returns - good for cron based usage
     * @param streamId The stream to process from
     * @param processor Function to process tasks
     * @param limit Maximum number of messages to process
     * @returns void
     */
    async consumeMessagesBatch(streamId: QueueName, processor: Processor<ID>, limit: number = 10): Promise<void> {
        if (this.shutdownOperation) throw new Error('Kinesis queue is shutting down');
        const operation = this.consumeBatch(streamId, processor, limit);
        this.activeBatches.add(operation);
        try {
            return await operation;
        } finally {
            this.activeBatches.delete(operation);
        }
    }

    private async consumeBatch(streamId: QueueName, processor: Processor<ID>, limit: number): Promise<void> {
        streamId = getEnvironmentQueueName(streamId);
        try {
            const shardLeaser = new ShardLeaser(this.shardLockProvider, streamId, this.instanceId, LOCK_TTL_MS, {mode: 'batch'});
            const availableShards = await this.shardManager.listEligibleShards(streamId, shardLeaser, this.config.waitForParents);
            if (!availableShards.length) {
                return;
            }

            let processedCount = 0;
            for (const shardId of availableShards) {
                if (this.shutdownOperation) break;
                if (processedCount >= limit) break;
                if (!(await shardLeaser.acquireLock(shardId))) continue;
                const lost = new AbortController();
                const signal = AbortSignal.any([lost.signal, this.pacingStop.signal]);
                const renew = async () => {
                    if (lost.signal.aborted) return false;
                    const held = await shardLeaser.renewLock(shardId).catch(() => false);
                    if (!held && !lost.signal.aborted) {
                        lost.abort();
                        this.emitLifecycleEvent(this.lifecycleProvider?.onShardEvent, {queue_id: streamId, shard_id: shardId, type: 'lease_lost' as const});
                    }
                    return !lost.signal.aborted;
                };
                let renewal: Promise<void> | undefined;
                const timer = setInterval(() => {
                    if (!renewal) renewal = renew().then(() => { renewal = undefined; });
                }, LOCK_RENEWAL_INTERVAL);
                try {
                    const checkpoint = await shardLeaser.getCheckpoint(shardId);
                    const shardIterator = await this.getBatchProcessingIterator(streamId, shardId, checkpoint);
                    if (!shardIterator) continue;
                    const command = new GetRecordsCommand({
                        ShardIterator: shardIterator,
                        Limit: limit - processedCount,
                    });
                    if (this.readPacer && !(await this.readPacer.wait(streamId, shardId, signal))) break;
                    this.readPacer?.markStarted(streamId, shardId);
                    const recordsResponse = await this.kinesis.send(command);
                    signal.throwIfAborted();
                    if (!recordsResponse.Records) throw new Error('Kinesis did not return records');
                    if (recordsResponse.Records?.length) {
                        const batch = await decodeBatch<ID>(`${streamId}:${shardId}`, recordsResponse.Records, this.config.quarantineMalformed);
                        if (!(await renew())) throw new Error('Lost lease before delivery');
                        signal.throwIfAborted();
                        const result = batch.messages.length ? await processor(`kinesis:${streamId}:${shardId}`, batch.messages, signal) : undefined;
                        const count = batch.prefix(result);
                        processedCount += count;
                        const lastSequence = recordsResponse.Records[count - 1]?.SequenceNumber;
                        if (!lastSequence) throw new Error('Record batch has no final sequence number');
                        if (!(await renew())) throw new Error('Cannot checkpoint without an active lease');
                        await shardLeaser.setCheckpoint(shardId, lastSequence);
                        if (count < recordsResponse.Records.length) throw new Error("Incomplete batch");
                    }
                    if (!recordsResponse.NextShardIterator) {
                        if (!(await renew())) throw new Error('Cannot complete shard without an active lease');
                        await shardLeaser.markShardComplete(shardId);
                        this.emitLifecycleEvent(this.lifecycleProvider?.onShardEvent, {queue_id: streamId, shard_id: shardId, type:'complete' as const});
                    }
                } finally {
                    clearInterval(timer);
                    await renewal;
                    await shardLeaser.releaseLock(shardId);
                }
            }
        } catch (error) {
            logger.error(`Error processing batch from Kinesis stream ${streamId}:`, error);
            throw error;
        }
        return;
    }

    private emitLifecycleEvent<T>(
        callback: ((ctx: T) => void | Promise<void>) | undefined,
        ctx: T
    ): void {
        if (!callback) return;
        try {
            const result = callback(ctx);
            if (result instanceof Promise) {
                result.catch(err => logger.error(`[MQ] Lifecycle callback error: ${err}`));
            }
        } catch (err) {
            logger.error(`[MQ] Lifecycle callback error: ${err}`);
        }
    }

    /**
     * Handle when a shard is lost (utility callback)
     */
    private handleShardLost(streamId: QueueName, shardId: string): void {
        const streamShards = this.heldShardsByStream.get(streamId);
        if (streamShards?.has(shardId)) {
            streamShards.delete(shardId);
            logger.info(`[${this.instanceId}] [${streamId}] [${shardId}] Shard removed from tracking due to lost lock`);

            if (streamShards.size === 0) {
                this.heldShardsByStream.delete(streamId);
                logger.info(`[${this.instanceId}] [${streamId}] Removed stream entry from tracking map`);
            }
        }
    }

    private generatePartitionKey(message: BaseMessage<ID>): string {
        if (message.partition_key !== undefined) return message.partition_key;
        if (this.config.defaultPartitionKey) return this.config.defaultPartitionKey(message);
        return message.id == null ? crypto.randomUUID() : String(message.id);
    }

    /**
     * Get iterator for batch processing (inlined from KinesisIteratorManager)
     */
    private async getBatchProcessingIterator(
        streamId: QueueName,
        shardId: string,
        checkpoint: string | null
    ): Promise<string | undefined> {
        const logPrefix = `[${this.instanceId}] [${streamId}] [${shardId}]`;

        try {
            const iteratorType = checkpoint
                ? ShardIteratorType.AFTER_SEQUENCE_NUMBER
                : ShardIteratorType.TRIM_HORIZON;

            logger.debug(`${logPrefix} Getting batch processing iterator: ${iteratorType}${checkpoint ? ' after ' + checkpoint : ''}`);

            const response = await this.kinesis.send(
                new GetShardIteratorCommand({
                    StreamName: streamId as unknown as string,
                    ShardId: shardId,
                    ShardIteratorType: iteratorType,
                    ...(checkpoint && {StartingSequenceNumber: checkpoint}),
                })
            );

            if (!response.ShardIterator) {
                throw new Error(`${logPrefix} Failed to get batch processing iterator`);
            }

            logger.debug(`${logPrefix} Successfully obtained batch processing iterator`);
            return response.ShardIterator;

        } catch (error) {
            logger.error(`${logPrefix} Error getting batch processing iterator:`, error);
            throw error;
        }
    }

}
