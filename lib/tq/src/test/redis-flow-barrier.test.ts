import {RedisClusterShardLockProvider} from '@supergrowthai/mq';
import {RedisTaskLockProvider} from '../core/locks';
import {expect, test} from 'bun:test';
import Redis from 'ioredis';
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {RedisFlowBarrierProvider} from '../core/flow/RedisFlowBarrierProvider';

test('Redis barrier counts each step once and does not reopen completed flows', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tq-redis-'));
    const socket = join(dir, 'redis.sock');
    const server = Bun.spawn(['redis-server', '--port', '0', '--unixsocket', socket, '--save', '', '--appendonly', 'no'], {stdout: 'ignore', stderr: 'ignore'});
    const redis = new Redis(socket, {retryStrategy: attempts => attempts < 30 ? 50 : null});
    redis.on('error', () => {});
    try {
        await redis.ping();
        const locks = new RedisTaskLockProvider(redis);
        const lease = await locks.acquire('resource', 10000);
        expect(lease).toBeTruthy();
        expect(await locks.acquire('resource', 10000)).toBeNull();
        expect(await lease!.renew()).toBe(true);
        await lease!.release();
        const shards = new RedisClusterShardLockProvider(redis);
        await redis.set('kinesis:checkpoint:shard', '1');
        expect(await shards.getCheckpoint('shard')).toBe('1');
        expect(await shards.acquireLock('shard','a',5000)).toBe(true);
        await shards.setCheckpoint('shard','2','a');
        await shards.releaseLock('shard','a');
        expect(await shards.acquireLock('shard','b',5000)).toBe(true);
        await expect(shards.setCheckpoint('shard','3','a')).rejects.toThrow();
        expect(await shards.getCheckpoint('shard')).toBe('2');
        const barrier = new RedisFlowBarrierProvider(redis, 60);
        await barrier.initBarrier('flow', 2);
        await barrier.initBarrier('flow', 2);
        const first = {step_index: 0, status: 'success' as const};
        await expect(barrier.batchDecrementAndCheck('flow', [{step_index: 2, status: 'success'}])).rejects.toThrow();
        expect(await barrier.batchDecrementAndCheck('flow', [first, first])).toEqual({remaining: 1});
        expect(await barrier.batchDecrementAndCheck('flow', [{step_index: 1, status: 'success'}])).toEqual({remaining: 0});
        expect(await barrier.markAborted('flow')).toBe(false);
        expect(await barrier.isComplete('flow')).toBe(true);
        expect((await barrier.getStepResults('flow')).map(item => item.step_index)).toEqual([0, 1]);
        await barrier.initBarrier('partial', 2);
        const failed = {step_index: 0, status: 'fail' as const, error: 'broken'};
        expect(await barrier.batchDecrementAndCheck('partial', [failed], 'winner', true)).toEqual({remaining:0});
        expect(await barrier.getStepResults('partial')).toEqual([failed]);
        expect(await barrier.batchDecrementAndCheck('partial', [failed], 'winner', true)).toEqual({remaining:0});
        await barrier.confirmJoin('partial','winner');
        expect(await barrier.batchDecrementAndCheck('partial', [failed], 'winner', true)).toEqual({remaining:-1});
        const short = new RedisFlowBarrierProvider(redis, 1);
        await short.initBarrier('slow', 2);
        await short.batchDecrementAndCheck('slow', [first], 'first');
        await short.initBarrier('done', 1);
        await short.batchDecrementAndCheck('done', [first], 'winner');
        await short.confirmJoin('done', 'winner');
        await Bun.sleep(1100);
        expect(await short.getStepResults('done')).toEqual([]);
        await short.initBarrier('done', 1);
        expect(await short.isComplete('done')).toBe(true);
        expect(await short.markAborted('done', 'timeout')).toBe(false);
        expect(await short.getStepResults('slow')).toEqual([first]);
        expect(await short.batchDecrementAndCheck('slow', [{step_index: 1, status: 'success'}], 'second')).toEqual({remaining: 0});
        await barrier.initBarrier('parallel', 2);
        const results = await Promise.all([
            barrier.batchDecrementAndCheck('parallel', [{step_index: 0, status: 'success'}]),
            barrier.batchDecrementAndCheck('parallel', [{step_index: 1, status: 'success'}]),
        ]);
        expect(results.map(result => result.remaining).sort()).toEqual([0, 1]);
    } finally {
        redis.disconnect();
        server.kill();
        await server.exited;
        await rm(dir, {recursive: true, force: true});
    }
}, 15000);
