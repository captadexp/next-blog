import {MongoDBQueue, type BaseMessage} from '@supergrowthai/mq';
import {TaskHandler} from '../core/TaskHandler';
import {TaskQueuesManager} from '../core/TaskQueuesManager';
import {expect, test} from 'bun:test';
import {MongoMemoryReplSet} from 'mongodb-memory-server';
import {MongoClient, ObjectId} from 'mongodb';
import {MongoDbAdapter} from '../adapters/MongoDbAdapter';
import type {CronTask} from '../adapters';

test('atomic claims cannot be duplicated and stale owners cannot release a newer claim', async () => {
    const repl = await MongoMemoryReplSet.create({replSet: {count: 1, configSettings: {heartbeatIntervalMillis: 1000, electionTimeoutMillis: 5000}}});
    const client = new MongoClient(repl.getUri());
    await client.connect();
    const collection = client.db('claims').collection<Omit<CronTask<ObjectId>, 'id'> & {_id?: ObjectId}>('tasks');
    class Adapter extends MongoDbAdapter {
        constructor() { super(); }
        override get collection() { return Promise.resolve(collection); }
    }
    const adapter = new Adapter();
    const now = new Date();
    const id = new ObjectId();
    try {
        await collection.insertOne({_id: id, type: 'pk-task', queue_id: 'test-fix-queue', payload: {entity_id: 'x'}, status: 'scheduled', created_at: now, updated_at: now, execute_at: now});
        const [row] = await adapter.scan('test-fix-queue', 'scheduled', 1, now);
        const claims = await Promise.all(['a', 'b'].map(revision => adapter.transition(row, {
            status: 'processing', revision, lease_until: new Date(0)
        })));
        expect(claims.filter(Boolean)).toHaveLength(1);
        const [first] = await adapter.getTasksByIds([id]);
        expect(await adapter.transition(first, {status:'executed'}, 'live')).toBe(false);
        expect(await adapter.transition(first, {revision: 'new', lease_until: new Date(Date.now()+1000)}, 'expired')).toBe(true);
        expect(await adapter.transition(first, {status:'scheduled'})).toBe(false);
        expect((await collection.findOne({_id: id}))?.status).toBe('processing');
        const terminalId = new ObjectId();
        const terminal: CronTask<ObjectId> = {id: terminalId, type: 'pk-task', queue_id: 'test-fix-queue', payload: {entity_id: 'terminal'}, status: 'failed', created_at: now, updated_at: now, execute_at: now};
        await collection.insertOne({_id: terminalId, ...terminal});
        await adapter.upsertTasks([{...terminal, status: 'scheduled'}]);
        await adapter.markTasksAsProcessing([terminal], now);
        await adapter.markTasksAsExecuted([terminal]);
        expect((await collection.findOne({_id: terminalId}))?.status).toBe('failed');
        const delivery = client.db('claims').collection<BaseMessage<ObjectId> & {_id?: ObjectId}>('deliveries');
        class Queue extends MongoDBQueue {
            constructor() { super(); }
            get collection() { return Promise.resolve(delivery); }
        }
        const mq = new Queue();
        const registry = new TaskQueuesManager(mq);
        const handler = new TaskHandler({messageQueue: mq, taskQueuesManager: registry, storage: adapter});
        let calls = 0;
        registry.register('test-fix-queue', 'pk-task', {
            multiple: false, parallel: false, durable: true,
            async onTask(task, actions) { calls++; actions.success(task, {paid: true}); }
        });
        const payment = new ObjectId();
        try {
            await handler.addTasks([{...terminal, id: payment, status:'scheduled'}]);
            const [dispatch] = await adapter.getTasksByIds([payment]);
            expect(dispatch.status).toBe('dispatched');
            await mq.addMessages('test-fix-queue', [dispatch]);
            const directId = new ObjectId();
            const direct = {...terminal, id:directId, status:'scheduled' as const};
            await mq.addMessages('test-fix-queue', [direct]);
            await handler.start();
            expect(calls).toBe(1);
            const [done] = await adapter.getTasksByIds([payment]);
            expect(done.execution_result).toEqual({paid:true});
            expect(done.status).toBe('executed');
            const original = await delivery.findOne({id:directId, status:'executed'});
            if (!original) throw new Error('Missing original delivery');
            const [promoted] = await adapter.getTasksByIds([directId]);
            expect(promoted.origin_id).toBe('delivery:' + original.delivery_id);
            await delivery.updateOne({_id:original._id}, {$set:{status:'scheduled'}});
            const deadline = Date.now() + 9000;
            while (Date.now() < deadline && await delivery.countDocuments({id:directId,status:'executed'}) < 2) {
                await Bun.sleep(50);
            }
            expect(await delivery.countDocuments({id:directId,status:'executed'})).toBe(2);
            expect((await adapter.getTasksByIds([directId]))[0].status).toBe('executed');
            expect(calls).toBe(2);
            expect(await delivery.countDocuments({status:'executed'})).toBe(4);
        } finally { await handler.shutdown(); }
    } finally {
        await client.close();
        await repl.stop();
    }
}, 30000);
