import {expect, test, spyOn} from 'bun:test';
import {KinesisClient, ListShardsCommand} from '@aws-sdk/client-kinesis';
import {KinesisShardManager} from '../queues/implementations/_kinesis/KinesisShardManager';
import {ShardLeaser} from '../shard/leaser';
import {FileShardLockProvider} from '../shard/lock-providers/FileShardLockProvider';
import {mkdir, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('discovers every page and waits for both merged parents to complete', async () => {
    const send = spyOn(KinesisClient.prototype, 'send');
    send.mockImplementation(async (command) => {
        if (!(command instanceof ListShardsCommand)) throw new Error('unexpected command');
        if (command.input.NextToken) return {Shards: [{ShardId: 'child', ParentShardId: 'a', AdjacentParentShardId: 'b'}]};
        return {Shards: [{ShardId: 'a'}, {ShardId: 'b'}], NextToken: 'next'};
    });
    const dir = await mkdtemp(join(tmpdir(), 'mq-lineage-'));
    await Promise.all(['locks', 'checkpoints', 'heartbeats'].map(name => mkdir(join(dir, name))));
    const leaser = new ShardLeaser(new FileShardLockProvider(dir), 'test-queue', 'worker');
    try {
        const manager = new KinesisShardManager(new KinesisClient({region: 'test'}), 'worker');
        expect(await manager.listEligibleShards('test-queue', leaser)).toEqual(['a', 'b']);
        expect(await manager.listEligibleShards('test-queue', leaser, false)).toEqual(['a', 'b', 'child']);
        await leaser.markShardComplete('a');
        expect(await manager.listEligibleShards('test-queue', leaser)).toEqual(['b']);
        await leaser.markShardComplete('b');
        expect(await manager.listEligibleShards('test-queue', leaser)).toEqual(['child']);
    } finally {
        leaser.cleanup();
        send.mockRestore();
        await rm(dir, {recursive: true, force: true});
    }
});
