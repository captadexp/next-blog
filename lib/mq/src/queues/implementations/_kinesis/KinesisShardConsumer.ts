import {decodeBatch, type MalformedSink} from './delivery';
import {
    GetRecordsCommand,
    GetRecordsCommandOutput,
    GetShardIteratorCommand,
    KinesisClient,
    ShardIteratorType
} from '@aws-sdk/client-kinesis';
import {ShardLeaser} from '../../../shard';
import {MessageConsumer, QueueName} from '../../../core';
import type {IAdaptiveStrategy} from '../../../core';
import {Logger, LogLevel} from "@supergrowthai/utils";
import {EJSON} from "bson";
import {
    BATCH_RECORD_LIMIT,
    LOCK_RENEWAL_INTERVAL,
    MAX_CONSECUTIVE_ERRORS,
    PROCESSING_DELAY
} from "./constants";
import {transformTask} from "./task-transformer.js";
import * as NodeUtils from 'node:util';
import {KinesisReadPacer} from './KinesisReadPacer.js';

const logger = new Logger('ShardConsumer', LogLevel.INFO);

const POISON_PILL_THRESHOLD = 3;

export interface ConsumerConfig<ID = unknown> {
    instanceId: string;
    streamId: QueueName;
    shardId: string;
    kinesis: KinesisClient;
    shardLeaser: ShardLeaser;
    processor: MessageConsumer<ID>;
    textDecoder: NodeUtils.TextDecoder;
    onShardComplete?: () => void;
    onShardLost?: () => void;
    isRunningCheck: () => boolean;
    isShardHeldCheck: (streamId: QueueName, shardId: string) => boolean;
    onCheckpoint?: (shardId: string, checkpoint: string, recordCount: number) => void;
    adaptiveStrategy?: IAdaptiveStrategy;
    onPoisonPill?: (shardId: string, checkpoint: string, recordCount: number) => void;
    onRepeatedFailure?: (shardId: string, checkpoint: string, recordCount: number) => void;
    quarantineMalformed?: MalformedSink;
    minReadIntervalMs?: number;
    processorTimeoutMs?: number;
    readPacer?: KinesisReadPacer;
}

/**
 * Handles consumption from a single Kinesis shard
 */
export class KinesisShardConsumer<ID = unknown> {
    private shardIterator: string | undefined;
    private renewalTimer: NodeJS.Timeout | null = null;
    private consecutiveErrorCount = 0;
    private readonly ownership = new AbortController();
    private isRenewing = false;
    private isShuttingDown = false;
    private stopped = false;
    private readonly pacingStop = new AbortController();
    private readonly readPacer?: KinesisReadPacer;

    // Poison pill tracking (K1)
    private lastCheckpoint: string | null = null;
    private checkpointFailureCount = 0;

    constructor(private config: ConsumerConfig<ID>) {
        if (config.minReadIntervalMs !== undefined) {
            const pacer = new KinesisReadPacer(config.minReadIntervalMs);
            this.readPacer = config.readPacer ?? pacer;
        } else {
            this.readPacer = config.readPacer;
        }
        const {instanceId, streamId, shardId} = config;
    }

    /**
     * Signal the consumer to stop its processing loop
     */
    stop(): void {
        this.stopped = true;
        this.pacingStop.abort();
    }

    /**
     * Start consuming from the shard
     */
    async consume(): Promise<void> {
        const {instanceId, streamId, shardId} = this.config;
        const logPrefix = `[${instanceId}] [${streamId}] [${shardId}]`;

        logger.debug(`${logPrefix} Starting consumption`);

        try {
            // Initialize iterator
            await this.initializeIterator();

            if (!this.shardIterator) {
                logger.warn(`${logPrefix} Failed to get initial shard iterator`);
                return;
            }

            // Start lock renewal
            this.startLockRenewal();

            logger.info(`${logPrefix} Entering main processing loop`);

            // Main processing loop
            await this.processRecords();

        } catch (error) {
            logger.error(`${logPrefix} Unrecoverable error during consumption:`, error);
        } finally {
            await this.cleanup();
            await this.config.shardLeaser.releaseLock(shardId);
        }
    }

    /**
     * Initialize the shard iterator based on checkpoint
     */
    private async initializeIterator(): Promise<void> {
        const {shardLeaser, shardId, kinesis, streamId} = this.config;
        const logPrefix = `[${this.config.instanceId}] [${streamId}] [${shardId}]`;

        const checkpoint = await shardLeaser.getCheckpoint(shardId);
        const iteratorType = checkpoint
            ? ShardIteratorType.AFTER_SEQUENCE_NUMBER
            : ShardIteratorType.TRIM_HORIZON;

        logger.debug(`${logPrefix} Starting iterator type: ${iteratorType}${checkpoint ? ' after ' + checkpoint : ''}`);

        const response = await kinesis.send(
            new GetShardIteratorCommand({
                StreamName: streamId as unknown as string,
                ShardId: shardId,
                ShardIteratorType: iteratorType,
                ...(checkpoint && {StartingSequenceNumber: checkpoint}),
            })
        );

        this.shardIterator = response.ShardIterator;
    }

    private static readonly LOCK_RENEWAL_MAX_RETRIES = 2;
    private static readonly LOCK_RENEWAL_RETRY_DELAY_MS = 2000;

    /**
     * Start the lock renewal timer
     */
    private startLockRenewal(): void {
        const {instanceId, streamId, shardId, shardLeaser, isShardHeldCheck} = this.config;
        const logPrefix = `[${instanceId}] [${streamId}] [${shardId}]`;

        // CRITICAL FIX: Prevent timer leak by clearing existing timer
        if (this.renewalTimer) {
            logger.debug(`${logPrefix} Clearing existing renewal timer before creating new one`);
            clearInterval(this.renewalTimer);
            this.renewalTimer = null;
        }

        this.renewalTimer = setInterval(async () => {
            // Note: isRenewing check is safe - JS event loop ensures check+set are atomic (no await between them)
            if (this.isShuttingDown || this.isRenewing || !isShardHeldCheck(streamId, shardId)) {
                if (this.isShuttingDown) {
                    logger.debug(`${logPrefix} Consumer shutting down, skipping renewal`);
                } else if (!isShardHeldCheck(streamId, shardId)) {
                    this.handleLockRenewalFailure();
                } else if (this.isRenewing) {
                    logger.debug(`${logPrefix} Lock renewal already in progress, skipping`);
                }
                return;
            }

            this.isRenewing = true;
            try {
                let renewed = false;

                for (let attempt = 0; attempt <= KinesisShardConsumer.LOCK_RENEWAL_MAX_RETRIES; attempt++) {
                    try {
                        logger.debug(`${logPrefix} Renewing lock (attempt ${attempt + 1})...`);
                        renewed = await shardLeaser.renewLock(shardId);

                        break;
                    } catch (error) {
                        if (attempt < KinesisShardConsumer.LOCK_RENEWAL_MAX_RETRIES) {
                            logger.warn(`${logPrefix} Lock renewal threw error, retrying in ${KinesisShardConsumer.LOCK_RENEWAL_RETRY_DELAY_MS}ms...`, error);
                            await new Promise(resolve => setTimeout(resolve, KinesisShardConsumer.LOCK_RENEWAL_RETRY_DELAY_MS));
                        } else {
                            logger.error(`${logPrefix} CRITICAL: Lock renewal failed after all retries!`, error);
                        }
                    }
                }

                if (!renewed) {
                    logger.error(`${logPrefix} CRITICAL: Lock renewal failed after ${KinesisShardConsumer.LOCK_RENEWAL_MAX_RETRIES + 1} attempts - lock lost!`);
                    this.handleLockRenewalFailure();
                }
            } finally {
                this.isRenewing = false;
            }
        }, LOCK_RENEWAL_INTERVAL);

        logger.debug(`${logPrefix} Lock renewal timer started`);
    }

    /**
     * Handle lock renewal failure with graceful degradation
     */
    private async requireOwnership() {
        const {streamId, shardId, shardLeaser, isShardHeldCheck} = this.config;
        if (!isShardHeldCheck(streamId, shardId) || !await shardLeaser.renewLock(shardId).catch(() => false)) {
            this.handleLockRenewalFailure();
        }
        this.ownership.signal.throwIfAborted();
    }

    private handleLockRenewalFailure(): void {
        if (this.ownership.signal.aborted) return;
        this.ownership.abort();
        this.stop();
        const {instanceId, streamId, shardId} = this.config;
        const logPrefix = `[${instanceId}] [${streamId}] [${shardId}]`;

        logger.warn(`${logPrefix} Handling lock renewal failure - stopping consumer gracefully`);

        // Signal processing loop to stop
        this.shardIterator = undefined;

        // Trigger shard lost callback
        if (this.config.onShardLost) {
            this.config.onShardLost();
        }

        // Clean up renewal timer
        this.stopLockRenewal();
    }

    /**
     * Stop the lock renewal timer
     */
    private stopLockRenewal(): void {
        if (this.renewalTimer) {
            const {instanceId, streamId, shardId} = this.config;
            const logPrefix = `[${instanceId}] [${streamId}] [${shardId}]`;

            logger.debug(`${logPrefix} Stopping lock renewal timer`);
            clearInterval(this.renewalTimer);
            this.renewalTimer = null;
        }
    }

    /**
     * Main record processing loop
     */
    private async processRecords(): Promise<void> {
        const {instanceId, streamId, shardId, isRunningCheck, isShardHeldCheck, shardLeaser} = this.config;
        const logPrefix = `[${instanceId}] [${streamId}] [${shardId}]`;

        const {adaptiveStrategy} = this.config;

        while (isRunningCheck() && this.shardIterator && !this.stopped) {
            if (!isShardHeldCheck(streamId, shardId)) {
                logger.warn(`${logPrefix} Shard no longer tracked as held`);
                break;
            }

            // Check adaptive backoff
            if (adaptiveStrategy?.shouldBackoff(shardId)) {
                logger.debug(`${logPrefix} Adaptive backoff active, delaying`);
                await new Promise(resolve => setTimeout(resolve, adaptiveStrategy.getProcessingDelay(shardId)));
                continue;
            }

            try {
                if (this.readPacer) {
                    if (!(await this.readPacer.wait(streamId, shardId, this.pacingStop.signal))) break;
                    if (!isRunningCheck() || this.stopped || !isShardHeldCheck(streamId, shardId)) break;
                }
                const recordsResponse = await this.fetchRecords();
                if (!recordsResponse.Records) throw new Error('Kinesis did not return records');

                if (!isRunningCheck() || this.stopped) {
                    logger.info(`${logPrefix} Instance stopping after GetRecords`);
                    break;
                }

                if (recordsResponse.Records?.length) {
                    await this.processRecordBatch(recordsResponse);
                } else if (recordsResponse.NextShardIterator) {
                    const delay = adaptiveStrategy?.getProcessingDelay(shardId) ?? PROCESSING_DELAY;
                    logger.debug(`${logPrefix} No records found, pausing ${delay}ms`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                }

                // Move to next iterator
                if (!recordsResponse.NextShardIterator) {
                    if (!isRunningCheck() || this.stopped) break;
                    await this.requireOwnership();
                    await shardLeaser.markShardComplete(shardId);
                    this.config.onShardComplete?.();
                }
                this.shardIterator = recordsResponse.NextShardIterator;

                if (!this.shardIterator) {
                    logger.info(`${logPrefix} Shard iterator became null (likely shard closed)`);
                    break;
                }

                if (this.consecutiveErrorCount >= MAX_CONSECUTIVE_ERRORS) {
                    logger.error(`${logPrefix} Exceeded maximum consecutive errors`);
                    break;
                }

            } catch (error: any) {
                if (!isRunningCheck() || this.stopped) break;
                await this.handleProcessingError(error);

                if (this.consecutiveErrorCount >= MAX_CONSECUTIVE_ERRORS) break;
            }
        }

        this.logLoopTermination();

    }

    private async fetchRecords(): Promise<GetRecordsCommandOutput> {
        const {kinesis, shardId, adaptiveStrategy} = this.config;
        const logPrefix = `[${this.config.instanceId}] [${this.config.streamId}] [${shardId}]`;

        const limit = adaptiveStrategy?.getBatchSize(shardId) ?? BATCH_RECORD_LIMIT;
        logger.debug(`${logPrefix} Getting records (limit: ${limit})...`);

        const command = new GetRecordsCommand({ShardIterator: this.shardIterator, Limit: limit});
        this.readPacer?.markStarted(this.config.streamId, shardId);
        return await kinesis.send(command);
    }

    /**
     * Process a batch of records
     */
    private async processRecordBatch(recordsResponse: GetRecordsCommandOutput): Promise<void> {
        const {instanceId, streamId, shardId, processor, textDecoder, shardLeaser, adaptiveStrategy} = this.config;
        const logPrefix = `[${instanceId}] [${streamId}] [${shardId}]`;

        const batch = await decodeBatch<ID>(`${streamId}:${shardId}`, recordsResponse.Records!, this.config.quarantineMalformed);
        const {messages} = batch;
        if (recordsResponse.Records!.length > 0) {
            const taskTypes = [...new Set(messages.map(m => m.type))];
            const batchStartTime = Date.now();
            logger.info(`${logPrefix} Processing ${messages.length} messages`);

            // K1: Check poison pill — same checkpoint failing repeatedly
            const currentCheckpoint = recordsResponse.Records![0].SequenceNumber ?? null;
            if (currentCheckpoint && currentCheckpoint === this.lastCheckpoint) {
                this.checkpointFailureCount++;
            } else {
                this.lastCheckpoint = currentCheckpoint;
                this.checkpointFailureCount = 0;
            }

            if (this.checkpointFailureCount >= POISON_PILL_THRESHOLD) {
                logger.error(`${logPrefix} POISON PILL DETECTED: checkpoint ${currentCheckpoint} failed ${this.checkpointFailureCount} times`);

                const lastSequence = recordsResponse.Records![recordsResponse.Records!.length - 1].SequenceNumber;
                if (lastSequence) this.config.onRepeatedFailure?.(shardId, lastSequence, messages.length);

                // Notify adaptive strategy
                adaptiveStrategy?.recordBatchResult({
                    shardId,
                    recordCount: messages.length,
                    successCount: 0,
                    failureCount: messages.length,
                    processingTimeMs: Date.now() - batchStartTime,
                    taskTypes,
                    failedTaskTypes: taskTypes,
                    throttled: false,
                    poisonPill: true,
                });

                this.checkpointFailureCount = 0;
            }

            try {
                await this.requireOwnership();
                if (this.stopped || !this.config.isRunningCheck()) return;
                const {processorTimeoutMs} = this.config;
                const cancellation = new AbortController();
                const signal = AbortSignal.any([this.ownership.signal, cancellation.signal]);
                let timer: ReturnType<typeof setTimeout> | undefined;
                if (processorTimeoutMs !== undefined) {
                    timer = setTimeout(() => {
                        this.stop();
                        cancellation.abort(new Error('Kinesis processor deadline exceeded'));
                    }, processorTimeoutMs);
                }
                let count: number;
                try {
                    const outcome = messages.length ? await processor(`${streamId}:${shardId}`, messages, signal) : undefined;
                    signal.throwIfAborted();
                    count = batch.prefix(outcome);
                } finally {
                    if (timer) clearTimeout(timer);
                }

                logger.debug(`${logPrefix} Processor function returned`);

                const lastSequence = recordsResponse.Records![count - 1]?.SequenceNumber;
                if (!lastSequence) throw new Error('Record batch has no final sequence number');
                if (lastSequence) {
                    await this.requireOwnership();
                    logger.debug(`${logPrefix} Setting checkpoint to ${lastSequence}`);
                    await shardLeaser.setCheckpoint(shardId, lastSequence);
                    this.config.onCheckpoint?.(shardId, lastSequence, count);
                    if (count < recordsResponse.Records!.length) {
                        await this.initializeIterator();
                        throw new Error("Incomplete batch");
                    }
                    this.consecutiveErrorCount = 0;
                }

                // Reset poison pill tracking on success
                this.checkpointFailureCount = 0;
                this.lastCheckpoint = null;

                // Notify adaptive strategy of success
                adaptiveStrategy?.recordBatchResult({
                    shardId,
                    recordCount: messages.length,
                    successCount: messages.length,
                    failureCount: 0,
                    processingTimeMs: Date.now() - batchStartTime,
                    taskTypes,
                    failedTaskTypes: [],
                    throttled: false,
                    poisonPill: false,
                });

            } catch (processorError: any) {
                logger.error(`${logPrefix} Error during task processing:`, processorError);

                // Notify adaptive strategy of failure
                adaptiveStrategy?.recordBatchResult({
                    shardId,
                    recordCount: messages.length,
                    successCount: 0,
                    failureCount: messages.length,
                    processingTimeMs: Date.now() - batchStartTime,
                    taskTypes,
                    failedTaskTypes: taskTypes,
                    throttled: false,
                    poisonPill: false,
                });

                throw processorError;
            }
        }
    }

    /**
     * Handle processing errors
     */
    private async handleProcessingError(error: any): Promise<void> {
        const {instanceId, streamId, shardId, kinesis, shardLeaser, adaptiveStrategy} = this.config;
        const logPrefix = `[${instanceId}] [${streamId}] [${shardId}]`;

        const isThrottle = error.name === 'ProvisionedThroughputExceededException';
        if (!isThrottle) {
            this.consecutiveErrorCount++;
        }
        logger.error(`${logPrefix} Error in processing iteration (Count: ${this.consecutiveErrorCount}):`, error);

        // Notify adaptive strategy of the error
        if (isThrottle) {
            adaptiveStrategy?.recordBatchResult({
                shardId,
                recordCount: 0,
                successCount: 0,
                failureCount: 0,
                processingTimeMs: 0,
                taskTypes: [],
                failedTaskTypes: [],
                throttled: true,
                poisonPill: false,
            });
        }

        if (error.name === 'ExpiredIteratorException') {
            logger.warn(`${logPrefix} Iterator expired, attempting to get new one`);

            try {
                const lastCheckpoint = await shardLeaser.getCheckpoint(shardId);
                const response = await kinesis.send(
                    new GetShardIteratorCommand({
                        StreamName: streamId as unknown as string,
                        ShardId: shardId,
                        ShardIteratorType: lastCheckpoint
                            ? ShardIteratorType.AFTER_SEQUENCE_NUMBER
                            : ShardIteratorType.TRIM_HORIZON,
                        ...(lastCheckpoint && {StartingSequenceNumber: lastCheckpoint}),
                    })
                );

                this.shardIterator = response.ShardIterator;

                if (!this.shardIterator) {
                    logger.error(`${logPrefix} Failed to get new iterator after expiry`);
                } else {
                    logger.info(`${logPrefix} Successfully obtained new iterator`);
                    this.consecutiveErrorCount = 0;
                }
            } catch (iteratorError) {
                logger.error(`${logPrefix} Critical error getting new iterator`, iteratorError);
                this.shardIterator = undefined;
            }

        } else if (isThrottle) {
            const throttleDelay = adaptiveStrategy?.getProcessingDelay(shardId) ?? PROCESSING_DELAY * 5;
            logger.warn(`${logPrefix} Throughput exceeded, backing off ${throttleDelay}ms (not counted as error)`);
            await new Promise(resolve => setTimeout(resolve, throttleDelay));

        } else {
            logger.warn(`${logPrefix} Non-specific error, will retry`);
            await new Promise(resolve => setTimeout(resolve, PROCESSING_DELAY));
        }
    }

    /**
     * Log the reason for loop termination
     */
    private logLoopTermination(): void {
        const {instanceId, streamId, shardId, isRunningCheck} = this.config;
        const logPrefix = `[${instanceId}] [${streamId}] [${shardId}]`;

        logger.info(`${logPrefix} Main processing loop terminated`);

        if (!isRunningCheck()) {
            logger.info(`${logPrefix} Reason: Instance stopping`);
        } else if (!this.shardIterator) {
            logger.info(`${logPrefix} Reason: Iterator became null/undefined`);
        } else {
            logger.warn(`${logPrefix} Reason: Loop broken internally`);
        }
    }

    /**
     * Cleanup resources
     */
    private async cleanup(): Promise<void> {
        const {instanceId, streamId, shardId} = this.config;
        const logPrefix = `[${instanceId}] [${streamId}] [${shardId}]`;

        logger.info(`${logPrefix} Entering cleanup`);

        this.isShuttingDown = true;

        // Wait for any ongoing renewal to complete
        let attempts = 0;
        while (this.isRenewing && attempts < 10) {
            logger.debug(`${logPrefix} Waiting for ongoing renewal to complete...`);
            await new Promise(resolve => setTimeout(resolve, 100));
            attempts++;
        }

        if (this.isRenewing) {
            logger.warn(`${logPrefix} Renewal still in progress after cleanup timeout`);
        }

        // Clean up renewal timer
        this.stopLockRenewal();

        logger.info(`${logPrefix} Cleanup finished`);
    }

}
