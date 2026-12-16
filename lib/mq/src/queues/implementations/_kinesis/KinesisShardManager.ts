import {KinesisClient, ListShardsCommand, type Shard} from '@aws-sdk/client-kinesis';
import type {ShardLeaser} from '../../../shard';
import {Logger, LogLevel} from "@supergrowthai/utils";
import {QueueName} from '../../../core';

const logger = new Logger('ShardManager', LogLevel.INFO);

interface ShardAssignment {
    targetShards: Set<string>;
    shardsToRelease: string[];
}

/**
 * Manages shard discovery and assignment for Kinesis streams
 */
export class KinesisShardManager {
    constructor(
        private kinesis: KinesisClient,
        private instanceId: string
    ) {
    }

    async listShardDetails(streamId: QueueName): Promise<Shard[]> {
        try {
            const shards: Shard[] = [];
            let token: string | undefined;
            do {
                const page = await this.kinesis.send(new ListShardsCommand(token ? {NextToken: token} : {StreamName: streamId}));
                if (!page.Shards) throw new Error('Kinesis did not return shard data');
                if (page.Shards.some(shard => !shard.ShardId)) throw new Error('Kinesis returned a shard without an ID');
                shards.push(...page.Shards);
                token = page.NextToken;
            } while (token);
            return shards;
        } catch (error) {
            logger.error(`[${this.instanceId}] [${streamId}] Error listing shards:`, error);
            throw error;
        }
    }

    async listShards(streamId: QueueName): Promise<string[]> {
        return (await this.listShardDetails(streamId)).flatMap(shard => shard.ShardId ? [shard.ShardId] : []);
    }

    async listEligibleShards(streamId: QueueName, leaser: ShardLeaser, waitForParents = true): Promise<string[]> {
        const shards = await this.listShardDetails(streamId);
        const ids = new Set(shards.flatMap(shard => shard.ShardId ? [shard.ShardId] : []));
        const completed = new Set<string>();
        await Promise.all([...ids].map(async id => { if (await leaser.isShardComplete(id)) completed.add(id); }));
        return shards.flatMap(shard => {
            if (!shard.ShardId || completed.has(shard.ShardId)) return [];
            const parents = [shard.ParentShardId, shard.AdjacentParentShardId];
            return waitForParents && parents.some(parent => parent && ids.has(parent) && !completed.has(parent)) ? [] : [shard.ShardId];
        });
    }

    /**
     * Calculates shard assignments for this instance based on active instances
     * Uses the same round-robin logic from the original implementation
     */
    calculateShardAssignment(
        availableShards: string[],
        activeInstances: string[],
        currentHeldShards: Set<string>
    ): ShardAssignment {
        const instanceCount = activeInstances.length > 0 ? activeInstances.length : 1;
        const currentInstanceIndex = activeInstances.indexOf(this.instanceId);

        if (currentInstanceIndex === -1) {
            logger.warn(`[${this.instanceId}] Instance not found in active list`);
            // Return empty assignment and release all held shards
            return {
                targetShards: new Set<string>(),
                shardsToRelease: Array.from(currentHeldShards)
            };
        }

        // Calculate target shards using the same logic from original
        const targetShards = new Set<string>();
        const shardsPerInstance = Math.ceil(availableShards.length / instanceCount);
        const startIndex = currentInstanceIndex * shardsPerInstance;
        const endIndex = Math.min(startIndex + shardsPerInstance, availableShards.length);

        for (let i = startIndex; i < endIndex; i++) {
            targetShards.add(availableShards[i]);
        }

        // Determine which shards to release
        const shardsToRelease = Array.from(currentHeldShards).filter(
            (shardId) => !targetShards.has(shardId)
        );

        logger.debug(`[${this.instanceId}] Shard assignment calculated:`, {
            targetShards: Array.from(targetShards),
            shardsToRelease,
            totalAvailable: availableShards.length,
            instanceCount,
            instanceIndex: currentInstanceIndex
        });

        return {targetShards, shardsToRelease};
    }
}
