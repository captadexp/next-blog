import {Cluster, Redis} from 'ioredis';
import {IShardLockProvider} from './IShardLockProvider.js';

/**
 * Redis-based distributed shard lock provider.
 *
 * @description Production-ready lock provider using Redis for distributed locking.
 * Uses Lua scripts for atomic operations to prevent race conditions.
 *
 * @use-case Multi-server Kinesis production deployments
 * @multi-instance SAFE - designed for distributed environments
 * @requires Redis (standalone or cluster)
 *
 * @features
 * - Atomic lock acquisition with SET NX PX
 * - Ownership-verified lock renewal via Lua script
 * - Atomic lock release via Lua script
 * - Checkpoint persistence in Redis
 * - Instance heartbeat tracking
 *
 * @example
 * ```typescript
 * const redis = new Redis({ host: 'localhost', port: 6379 });
 * const lockProvider = new RedisClusterShardLockProvider(redis);
 * ```
 */
export class RedisClusterShardLockProvider implements IShardLockProvider {
    constructor(private readonly client: Cluster | Redis) {
    }

    async acquireLock(shardId: string, instanceId: string, lockTTLMs: number) {
        const result = await this.client.set(
            `kinesis:{${shardId}}:lock`,
            instanceId,
            'PX',
            lockTTLMs,
            'NX' // Only set if not exists
        );

        return result === 'OK';
    }

    private checkpointKey(id: string) {
        return `kinesis:{${id.replace(/:shard-end$/, '')}}:${id.endsWith(':shard-end') ? 'end' : 'checkpoint'}`;
    }

    async setCheckpoint(id: string, sequenceNumber: string, owner: string | undefined) {
        if (!owner) throw new Error('Missing lease');
        const held = await this.client.eval(`
            if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
            redis.call('SET', KEYS[2], ARGV[2])
            return 1`, 2, `kinesis:{${id.replace(/:shard-end$/, '')}}:lock`, this.checkpointKey(id), owner, sequenceNumber);
        if (!held) throw new Error('Lost shard lease');
    }

    async getCheckpoint(shardId: string): Promise<string | null> {
        return (await this.client.get(this.checkpointKey(shardId))) ?? this.client.get(`kinesis:checkpoint:${shardId}`);
    }

    async renewLock(shardId: string, instanceId: string, lockTTLMs: number): Promise<boolean> {
        // Use Lua script to atomically verify ownership before extending TTL
        const lua = `
            if redis.call("GET", KEYS[1]) == ARGV[1] then
                return redis.call("PEXPIRE", KEYS[1], ARGV[2])
            else
                return 0
            end
        `;
        const result = await this.client.eval(
            lua,
            1,
            `kinesis:{${shardId}}:lock`,
            instanceId,
            lockTTLMs.toString()
        );
        return result === 1;
    }

    async releaseLock(key: string, instanceId: string): Promise<void> {
        const lua = `
      if redis.call("GET", KEYS[1]) == ARGV[1] then
        return redis.call("DEL", KEYS[1])
      else
        return 0
      end
    `;
        await this.client.eval(lua, 1, `kinesis:{${key}}:lock`, instanceId);
    }

    async sendHeartbeat(streamId: string, instanceId: string, ttlMs: number): Promise<void> {
        const timestamp = Date.now().toString();

        // Use multi to ensure atomic operation
        await this.client
            .multi()
            .hset(`kinesis:heartbeats:${streamId}`, instanceId, timestamp)
            .expire(`kinesis:heartbeats:${streamId}`, ttlMs / 1000)
            .exec();
    }

    async getActiveInstances(streamId: string): Promise<string[]> {
        const heartbeatsKey = `kinesis:heartbeats:${streamId}`;
        const cutoffTime = Date.now() - 30000; // Consider instances dead after 30 seconds of no heartbeat

        // Get all heartbeats
        const heartbeats = await this.client.hgetall(heartbeatsKey);
        if (!heartbeats) return [];

        // Filter active instances
        return Object.entries(heartbeats)
            .filter(([_, timestamp]) => parseInt(timestamp) > cutoffTime)
            .map(([instanceId]) => instanceId)
            .sort(); // Sort for consistent ordering
    }
}
