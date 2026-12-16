import type {MalformedSink} from './delivery';
import {ShardLeaser} from '../../../shard';
import {KinesisShardManager} from './KinesisShardManager.js';
import {KinesisShardConsumer, type ConsumerConfig} from './KinesisShardConsumer.js';
import {KinesisClient} from '@aws-sdk/client-kinesis';
import {Logger, LogLevel} from "@supergrowthai/utils";
import {MessageConsumer, QueueName} from '../../../core';
import type {IAdaptiveStrategy} from '../../../core/interfaces/adaptive-strategy.js';
import {REBALANCE_INTERVAL} from "./constants.js";
import * as NodeUtils from 'node:util';
import {KinesisReadPacer} from './KinesisReadPacer.js';

const logger = new Logger('ShardRebalancer', LogLevel.INFO);

export interface RebalancerConfig<ID = unknown> {
    instanceId: string;
    kinesis: KinesisClient;
    textDecoder: NodeUtils.TextDecoder;
    isRunningCheck: () => boolean;
    isShardHeldCheck: (streamId: QueueName, shardId: string) => boolean;
    onShardLost: (streamId: QueueName, shardId: string) => void;
    onShardConnected?: (streamId: QueueName, shardId: string) => void;
    onShardDisconnected?: (streamId: QueueName, shardId: string, reason: 'rebalance' | 'error' | 'shutdown') => void;
    onShardComplete?: (stream: QueueName, shard: string) => void;
    onCheckpoint?: (streamId: QueueName, shardId: string, checkpoint: string, recordCount: number) => void;
    adaptiveStrategy?: IAdaptiveStrategy;
    onPoisonPill?: (streamId: QueueName, shardId: string, checkpoint: string, recordCount: number) => void;
    onRepeatedFailure?: (streamId: QueueName, shardId: string, checkpoint: string, recordCount: number) => void;
    shardManager?: KinesisShardManager;
    createConsumer?: (config: ConsumerConfig<ID>) => KinesisShardConsumer<ID>;
    waitForParents?: boolean;
    processorTimeoutMs?: number;

    quarantineMalformed?: MalformedSink;
    minReadIntervalMs?: number;
    readPacer?: KinesisReadPacer;
}

/**
 * Orchestrates shard rebalancing across instances
 */
export class KinesisShardRebalancer<ID = unknown> {
    private shardManager: KinesisShardManager;
    private activeConsumers: Map<string, KinesisShardConsumer<ID>> = new Map();
    private activeTasks = new Map<string, Promise<void>>();
    private activeCycles = new Set<Promise<void>>();
    private readonly readPacer?: KinesisReadPacer;

    constructor(private config: RebalancerConfig<ID>) {
        this.shardManager = config.shardManager ?? new KinesisShardManager(config.kinesis, config.instanceId);
        if (config.minReadIntervalMs !== undefined) {
            const pacer = new KinesisReadPacer(config.minReadIntervalMs);
            this.readPacer = config.readPacer ?? pacer;
        } else {
            this.readPacer = config.readPacer;
        }
    }

    /**
     * Start the rebalancing loop for a stream
     */
    async startRebalancing(
        streamId: QueueName,
        shardLeaser: ShardLeaser,
        processor: MessageConsumer<ID>,
        heldShardsByStream: Map<QueueName, Set<string>>
    ): Promise<void> {
        const {instanceId, isRunningCheck} = this.config;
        const currentShardIdsInLoop = new Set<string>(heldShardsByStream.get(streamId) || []);

        while (isRunningCheck()) {
            try {
                logger.debug(`[${instanceId}] [${streamId}] Starting rebalance cycle`);

                const cycle = this.performRebalanceCycle(
                    streamId,
                    shardLeaser,
                    processor,
                    currentShardIdsInLoop,
                    heldShardsByStream
                );
                this.activeCycles.add(cycle);
                try {
                    await cycle;
                } finally {
                    this.activeCycles.delete(cycle);
                }

                logger.debug(`[${instanceId}] [${streamId}] Rebalance cycle ended. Actively tracked shards: ${Array.from(heldShardsByStream.get(streamId) || []).join(', ')}`);

                // Wait for next rebalance cycle
                await new Promise(resolve => setTimeout(resolve, REBALANCE_INTERVAL));

            } catch (error) {
                logger.error(`[${instanceId}] [${streamId}] Error during rebalancing loop:`, error);
                await new Promise(resolve => setTimeout(resolve, REBALANCE_INTERVAL));
            }
        }

        logger.info(`[${instanceId}] [${streamId}] Rebalancing loop terminated`);
    }

    /**
     * Stop all active consumers
     */
    async stopAllConsumers(): Promise<void> {
        const {instanceId} = this.config;
        const consumerCount = this.activeConsumers.size;

        if (consumerCount > 0) {
            logger.info(`[${instanceId}] Stopping ${consumerCount} active consumers`);

            for (const [consumerKey, consumer] of this.activeConsumers) {
                logger.debug(`[${instanceId}] Stopping consumer: ${consumerKey}`);
                consumer.stop();
            }
        }

        await Promise.allSettled([...this.activeCycles]);
        await Promise.allSettled([...this.activeTasks.values()]);
        this.activeConsumers.clear();
        logger.info(`[${instanceId}] All consumers stopped and cleaned up`);
    }

    /**
     * Perform a single rebalance cycle
     */
    private async performRebalanceCycle(
        streamId: QueueName,
        shardLeaser: ShardLeaser,
        processor: MessageConsumer<ID>,
        currentShardIdsInLoop: Set<string>,
        heldShardsByStream: Map<QueueName, Set<string>>
    ): Promise<void> {
        const {instanceId} = this.config;

        // List available shards
        const availableShards = await this.shardManager.listEligibleShards(streamId, shardLeaser, this.config.waitForParents);
        if (!availableShards.length) {
            logger.info(`[${instanceId}] [${streamId}] No shards found, waiting...`);
            return;
        }

        logger.debug(`[${instanceId}] [${streamId}] Available shards: ${availableShards.join(', ')}`);

        // Get active instances
        const activeInstances = await shardLeaser.getActiveInstances();
        logger.debug(`[${instanceId}] [${streamId}] Active instances: ${activeInstances.join(', ')}`);

        if (!activeInstances.includes(instanceId)) {
            logger.warn(`[${instanceId}] [${streamId}] Instance not found in active list`);
            await this.releaseAllShards(streamId, shardLeaser, currentShardIdsInLoop, heldShardsByStream);
            return;
        }

        // Calculate shard assignments
        const {targetShards, shardsToRelease} = this.shardManager.calculateShardAssignment(
            availableShards,
            activeInstances,
            currentShardIdsInLoop
        );

        logger.debug(`[${instanceId}] [${streamId}] Target shards: ${Array.from(targetShards).join(', ')}`);

        // Release shards that should no longer be owned
        await this.releaseShards(streamId, shardLeaser, shardsToRelease, currentShardIdsInLoop, heldShardsByStream);

        // Try to acquire new target shards
        await this.acquireShards(streamId, shardLeaser, processor, targetShards, currentShardIdsInLoop, heldShardsByStream);
    }

    /**
     * Release shards that should no longer be owned by this instance
     */
    private async releaseShards(
        streamId: QueueName,
        shardLeaser: ShardLeaser,
        shardsToRelease: string[],
        currentShardIdsInLoop: Set<string>,
        heldShardsByStream: Map<QueueName, Set<string>>
    ): Promise<void> {
        const {instanceId} = this.config;

        for (const shardId of shardsToRelease) {
            logger.info(`[${instanceId}] [${streamId}] [${shardId}] Releasing shard due to rebalance`);
            this.config.onShardDisconnected?.(streamId, shardId, 'rebalance');

            // CRITICAL FIX: Properly stop and cleanup consumer
            await this.stopAndCleanupConsumer(streamId, shardId);

            await this.releaseShardLock(streamId, shardLeaser, shardId, heldShardsByStream);
            currentShardIdsInLoop.delete(shardId);
        }
    }

    /**
     * Try to acquire new target shards
     */
    private async acquireShards(
        streamId: QueueName,
        shardLeaser: ShardLeaser,
        processor: MessageConsumer<ID>,
        targetShards: Set<string>,
        currentShardIdsInLoop: Set<string>,
        heldShardsByStream: Map<QueueName, Set<string>>
    ): Promise<void> {
        const {instanceId, kinesis, textDecoder, isRunningCheck, isShardHeldCheck, onShardLost} = this.config;

        for (const shardId of targetShards) {
            if (!isRunningCheck()) return;
            if (!currentShardIdsInLoop.has(shardId)) {
                logger.debug(`[${instanceId}] [${streamId}] [${shardId}] Attempting to acquire lock`);

                try {
                    const hasLock = await shardLeaser.acquireLock(shardId);

                    if (hasLock) {
                        if (!isRunningCheck()) {
                            await shardLeaser.releaseLock(shardId);
                            return;
                        }
                        logger.info(`[${instanceId}] [${streamId}] [${shardId}] Lock acquired successfully`);
                        this.config.onShardConnected?.(streamId, shardId);

                        // Update tracking
                        if (!heldShardsByStream.has(streamId)) {
                            heldShardsByStream.set(streamId, new Set());
                        }
                        heldShardsByStream.get(streamId)!.add(shardId);
                        currentShardIdsInLoop.add(shardId);

                        logger.debug(`[${instanceId}] [${streamId}] [${shardId}] Starting consumption task`);

                        // Start consuming
                        this.startShardConsumer(
                            streamId,
                            shardId,
                            shardLeaser,
                            processor,
                            currentShardIdsInLoop,
                            heldShardsByStream
                        );

                    } else {
                        logger.info(`[${instanceId}] [${streamId}] [${shardId}] Failed to acquire lock`);
                    }
                } catch (error) {
                    logger.error(`[${instanceId}] [${streamId}] [${shardId}] Error during lock acquisition:`, error);
                }
            }
        }
    }

    /**
     * Start a shard consumer
     */
    private startShardConsumer(
        streamId: QueueName,
        shardId: string,
        shardLeaser: ShardLeaser,
        processor: MessageConsumer<ID>,
        currentShardIdsInLoop: Set<string>,
        heldShardsByStream: Map<QueueName, Set<string>>
    ): void {
        const {instanceId, kinesis, textDecoder, isRunningCheck, isShardHeldCheck} = this.config;
        const consumerKey = `${streamId}-${shardId}`;

        // CRITICAL FIX: Clean up any existing consumer for this shard first
        if (this.activeConsumers.has(consumerKey)) {
            logger.warn(`[${instanceId}] [${streamId}] [${shardId}] Replacing existing consumer`);
            this.activeConsumers.delete(consumerKey);
        }

        const consumerConfig: ConsumerConfig<ID> = {
            instanceId,
            streamId,
            shardId,
            kinesis,
            shardLeaser,
            processor,
            textDecoder,
            processorTimeoutMs: this.config.processorTimeoutMs,
            onShardLost: () => {
                this.config.onShardLost(streamId, shardId);
                logger.debug(`[${instanceId}] [${streamId}] [${shardId}] Shard lost callback triggered`);
                this.config.onShardDisconnected?.(streamId, shardId, 'error');
                currentShardIdsInLoop.delete(shardId);
                this.removeFromHeldShards(streamId, shardId, heldShardsByStream);
                // CRITICAL FIX: Remove from active consumers map
                this.activeConsumers.delete(consumerKey);
            },
            isRunningCheck,
            isShardHeldCheck,
            onShardComplete: () => this.config.onShardComplete?.(streamId, shardId),
            onCheckpoint: this.config.onCheckpoint
                ? (sid, checkpoint, recordCount) => this.config.onCheckpoint!(streamId, sid, checkpoint, recordCount)
                : undefined,
            adaptiveStrategy: this.config.adaptiveStrategy,
            minReadIntervalMs: this.config.minReadIntervalMs,
            readPacer: this.readPacer,
            quarantineMalformed: this.config.quarantineMalformed,
            onPoisonPill: this.config.onPoisonPill
                ? (sid, checkpoint, recordCount) => this.config.onPoisonPill!(streamId, sid, checkpoint, recordCount)
                : undefined,
            onRepeatedFailure: this.config.onRepeatedFailure
                ? (sid, checkpoint, recordCount) => this.config.onRepeatedFailure!(streamId, sid, checkpoint, recordCount)
                : undefined,
        };
        const consumer = this.config.createConsumer ? this.config.createConsumer(consumerConfig) : new KinesisShardConsumer<ID>(consumerConfig);

        this.activeConsumers.set(consumerKey, consumer);
        logger.debug(`[${instanceId}] [${streamId}] [${shardId}] Consumer added to active map (total: ${this.activeConsumers.size})`);

        // Start consumption in background with comprehensive error handling
        const task = consumer.consume()
            .then(() => {
                logger.info(`[${instanceId}] [${streamId}] [${shardId}] Consumer completed successfully`);
            })
            .catch((error) => {
                logger.error(`[${instanceId}] [${streamId}] [${shardId}] Unhandled error in consumption:`, error);
            })
            .finally(() => {
                // CRITICAL FIX: Always cleanup consumer from map
                logger.debug(`[${instanceId}] [${streamId}] [${shardId}] Cleaning up consumer`);
                currentShardIdsInLoop.delete(shardId);
                this.activeConsumers.delete(consumerKey);
                this.activeTasks.delete(consumerKey);
                this.removeFromHeldShards(streamId, shardId, heldShardsByStream);
                logger.debug(`[${instanceId}] [${streamId}] [${shardId}] Consumer cleanup completed (remaining: ${this.activeConsumers.size})`);
            });
        this.activeTasks.set(consumerKey, task);
    }

    /**
     * Release all shards when instance is not active
     */
    private async releaseAllShards(
        streamId: QueueName,
        shardLeaser: ShardLeaser,
        currentShardIdsInLoop: Set<string>,
        heldShardsByStream: Map<QueueName, Set<string>>
    ): Promise<void> {
        const {instanceId} = this.config;

        // CRITICAL FIX: Stop all consumers for this stream first
        const consumersToStop = Array.from(this.activeConsumers.keys())
            .filter(key => key.startsWith(`${streamId}-`));

        for (const consumerKey of consumersToStop) {
            const shardId = consumerKey.substring((streamId as string).length + 1);
            this.config.onShardDisconnected?.(streamId, shardId, 'shutdown');
            await this.stopAndCleanupConsumer(streamId, shardId);
        }

        // Then release all shard locks
        for (const shardId of Array.from(currentShardIdsInLoop)) {
            logger.warn(`[${instanceId}] [${streamId}] [${shardId}] Releasing potentially orphaned lock`);
            await this.releaseShardLock(streamId, shardLeaser, shardId, heldShardsByStream);
            currentShardIdsInLoop.delete(shardId);
        }
    }

    /**
     * Release a shard lock and update state
     */
    private async releaseShardLock(
        streamId: QueueName,
        shardLeaser: ShardLeaser,
        shardId: string,
        heldShardsByStream: Map<QueueName, Set<string>>
    ): Promise<void> {
        const {instanceId} = this.config;

        try {
            await shardLeaser.releaseLock(shardId);
            logger.debug(`[${instanceId}] [${streamId}] [${shardId}] Successfully released lock`);
        } catch (error) {
            logger.error(`[${instanceId}] [${streamId}] [${shardId}] Error releasing lock:`, error);
        } finally {
            this.removeFromHeldShards(streamId, shardId, heldShardsByStream);
        }
    }

    /**
     * Remove shard from held shards tracking
     */
    private removeFromHeldShards(
        streamId: QueueName,
        shardId: string,
        heldShardsByStream: Map<QueueName, Set<string>>
    ): void {
        const {instanceId} = this.config;

        const streamShards = heldShardsByStream.get(streamId);
        if (streamShards?.has(shardId)) {
            streamShards.delete(shardId);
            logger.info(`[${instanceId}] [${streamId}] [${shardId}] Untracked shard`);

            if (streamShards.size === 0) {
                heldShardsByStream.delete(streamId);
                logger.info(`[${instanceId}] [${streamId}] Removed stream entry from tracking map`);
            }
        }
    }

    /**
     * Stop and cleanup a specific consumer
     */
    private async stopAndCleanupConsumer(streamId: QueueName, shardId: string): Promise<void> {
        const {instanceId} = this.config;
        const consumerKey = `${streamId}-${shardId}`;
        const consumer = this.activeConsumers.get(consumerKey);

        if (consumer) {
            logger.debug(`[${instanceId}] [${streamId}] [${shardId}] Stopping consumer`);
            consumer.stop();
            await this.activeTasks.get(consumerKey);
            this.activeConsumers.delete(consumerKey);
            logger.debug(`[${instanceId}] [${streamId}] [${shardId}] Consumer removed from map (remaining: ${this.activeConsumers.size})`);
        } else {
            logger.debug(`[${instanceId}] [${streamId}] [${shardId}] No active consumer found to stop`);
        }
    }
}
