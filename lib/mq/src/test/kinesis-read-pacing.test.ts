import {acknowledgeAll} from "../core";
import {expect, spyOn, test} from 'bun:test';
import {GetRecordsCommand, GetShardIteratorCommand, KinesisClient} from '@aws-sdk/client-kinesis';
import {EJSON} from 'bson';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {KinesisShardConsumer} from '../queues/implementations/_kinesis/KinesisShardConsumer';
import {KinesisReadPacer} from '../queues/implementations/_kinesis/KinesisReadPacer';
import {ShardLeaser} from '../shard/leaser';
import {FileShardLockProvider} from '../shard/lock-providers/FileShardLockProvider';

declare module '../core/types.js' {
    interface QueueRegistry {'pacing-second-stream': 'pacing-second-stream'}
}

test('paces successive nonempty reads from their start and preserves checkpoints', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mq-pacing-'));
    await Promise.all(['locks', 'checkpoints', 'heartbeats'].map(name => mkdir(join(dir, name))));
    const leaser = new ShardLeaser(new FileShardLockProvider(dir), 'test-queue', 'worker');
    expect(await leaser.acquireLock('shard')).toBe(true);
    const now = new Date();
    const data = new TextEncoder().encode(EJSON.stringify({id: '1', type: 'task', payload: {}, created_at: now, updated_at: now, execute_at: now}));
    const reads: number[] = [];
    const send = spyOn(KinesisClient.prototype, 'send').mockImplementation(async command => {
        if (command instanceof GetShardIteratorCommand) return {ShardIterator: 'iterator'};
        if (command instanceof GetRecordsCommand) {
            reads.push(performance.now());
            return {Records: [{SequenceNumber: String(reads.length), Data: data}], ...(reads.length === 1 ? {NextShardIterator: 'next'} : {})};
        }
        throw new Error('unexpected command');
    });
    const consumer = new KinesisShardConsumer({instanceId: 'worker', streamId: 'test-queue', shardId: 'shard', kinesis: new KinesisClient({region: 'test'}), shardLeaser: leaser, processor: async (_, m) => acknowledgeAll(m), textDecoder: new TextDecoder(), isRunningCheck: () => true, isShardHeldCheck: () => true, minReadIntervalMs: 80});
    try {
        await consumer.consume();
        expect(reads).toHaveLength(2);
        expect(reads[1] - reads[0]).toBeGreaterThanOrEqual(78);
        expect(await leaser.getCheckpoint('shard')).toBe('2');
    } finally {
        leaser.cleanup();
        send.mockRestore();
        await rm(dir, {recursive: true, force: true});
    }
});

test('pacing is independent per stream and shard', async () => {
    const pacer = new KinesisReadPacer(80);
    const signal = new AbortController().signal;
    pacer.markStarted('test-queue', 'a');
    const started = performance.now();
    expect(await pacer.wait('test-queue', 'b', signal)).toBe(true);
    expect(await pacer.wait('pacing-second-stream', 'a', signal)).toBe(true);
    expect(performance.now() - started).toBeLessThan(60);
    expect(await pacer.wait('test-queue', 'a', signal)).toBe(true);
    expect(performance.now() - started).toBeGreaterThanOrEqual(78);
});

test('rejects invalid intervals while allowing zero', () => {
    expect(() => new KinesisReadPacer(-1)).toThrow();
    expect(() => new KinesisReadPacer(Number.NaN)).toThrow();
    expect(() => new KinesisReadPacer(0)).not.toThrow();
});

test('time spent processing counts toward the interval', async () => {
    let now = 0;
    const clock = spyOn(performance, 'now').mockImplementation(() => now);
    try {
        const pacer = new KinesisReadPacer(1000);
        pacer.markStarted('test-queue', 'a');
        now = 1200;
        expect(await pacer.wait('test-queue', 'a', new AbortController().signal)).toBe(true);
    } finally {
        clock.mockRestore();
    }
}, 1000);

test.each(['empty', 'throttle'] as const)('preserves the longer %s delay', async mode => {
    const dir = await mkdtemp(join(tmpdir(), 'mq-pacing-delay-'));
    await Promise.all(['locks', 'checkpoints', 'heartbeats'].map(name => mkdir(join(dir, name))));
    const leaser = new ShardLeaser(new FileShardLockProvider(dir), 'test-queue', 'worker');
    expect(await leaser.acquireLock('shard')).toBe(true);
    const reads: number[] = [];
    let throttled = false;
    const send = spyOn(KinesisClient.prototype, 'send').mockImplementation(async command => {
        if (command instanceof GetShardIteratorCommand) return {ShardIterator: 'iterator'};
        if (command instanceof GetRecordsCommand) {
            reads.push(performance.now());
            if (reads.length === 1 && mode === 'throttle') {
                const error = new Error('throttled');
                error.name = 'ProvisionedThroughputExceededException';
                throw error;
            }
            return reads.length === 1 ? {Records: [], NextShardIterator: 'next'} : {Records: []};
        }
        throw new Error('unexpected command');
    });
    const adaptiveStrategy = {
        getBatchSize: () => 50,
        shouldBackoff: () => false,
        getProcessingDelay: () => 120,
        recordBatchResult: (result: {throttled: boolean}) => { if (result.throttled) throttled = true; },
        getSnapshot: () => ({currentBatchSize: 50, currentDelay: 120, consecutiveSuccesses: 0, consecutiveFailures: 0, backoffUntil: null, hotTaskTypes: []}),
    };
    const consumer = new KinesisShardConsumer({instanceId: 'worker', streamId: 'test-queue', shardId: 'shard', kinesis: new KinesisClient({region: 'test'}), shardLeaser: leaser, processor: async (_, m) => acknowledgeAll(m), textDecoder: new TextDecoder(), isRunningCheck: () => true, isShardHeldCheck: () => true, minReadIntervalMs: 40, adaptiveStrategy});
    try {
        await consumer.consume();
        expect(reads).toHaveLength(2);
        expect(reads[1] - reads[0]).toBeGreaterThanOrEqual(115);
        expect(throttled).toBe(mode === 'throttle');
    } finally {
        leaser.cleanup();
        send.mockRestore();
        await rm(dir, {recursive: true, force: true});
    }
});

test('stopping during the pacing wait does not start another read', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mq-pacing-stop-'));
    await Promise.all(['locks', 'checkpoints', 'heartbeats'].map(name => mkdir(join(dir, name))));
    const leaser = new ShardLeaser(new FileShardLockProvider(dir), 'test-queue', 'worker');
    expect(await leaser.acquireLock('shard')).toBe(true);
    const now = new Date();
    const data = new TextEncoder().encode(EJSON.stringify({id: '1', type: 'task', payload: {}, created_at: now, updated_at: now, execute_at: now}));
    let reads = 0;
    let entered = () => {};
    const processed = new Promise<void>(resolve => { entered = resolve; });
    const send = spyOn(KinesisClient.prototype, 'send').mockImplementation(async command => {
        if (command instanceof GetShardIteratorCommand) return {ShardIterator: 'iterator'};
        if (command instanceof GetRecordsCommand) { reads++; return {Records: [{SequenceNumber: '1', Data: data}], NextShardIterator: 'next'}; }
        throw new Error('unexpected command');
    });
    const consumer = new KinesisShardConsumer({instanceId: 'worker', streamId: 'test-queue', shardId: 'shard', kinesis: new KinesisClient({region: 'test'}), shardLeaser: leaser, processor: async (_, m) => { entered(); return acknowledgeAll(m); }, textDecoder: new TextDecoder(), isRunningCheck: () => true, isShardHeldCheck: () => true, minReadIntervalMs: 1000});
    try {
        const consuming = consumer.consume();
        await processed;
        await new Promise(resolve => setTimeout(resolve, 40));
        const stoppedAt = performance.now();
        consumer.stop();
        await consuming;
        expect(reads).toBe(1);
        expect(performance.now() - stoppedAt).toBeLessThan(300);
    } finally {
        leaser.cleanup();
        send.mockRestore();
        await rm(dir, {recursive: true, force: true});
    }
});
