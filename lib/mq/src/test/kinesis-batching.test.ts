import {expect, test, spyOn} from 'bun:test';
import {KinesisClient, PutRecordsCommand} from '@aws-sdk/client-kinesis';
import {KinesisQueue} from '../queues/implementations/kinesis';
import {FileShardLockProvider} from '../shard/lock-providers/FileShardLockProvider';
import {deserialize, serialize} from 'bson';

test('publishes BSON null partition keys with the configured key or message ID', async () => {
    const decoded = deserialize(serialize({partition_key: undefined}, {ignoreUndefined: false}));
    expect(decoded.partition_key).toBeNull();
    const now = new Date();
    const message = {id: 'item', type: 'task', queue_id: 'test-queue' as const, status: 'scheduled' as const,
        created_at: now, updated_at: now, execute_at: now, payload: {}, ...decoded};
    const shardLockProvider = new FileShardLockProvider('/tmp/unused-mq-batch');
    const configured = new KinesisQueue<string>({shardLockProvider, defaultPartitionKey: row => 'tenant-' + row.id});
    const standard = new KinesisQueue<string>({shardLockProvider});
    const keys: (string | undefined)[] = [];
    const send = spyOn(KinesisClient.prototype, 'send').mockImplementation(async command => {
        if (!(command instanceof PutRecordsCommand) || !command.input.Records) throw new Error('Expected Kinesis records');
        const records = command.input.Records;
        keys.push(...records.map(record => record.PartitionKey));
        return {FailedRecordCount: 0, Records: records.map(() => ({ShardId: 'shard', SequenceNumber: '1'}))};
    });
    try {
        await configured.addMessages('test-queue', [message, {...message, partition_key: 'explicit'}]);
        await standard.addMessages('test-queue', [message]);
        expect(keys).toEqual(['tenant-item', 'explicit', 'item']);
    } finally { send.mockRestore(); }
});

test('publishes batches within the Kinesis record limit', async () => {
    const sizes: number[] = [];
    const keys: string[] = [];
    const send = spyOn(KinesisClient.prototype, 'send').mockImplementation(async command => {
        if (!(command instanceof PutRecordsCommand)) throw new Error('unexpected command');
        const records = command.input.Records;
        if (!records) throw new Error('Missing Kinesis records');
        sizes.push(records.length);
        for (const record of records) {
            if (!record.PartitionKey) throw new Error('Missing partition key');
            keys.push(record.PartitionKey);
        }
        return {FailedRecordCount: 0, Records: records.map(() => ({ShardId: 'shard', SequenceNumber: '1'}))};
    });
    const now = new Date();
    const queue = new KinesisQueue({shardLockProvider: new FileShardLockProvider('/tmp/unused-mq-batch')});
    try {
        await queue.addMessages('test-queue', Array.from({length: 501}, (_, id) => ({id: String(id), type: 'task', queue_id: 'test-queue', payload: {}, status: 'scheduled' as const, created_at: now, updated_at: now, execute_at: now})));
        expect(sizes).toEqual([500, 1]);
        expect(keys).toEqual(Array.from({length:501}, (_, id) => String(id)));
    } finally {
        send.mockRestore();
    }
});

test('splits batches by encoded bytes and retries only rejected records', async () => {
    const sizes: number[] = [];
    const firstKeys: string[] = [];
    const send = spyOn(KinesisClient.prototype, 'send').mockImplementation(async command => {
        if (!(command instanceof PutRecordsCommand)) throw new Error('unexpected command');
        const records = command.input.Records ?? [];
        sizes.push(records.length);
        firstKeys.push(records[0]?.PartitionKey ?? '');
        if (sizes.length === 1) return {FailedRecordCount: 1, Records: [{ErrorCode: 'throttled'}]};
        return {FailedRecordCount: 0, Records: records.map(() => ({ShardId: 'shard', SequenceNumber: '1'}))};
    });
    const now = new Date();
    const queue = new KinesisQueue({defaultPartitionKey: message => 'account-' + message.id, shardLockProvider: new FileShardLockProvider('/tmp/unused-mq-batch')});
    try {
        const base = {type: 'task', queue_id: 'test-queue' as const, status: 'scheduled' as const, created_at: now, updated_at: now, execute_at: now};
        await queue.addMessages('test-queue', [{...base, id: '1', partition_key: 'one', payload: {body: 'a'.repeat(6 * 1024 * 1024)}}, {...base, id: '2', payload: {body: 'b'.repeat(6 * 1024 * 1024)}}]);
        expect(sizes).toEqual([1, 1, 1]);
        expect(firstKeys).toEqual(['one', 'one', 'account-2']);
    } finally { send.mockRestore(); }
});
