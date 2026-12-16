import {acknowledgeAll} from "../core";
import {expect, test, spyOn} from 'bun:test';
import {GetRecordsCommand, GetShardIteratorCommand, KinesisClient} from '@aws-sdk/client-kinesis';
import {KinesisShardConsumer} from '../queues/implementations/_kinesis/KinesisShardConsumer';
import {ShardLeaser} from '../shard/leaser';
import {FileShardLockProvider} from '../shard/lock-providers/FileShardLockProvider';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {EJSON} from 'bson';

for (const phase of ['fetch', 'callback'] as const) {
    test(`lease loss during ${phase} prevents stale work and checkpointing`, async () => {
        const dir = await mkdtemp(join(tmpdir(), 'mq-ownership-'));
        await Promise.all(['locks', 'checkpoints', 'heartbeats'].map(name => mkdir(join(dir, name))));
        const provider = new FileShardLockProvider(dir);
        const leaser = new ShardLeaser(provider, 'test-queue', 'worker');
        const now = new Date();
        const data = new TextEncoder().encode(EJSON.stringify({
            id: 'one', type: 'task', payload: {}, created_at: now, updated_at: now, execute_at: now
        }));
        const client = new KinesisClient({region: 'test'});
        const send = spyOn(client, 'send').mockImplementation(async command => {
            if (command instanceof GetShardIteratorCommand) return {ShardIterator: 'iterator'};
            if (!(command instanceof GetRecordsCommand)) throw new Error('Unexpected Kinesis command');
            if (phase === 'fetch') await leaser.releaseLock('parent');
            return {Records: [{SequenceNumber: '1', Data: data}]};
        });
        const events: string[] = [];
        const consumer = new KinesisShardConsumer({
            instanceId: 'worker', streamId: 'test-queue', shardId: 'parent', kinesis: client,
            shardLeaser: leaser, textDecoder: new TextDecoder(), isRunningCheck: () => true,
            isShardHeldCheck: () => true, onShardLost: () => events.push('lost'),
            async processor(_, messages, signal) {
                events.push('started');
                if (!signal) throw new Error('Expected cancellation signal');
                await leaser.releaseLock('parent');
                if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), {once: true}));
                events.push('cancelled');
                return acknowledgeAll(messages);
            }
        });
        try {
            expect(await leaser.acquireLock('parent')).toBe(true);
            await consumer.consume();
            expect(events).toEqual(phase === 'fetch' ? ['lost'] : ['started', 'lost', 'cancelled']);
            expect(await leaser.getCheckpoint('parent')).toBeNull();
            expect(await leaser.isShardComplete('parent')).toBe(false);
        } finally {
            leaser.cleanup();
            send.mockRestore();
            client.destroy();
            await rm(dir, {recursive: true, force: true});
        }
    }, 25000);
}

test('does not complete a closed shard when its final processor fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mq-end-'));
    await Promise.all(['locks', 'checkpoints', 'heartbeats'].map(name => mkdir(join(dir, name))));
    const leaser = new ShardLeaser(new FileShardLockProvider(dir), 'test-queue', 'worker');
    expect(await leaser.acquireLock('parent')).toBe(true);
    let running = true;
    const now = new Date();
    const data = new TextEncoder().encode(EJSON.stringify({id: '1', type: 'task', payload: {}, created_at: now, updated_at: now, execute_at: now}));
    const send = spyOn(KinesisClient.prototype, 'send').mockImplementation(async command => {
        if (command instanceof GetShardIteratorCommand) return {ShardIterator: 'iterator'};
        if (command instanceof GetRecordsCommand) return {Records: [{SequenceNumber: '1', Data: data}]};
        throw new Error('unexpected command');
    });
    const consumer = new KinesisShardConsumer({instanceId: 'worker', streamId: 'test-queue', shardId: 'parent', kinesis: new KinesisClient({region: 'test'}), shardLeaser: leaser, processor: async () => { running = false; throw new Error('failed'); }, textDecoder: new TextDecoder(), isRunningCheck: () => running, isShardHeldCheck: () => true});
    try {
        await consumer.consume();
        expect(await leaser.getCheckpoint('parent')).toBeNull();
        expect(await leaser.isShardComplete('parent')).toBe(false);
    } finally {
        leaser.cleanup();
        send.mockRestore();
        await rm(dir, {recursive: true, force: true});
    }
});

test('retries a failed final batch before checkpointing and completing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mq-retry-'));
    await Promise.all(['locks', 'checkpoints', 'heartbeats'].map(name => mkdir(join(dir, name))));
    const leaser = new ShardLeaser(new FileShardLockProvider(dir), 'test-queue', 'worker');
    expect(await leaser.acquireLock('parent')).toBe(true);
    const now = new Date();
    const data = new TextEncoder().encode(EJSON.stringify({id: '1', type: 'task', payload: {}, created_at: now, updated_at: now, execute_at: now}));
    let attempts = 0;
    const iterators: string[] = [];
    const send = spyOn(KinesisClient.prototype, 'send').mockImplementation(async command => {
        if (command instanceof GetShardIteratorCommand) return {ShardIterator: 'iterator'};
        if (command instanceof GetRecordsCommand) {
            iterators.push(command.input.ShardIterator ?? '');
            return {Records: [{SequenceNumber: '1', Data: data}]};
        }
        throw new Error('unexpected command');
    });
    const consumer = new KinesisShardConsumer({instanceId: 'worker', streamId: 'test-queue', shardId: 'parent', kinesis: new KinesisClient({region: 'test'}), shardLeaser: leaser, processor: async (_, m) => { if (++attempts === 1) throw new Error('failed'); return acknowledgeAll(m); }, textDecoder: new TextDecoder(), isRunningCheck: () => true, isShardHeldCheck: () => true});
    try {
        await consumer.consume();
        expect(attempts).toBe(2);
        expect(iterators).toEqual(['iterator', 'iterator']);
        expect(await leaser.getCheckpoint('parent')).toBe('1');
        expect(await leaser.isShardComplete('parent')).toBe(true);
    } finally {
        leaser.cleanup();
        send.mockRestore();
        await rm(dir, {recursive: true, force: true});
    }
}, 15000);

test('completes an empty closed shard only while holding the lease', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mq-empty-'));
    await Promise.all(['locks', 'checkpoints', 'heartbeats'].map(name => mkdir(join(dir, name))));
    const leaser = new ShardLeaser(new FileShardLockProvider(dir), 'test-queue', 'worker');
    expect(await leaser.acquireLock('parent')).toBe(true);
    const send = spyOn(KinesisClient.prototype, 'send').mockImplementation(async command => {
        if (command instanceof GetShardIteratorCommand) return {ShardIterator: 'iterator'};
        if (command instanceof GetRecordsCommand) return {Records: []};
        throw new Error('unexpected command');
    });
    const consumer = new KinesisShardConsumer({instanceId: 'worker', streamId: 'test-queue', shardId: 'parent', kinesis: new KinesisClient({region: 'test'}), shardLeaser: leaser, processor: async () => { throw new Error('empty batch'); }, textDecoder: new TextDecoder(), isRunningCheck: () => true, isShardHeldCheck: () => true});
    try {
        await consumer.consume();
        expect(await leaser.getCheckpoint('parent')).toBeNull();
        expect(await leaser.isShardComplete('parent')).toBe(true);
    } finally {
        leaser.cleanup();
        send.mockRestore();
        await rm(dir, {recursive: true, force: true});
    }
});
