import {acknowledgeAll} from "../core";
import {expect, test, spyOn} from 'bun:test';
import {GetRecordsCommand, GetShardIteratorCommand, KinesisClient, ListShardsCommand} from '@aws-sdk/client-kinesis';
import {EJSON} from 'bson';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {KinesisQueue} from '../queues/implementations/kinesis';
import {FileShardLockProvider} from '../shard/lock-providers/FileShardLockProvider';

test('batch consumption drains a parent once before starting its child', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mq-batch-'));
    await Promise.all(['locks', 'checkpoints', 'heartbeats'].map(name => mkdir(join(dir, name))));
    const now = new Date();
    const data = new TextEncoder().encode(EJSON.stringify({id: '1', type: 'task', payload: {}, created_at: now, updated_at: now, execute_at: now}));
    const opened: string[] = [];
    const send = spyOn(KinesisClient.prototype, 'send').mockImplementation(async command => {
        if (command instanceof ListShardsCommand) return {Shards: [{ShardId: 'parent'}, {ShardId: 'child', ParentShardId: 'parent'}]};
        if (command instanceof GetShardIteratorCommand) { opened.push(command.input.ShardId ?? ''); return {ShardIterator: command.input.ShardId}; }
        if (command instanceof GetRecordsCommand) return command.input.ShardIterator === 'parent'
            ? {Records: [{SequenceNumber: '1', Data: data}]}
            : {Records: [], NextShardIterator: 'child-next'};
        throw new Error('unexpected command');
    });
    const provider = new FileShardLockProvider(dir);
    const heartbeat = spyOn(provider, 'sendHeartbeat');
    const queue = new KinesisQueue({instanceId: 'worker', shardLockProvider: provider});
    let processed = 0;
    try {
        await queue.consumeMessagesBatch('test-queue', async (_consumer, messages) => { processed += messages.length; return acknowledgeAll(messages); });
        await queue.consumeMessagesBatch('test-queue', async (_consumer, messages) => { processed += messages.length; return acknowledgeAll(messages); });
        expect(opened).toEqual(['parent', 'child']);
        expect(processed).toBe(1);
        expect(heartbeat).not.toHaveBeenCalled();
    } finally {
        await queue.shutdown();
        send.mockRestore();
        await rm(dir, {recursive: true, force: true});
    }
});

test('batch reads of the same shard respect the interval across invocations', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mq-batch-pace-'));
    await Promise.all(['locks', 'checkpoints', 'heartbeats'].map(name => mkdir(join(dir, name))));
    const reads: number[] = [];
    const send = spyOn(KinesisClient.prototype, 'send').mockImplementation(async command => {
        if (command instanceof ListShardsCommand) return {Shards: [{ShardId: 'shard'}]};
        if (command instanceof GetShardIteratorCommand) return {ShardIterator: 'iterator'};
        if (command instanceof GetRecordsCommand) { reads.push(performance.now()); return {Records: [], NextShardIterator: 'next'}; }
        throw new Error('unexpected command');
    });
    const queue = new KinesisQueue({instanceId: 'worker', shardLockProvider: new FileShardLockProvider(dir), minReadIntervalMs: 80});
    try {
        await queue.consumeMessagesBatch('test-queue', async (_, m) => acknowledgeAll(m));
        await queue.consumeMessagesBatch('test-queue', async (_, m) => acknowledgeAll(m));
        expect(reads).toHaveLength(2);
        expect(reads[1] - reads[0]).toBeGreaterThanOrEqual(78);
    } finally {
        await queue.shutdown();
        send.mockRestore();
        await rm(dir, {recursive: true, force: true});
    }
});

test('shutdown times out without releasing an active batch and finishes after the processor settles', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mq-batch-stop-'));
    await Promise.all(['locks', 'checkpoints', 'heartbeats'].map(name => mkdir(join(dir, name))));
    const now = new Date();
    const data = new TextEncoder().encode(EJSON.stringify({id: '1', type: 'task', payload: {}, created_at: now, updated_at: now, execute_at: now}));
    const send = spyOn(KinesisClient.prototype, 'send').mockImplementation(async command => {
        if (command instanceof ListShardsCommand) return {Shards: [{ShardId: 'shard'}]};
        if (command instanceof GetShardIteratorCommand) return {ShardIterator: 'iterator'};
        if (command instanceof GetRecordsCommand) return {Records: [{SequenceNumber: '1', Data: data}], NextShardIterator: 'next'};
        throw new Error('unexpected command');
    });
    const provider = new FileShardLockProvider(dir);
    const release = spyOn(provider, 'releaseLock');
    const queue = new KinesisQueue({instanceId: 'worker', shardLockProvider: provider, shutdownTimeoutMs: 20});
    let resume = () => {};
    let entered = () => {};
    const blocked = new Promise<void>(resolve => { resume = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const batch = queue.consumeMessagesBatch('test-queue', async (_, m) => { entered(); await blocked; return acknowledgeAll(m); });
    try {
        await started;
        await expect(queue.shutdown()).rejects.toThrow('shutdown exceeded');
        expect(release).not.toHaveBeenCalled();
        resume();
        await batch;
        await queue.shutdown();
        expect(release).toHaveBeenCalled();
    } finally {
        resume();
        await batch;
        await queue.shutdown();
        send.mockRestore();
        await rm(dir, {recursive: true, force: true});
    }
});
