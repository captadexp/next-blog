import {expect, test} from 'bun:test';
import {KinesisClient} from '@aws-sdk/client-kinesis';
import {KinesisShardManager} from '../queues/implementations/_kinesis/KinesisShardManager';
import {KinesisShardConsumer, type ConsumerConfig} from '../queues/implementations/_kinesis/KinesisShardConsumer';
import {KinesisShardRebalancer} from '../queues/implementations/_kinesis/KinesisShardRebalancer';
import {ShardLeaser} from '../shard/leaser';
import {FileShardLockProvider} from '../shard/lock-providers/FileShardLockProvider';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('shutdown waits for the active shard consumer before returning', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mq-stop-'));
    await Promise.all(['locks', 'checkpoints', 'heartbeats'].map(name => mkdir(join(dir, name))));
    const provider = new FileShardLockProvider(dir);
    const leaser = new ShardLeaser(provider, 'test-queue', 'worker');
    await provider.sendHeartbeat('test-queue', 'worker', 30000);
    let release = () => {};
    let started = () => {};
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    let running = true;
    let stopped = false;
    class BlockingConsumer extends KinesisShardConsumer {
        constructor(config: ConsumerConfig) { super(config); }
        override async consume() { started(); await blocked; }
        override stop() { stopped = true; }
    }
    const kinesis = new KinesisClient({region: 'test'});
    class Manager extends KinesisShardManager {
        override async listEligibleShards() { return ['shard']; }
    }
    const rebalancer = new KinesisShardRebalancer({instanceId: 'worker', kinesis, textDecoder: new TextDecoder(), shardManager: new Manager(kinesis, 'worker'), minReadIntervalMs: 1000, createConsumer: config => { expect(config.readPacer).toBeDefined(); return new BlockingConsumer(config); }, isRunningCheck: () => running, isShardHeldCheck: () => true, onShardLost: () => {}});
    try {
        void rebalancer.startRebalancing('test-queue', leaser, async () => ({acknowledged: [], retry: []}), new Map());
        await entered;
        running = false;
        let finished = false;
        const shutdown = rebalancer.stopAllConsumers().then(() => { finished = true; });
        await Promise.resolve();
        expect(stopped).toBe(true);
        expect(finished).toBe(false);
        release();
        await shutdown;
        expect(finished).toBe(true);
    } finally {
        release();
        leaser.cleanup();
        await rm(dir, {recursive: true, force: true});
    }
});

test('shutdown waits for an in-progress lease attempt and releases a late lease', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mq-acquire-'));
    await Promise.all(['locks', 'checkpoints', 'heartbeats'].map(name => mkdir(join(dir, name))));
    let finishAcquire = () => {};
    let startedAcquire = () => {};
    const blocked = new Promise<void>(resolve => { finishAcquire = resolve; });
    const started = new Promise<void>(resolve => { startedAcquire = resolve; });
    let released = false;
    class DelayedLeaser extends ShardLeaser {
        override async getActiveInstances() { return ['worker']; }
        override async acquireLock() { startedAcquire(); await blocked; return true; }
        override async releaseLock() { released = true; }
    }
    const leaser = new DelayedLeaser(new FileShardLockProvider(dir), 'test-queue', 'worker');
    const kinesis = new KinesisClient({region: 'test'});
    class Manager extends KinesisShardManager {
        override async listEligibleShards() { return ['shard']; }
    }
    let running = true;
    let connected = false;
    const rebalancer = new KinesisShardRebalancer({instanceId: 'worker', kinesis, textDecoder: new TextDecoder(), shardManager: new Manager(kinesis, 'worker'), isRunningCheck: () => running, isShardHeldCheck: () => true, onShardLost: () => {}, onShardConnected: () => { connected = true; }});
    try {
        void rebalancer.startRebalancing('test-queue', leaser, async () => ({acknowledged: [], retry: []}), new Map());
        await started;
        running = false;
        let finished = false;
        const shutdown = rebalancer.stopAllConsumers().then(() => { finished = true; });
        await Promise.resolve();
        expect(finished).toBe(false);
        finishAcquire();
        await shutdown;
        expect(released).toBe(true);
        expect(connected).toBe(false);
    } finally {
        finishAcquire();
        leaser.cleanup();
        await rm(dir, {recursive: true, force: true});
    }
});
