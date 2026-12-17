import {InMemoryFlowBarrierProvider} from '../core/flow/InMemoryFlowBarrierProvider';
import {expect, test, spyOn, beforeAll, afterAll, beforeEach} from 'bun:test';
import {ImmediateQueue, KinesisQueue, FileShardLockProvider, getEnvironmentQueueName, type IMessageQueue} from '@supergrowthai/mq';
import {MongoDbAdapter, type CronTask} from '../adapters';
import {MongoClient, ObjectId} from 'mongodb';
import {MongoMemoryReplSet} from 'mongodb-memory-server';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {migrateV1Tasks} from '../migrate';
import {TaskQueuesManager} from '../core/TaskQueuesManager';
import {TaskHandler} from '../core/TaskHandler';
import {AsyncTaskManager} from '../core/async/AsyncTaskManager';
import {AsyncActions} from '../core/async/AsyncActions';
import {Actions} from '../core/Actions';
import {TaskStore} from '../core/TaskStore';
import {MemoryTaskLockProvider} from '../core/locks';

const queue = 'test-fix-queue';
const physical = getEnvironmentQueueName(queue);
let repl: MongoMemoryReplSet;
let client: MongoClient;
const writes: string[] = [];
beforeAll(async () => {
    repl = await MongoMemoryReplSet.create({replSet: {count: 1}});
    client = new MongoClient(repl.getUri(), {monitorCommands: true});
    await client.connect();
    client.on('commandStarted', (event) => {
        if (['insert', 'update', 'delete'].includes(event.commandName)) writes.push(event.commandName);
    });
}, 30000);
afterAll(async () => {
    await client?.close();
    await repl?.stop();
}, 30000);

class Storage extends MongoDbAdapter {
    constructor() {
        super();
    }
    get collection() {
        return Promise.resolve(
            client.db('recovery').collection<Omit<CronTask<ObjectId>, 'id'> & {_id?: ObjectId}>('tasks'),
        );
    }
}
const store = new Storage();
beforeEach(async () => {
    await (await store.collection).drop();
    await client.db('recovery').createCollection('tasks');
    writes.length = 0;
});

function task(label: string): CronTask<ObjectId> & {id: ObjectId} {
    const now = new Date();
    return {
        id: new ObjectId(),
        queue_id: queue,
        type: 'pk-task',
        status: 'scheduled',
        payload: {entity_id: label},
        created_at: now,
        updated_at: now,
        execute_at: now,
    };
}
function setup() {
    const mq = new ImmediateQueue<ObjectId>();
    const registry = new TaskQueuesManager(mq);
    const locks = new MemoryTaskLockProvider();
    const handler = new TaskHandler({
        messageQueue: mq,
        taskQueuesManager: registry,
        storage: store,
        lockProvider: locks,
        queues: {[queue]: {batchSize: 5000}},
        pollIntervalMs: 60000,
    });
    return {handler, registry, store, mq, locks};
}

function manualHandler(mq: ImmediateQueue<ObjectId>) {
    const registry = new TaskQueuesManager(mq);
    const handler = new TaskHandler({messageQueue: mq, taskQueuesManager: registry, storage: store,
        schedulerMode: 'manual', queues: {[queue]: {batchSize: 1, concurrency: 1}}});
    return {registry, handler};
}

test('submission omits an unset partition key from the MongoDB document', async () => {
    const {handler} = setup();
    const future = new Date(Date.now() + 60000);
    const missing = {...task('missing'), execute_at: future, partition_key: undefined};
    const explicit = {...task('explicit'), execute_at: future, partition_key: 'tenant'};
    try {
        await handler.addTasks([missing, explicit]);
        const collection = await store.collection;
        expect(await collection.countDocuments({_id: missing.id, partition_key: {$exists: false}})).toBe(1);
        expect(await collection.countDocuments({_id: explicit.id, partition_key: 'tenant'})).toBe(1);
    } finally { await handler.shutdown(); }
});

test('manual drain completes due MongoDB batches and nested immediate deliveries before returning', async () => {
    class InlineQueue extends ImmediateQueue<ObjectId> { name() { return 'test-inline'; } }
    const {registry, handler} = manualHandler(new InlineQueue());
    const parent = task('parent');
    const child = task('child');
    const grandchild = task('grandchild');
    const future = {...task('future'), execute_at: new Date(Date.now() + 3600000)};
    const due = [task('first'), task('second')];
    const calls: string[] = [];
    registry.register(queue, 'pk-task', {
        durable: true, parallel: false, multiple: false,
        async onTask(row, actions) {
            calls.push(row.payload.entity_id);
            if (row.payload.entity_id === 'parent') actions.addTasks([child]);
            if (row.payload.entity_id === 'child') actions.addTasks([grandchild]);
            actions.success(row);
        },
    });
    try {
        await store.scheduleTasks([...due, future].map(row => ({...row, queue_id: physical,
            durable: true, revision: crypto.randomUUID(), retries: 0, attempt_count: 0})));
        await handler.start();
        expect(calls).toEqual([]);
        await handler.addTasks([parent]);
        expect(calls).toEqual(['parent', 'child', 'grandchild']);
        await expect(handler.drainTasks({maxPasses: 1})).rejects.toThrow('exceeded 1 scheduler passes');
        expect(calls).toHaveLength(4);
        await handler.drainTasks();
        expect(calls.slice(3).sort()).toEqual(['first', 'second']);
        const rows = await store.getTasksByIds([parent.id, child.id, grandchild.id, ...due.map(t => t.id), future.id]);
        expect(rows.filter(row => row.status === 'executed')).toHaveLength(5);
        expect(rows.find(row => row.id?.equals(future.id))?.status).toBe('scheduled');
    } finally { await handler.shutdown(); }
});

test('drain waits for an active immediate executor and its child completion write', async () => {
    const {registry, handler} = manualHandler(new ImmediateQueue<ObjectId>());
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const parent = task('parent');
    const child = task('child');
    registry.register(queue, 'pk-task', {durable: true, multiple: false, parallel: false,
        async onTask(row, actions) {
            if (row.payload.entity_id === 'parent') {
                entered.resolve();
                await release.promise;
                actions.addTasks([child]);
            }
            actions.success(row);
        }});
    await handler.start();
    try {
        const publication = handler.addTasks([parent]);
        await entered.promise;
        const drain = handler.drainTasks();
        release.resolve();
        await drain;
        const rows = await store.getTasksByIds([parent.id, child.id]);
        expect(rows.map(row => row.status)).toEqual(['executed', 'executed']);
        await publication;
    } finally {
        release.resolve();
        await handler.shutdown();
    }
});

test('manual drain reports failures that immediate publication persisted before the drain', async () => {
    const {registry, handler} = manualHandler(new ImmediateQueue<ObjectId>());
    registry.register(queue, 'pk-task', {durable: true, retries: 0, multiple: false, parallel: false,
        async onTask(row, actions) { actions.fail(row, 'payment rejected'); }});
    await handler.start();
    try {
        const failed = task('payment');
        await handler.addTasks([failed]);
        const failure = await handler.drainTasks().then(() => undefined, (error: unknown) => error);
        expect(failure).toBeInstanceOf(AggregateError);
        if (!(failure instanceof AggregateError)) throw new Error('Missing drain failure');
        const [outcome] = failure.errors;
        if (!(outcome instanceof Error)) throw new Error('Missing quarantine outcome');
        expect(outcome.message).toContain(String(failed.id));
        expect(outcome.message).toContain('quarantined');
        expect((await store.getTasksByIds([failed.id]))[0].status).toBe('quarantined');
        await handler.drainTasks();
    } finally { await handler.shutdown(); }
});

test('drain reports a failed attempt and leaves its future retry scheduled', async () => {
    const {registry, handler} = manualHandler(new ImmediateQueue<ObjectId>());
    let attempts = 0;
    registry.register(queue, 'pk-task', {durable: true, retries: 1, retryDelayMs: 3600000, multiple: false, parallel: false,
        async onTask(row, actions) {
            attempts++;
            actions.fail(row, 'temporary failure');
        }});
    await handler.start();
    try {
        const failed = task('retry');
        await handler.addTasks([failed]);
        await expect(handler.drainTasks()).rejects.toThrow('Task drain observed failures');
        await handler.drainTasks();
        const [row] = await store.getTasksByIds([failed.id]);
        expect(row.status).toBe('scheduled');
        expect(row.execute_at.getTime()).toBeGreaterThan(Date.now());
        expect(attempts).toBe(1);
    } finally { await handler.shutdown(); }
});

test('executor exhaustion policy preserves both scheduled retries before discard', async () => {
    const {handler, registry} = manualHandler(new ImmediateQueue<ObjectId>());
    const input = task('event');
    const attempts: number[] = [];
    registry.register(queue, 'pk-task', {multiple: false, parallel: false, durable: true, retries: 2,
        retryDelayMs: 60000, onExhausted: 'discard', async onTask(row, actions) {
            if (row.attempt_count === undefined) throw new Error('Missing durable attempt');
            attempts.push(row.attempt_count);
            actions.fail(row, 'transient');
        }});
    await handler.start();
    try {
        await handler.addTasks([input]);
        for (const attempt of [1, 2]) {
            const [retry] = await store.getTasksByIds([input.id]);
            expect(retry).toMatchObject({status: 'scheduled', attempt_count: attempt});
            expect(retry.execute_at.getTime()).toBeGreaterThan(Date.now());
            expect(await store.transition(retry, {execute_at: new Date(0)})).toBe(true);
            await handler.runSchedulerOnce();
        }
        const [done] = await store.getTasksByIds([input.id]);
        expect(done).toMatchObject({status: 'discarded', attempt_count: 3, execution_stats: {last_error: 'transient'}});
        expect(attempts).toEqual([1, 2, 3]);
    } finally { await handler.shutdown(); }
});

test('recovery retries an expired lease with budget and discards an exhausted lease without rerunning it', async () => {
    const {handler, registry} = manualHandler(new ImmediateQueue<ObjectId>());
    const eligible = task('eligible');
    const exhausted = task('exhausted');
    const executed: string[] = [];
    registry.register(queue, 'pk-task', {multiple: false, parallel: false, retries: 2, onExhausted: 'discard',
        async onTask(row, actions) { executed.push(row.payload.entity_id); actions.success(row); }});
    await store.scheduleTasks([eligible, exhausted].map((row, index) => ({
        ...row, status: 'processing', queue_id: physical, durable: true, retries: 2, attempt_count: 2 + index,
        revision: crypto.randomUUID(), attempt_id: crypto.randomUUID(), lease_until: new Date(0)
    })));
    await handler.start();
    try {
        await handler.drainTasks();
        expect(executed).toEqual(['eligible']);
        const [completed] = await store.getTasksByIds([eligible.id]);
        expect(completed).toMatchObject({status: 'executed', attempt_count: 3});
        const [discarded] = await store.getTasksByIds([exhausted.id]);
        expect(discarded).toMatchObject({status: 'discarded', attempt_count: 3,
            execution_stats: {last_error: 'Execution lease expired'}});
    } finally { await handler.shutdown(); }
});

test('producer fields cannot bypass retries on ordinary or missing executor outcomes', async () => {
    const {handler, registry} = manualHandler(new ImmediateQueue<ObjectId>());
    const inputs = [{...task('ordinary'), disposition: 'discard'}, {...task('missing'), disposition: 'quarantine'}];
    registry.register(queue, 'pk-task', {multiple: false, parallel: false, durable: true, retries: 2, retryDelayMs: 60000,
        async onTask(row, actions) {
            if (row.payload.entity_id === 'ordinary') actions.fail(row, 'transient');
        }});
    await handler.start();
    try {
        await handler.addTasks(inputs);
        await expect(handler.drainTasks()).rejects.toThrow('Task drain observed failures');
        const rows = await store.getTasksByIds(inputs.map(row => row.id));
        expect(rows).toHaveLength(2);
        for (const row of rows) {
            expect(row).toMatchObject({status: 'scheduled', attempt_count: 1});
            expect(row.execute_at.getTime()).toBeGreaterThan(Date.now());
        }
    } finally { await handler.shutdown(); }
});

test.each(['quarantine', 'discard'] as const)('standalone async applies %s only after exhaustion', async onExhausted => {
    const mq = new ImmediateQueue<ObjectId>();
    const registry = new TaskQueuesManager(mq);
    registry.register(queue, 'pk-task', {multiple: false, parallel: false, retries: 2, onExhausted, async onTask() {}});
    const inputs = [{...task('exhausted'), execution_stats: {retry_count: 2}}, {...task('retry'), disposition: 'discard'}];
    await store.scheduleTasks(inputs);
    try {
        for (const row of inputs) {
            const actions = new Actions<ObjectId>('async');
            actions.forkForTask(row).fail(row, 'transient');
            const completion = new AsyncActions(mq, new TaskStore(store), registry, actions, row, () => store.generateId());
            await completion.onPromiseFulfilled();
        }
        const [terminal] = await store.getTasksByIds([inputs[0].id]);
        expect(terminal.status).toBe(onExhausted === 'discard' ? 'discarded' : 'quarantined');
        if (onExhausted === 'quarantine') expect(terminal.quarantined_at).toBeInstanceOf(Date);
        const [retried] = await store.getTasksByIds([inputs[1].id]);
        expect(retried).toMatchObject({status: 'scheduled', execution_stats: {retry_count: 1}});
        expect(retried.quarantined_at).toBeUndefined();
    } finally { await mq.shutdown(); }
});

test('batch failure preserves remaining retries and discards exhausted records', async () => {
    const mq = new ImmediateQueue<ObjectId>();
    const registry = new TaskQueuesManager(mq);
    const handler = new TaskHandler({messageQueue: mq, taskQueuesManager: registry, storage: store, schedulerMode: 'manual'});
    const events = [{...task('discard'), retries: 0}, task('retry')];
    const batches: number[] = [];
    registry.register(queue, 'pk-task', {multiple: true, retries: 3, onExhausted: 'discard', retryDelayMs: 60000,
        async onTasks(rows, actions) {
            batches.push(rows.length);
            actions.failAll('temporary failure');
        }});
    await handler.start();
    try {
        await handler.addTasks(events);
        await expect(handler.drainTasks()).rejects.toThrow('Task drain observed failures');
        const rows = await store.getTasksByIds(events.map(row => row.id));
        for (const [index, status] of (['discarded', 'scheduled'] as const).entries()) {
            const row = rows.find(item => item.id?.equals(events[index].id));
            expect(row?.status).toBe(status);
            expect(row?.execution_stats?.last_error).toBe('temporary failure');
        }
        expect(batches).toEqual([2]);
        expect(await handler.retryQuarantinedTask(events[0].id)).toBe(false);
    } finally { await handler.shutdown(); }
});

test('a durable discard survives interrupted finalization and runs the executor once', async () => {
    const {handler, registry} = manualHandler(new ImmediateQueue<ObjectId>());
    const event = task('obsolete');
    let attempts = 0;
    registry.register(queue, 'pk-task', {multiple: false, parallel: false, durable: true, retries: 0, onExhausted: 'discard',
        async onTask(row, actions) {
            attempts++;
            actions.fail(row, new Error('obsolete'));
        }});
    await handler.start();
    try {
        await client.db('recovery').command({collMod: 'tasks', validator: {status: {$ne: 'discarded'}}});
        await handler.addTasks([event]);
        await expect(handler.drainTasks()).rejects.toThrow('Task drain observed failures');
        const [interrupted] = await store.getTasksByIds([event.id]);
        expect(interrupted.status).toBe('finalizing');
        await client.db('recovery').command({collMod: 'tasks', validator: {}});
        expect(await store.transition(interrupted, {lease_until: new Date(0)})).toBe(true);
        await handler.drainTasks();
        const [done] = await store.getTasksByIds([event.id]);
        expect(done).toMatchObject({status: 'discarded', attempt_count: 1, execution_stats: {last_error: 'obsolete'}});
        expect(attempts).toBe(1);
    } finally {
        await client.db('recovery').command({collMod: 'tasks', validator: {}});
        await handler.shutdown();
    }
});

test('a discarded flow step reaches the join as a terminal failure', async () => {
    const mq = new ImmediateQueue<ObjectId>();
    const registry = new TaskQueuesManager(mq);
    const handler = new TaskHandler({messageQueue: mq, taskQueuesManager: registry, storage: store,
        schedulerMode: 'manual', flowBarrierProvider: new InMemoryFlowBarrierProvider()});
    const joins: unknown[] = [];
    registry.register(queue, 'pk-task', {multiple: false, parallel: false, async onTask(row, actions) {
        actions.startFlow({steps: [{type: 'lc-step-task', queue_id: queue, payload: {data: 'step'}}],
            config: {join: {type: 'lc-join-task', queue_id: queue}}});
        actions.success(row);
    }});
    registry.register(queue, 'lc-step-task', {multiple: true, retries: 0, onExhausted: 'discard', async onTasks(_, actions) {
        actions.failAll('obsolete step');
    }});
    registry.register(queue, 'lc-join-task', {multiple: false, parallel: false, async onTask(row, actions) {
        joins.push(row.payload);
        actions.success(row);
    }});
    await handler.start();
    try {
        await handler.addTasks([task('flow')]);
        await handler.drainTasks();
        expect(joins).toMatchObject([{flow_results: {steps: [{step_index: 0, status: 'fail', error: 'obsolete step'}]}}]);
        const [step] = await store.scan(physical, 'discarded', 1);
        expect(step).toMatchObject({type: 'lc-step-task', attempt_count: 1});
    } finally { await handler.shutdown(); }
});

test('5000 standard events execute as one batch without lock or scheduling calls', async () => {
    const {handler, registry, store, locks} = setup();
    const acquire = spyOn(locks, 'acquire');
    const batches: number[] = [];
    registry.register(queue, 'pk-task', {
        multiple: true,
        async onTasks(tasks, actions) {
            batches.push(tasks.length);
            actions.successAll();
        },
    });
    await handler.start();
    try {
        await handler.addTasks(Array.from({length: 5000}, (_, i) => task(String(i))));
        expect(batches).toEqual([5000]);
        expect(acquire).not.toHaveBeenCalled();
        expect(writes).toEqual([]);
    } finally {
        await handler.shutdown();
    }
});

test('failed event is durably isolated before acknowledging its sibling', async () => {
    const {handler, registry, store} = setup();
    registry.register(queue, 'pk-task', {
        multiple: true,
        retries: 1,
        async onTasks(tasks, actions) {
            for (const t of tasks) t.payload.entity_id === 'bad' ? actions.fail(t, 'poison') : actions.success(t);
        },
    });
    await handler.start();
    try {
        const bad = task('bad');
        const good = task('good');
        await client.db('recovery').command({collMod: 'tasks', validator: {status: {$ne: 'scheduled'}}});
        await expect(handler.addTasks([bad, good])).rejects.toThrow();
        expect(await store.getTasksByIds([bad.id, good.id])).toHaveLength(0);
        await client.db('recovery').command({collMod: 'tasks', validator: {}});
        await handler.addTasks([bad, good]);
        const saved = await store.getTasksByIds([bad.id, good.id]);
        expect(saved.map((t) => t.id)).toEqual([bad.id]);
        expect(saved[0].status).toBe('scheduled');
        expect(saved[0].execution_stats?.retry_count).toBe(1);
    } finally {
        await handler.shutdown();
    }
});

test('startup recovers a dead worker through MQ and quarantines exhausted crashes', async () => {
    const {handler, registry, store, mq} = setup();
    const sends = spyOn(mq, 'addMessages');
    const dead = ['retry', 'poison'].map((id, i) => ({
        ...task(id),
        queue_id: physical,
        status: 'processing' as const,
        durable: true,
        retries: 1,
        attempt_count: i + 1,
        attempt_id: 'old',
        revision: 'old',
        lease_until: new Date(0),
    }));
    await store.scheduleTasks(dead);
    const executed: string[] = [];
    registry.register(queue, 'pk-task', {
        multiple: false,
        parallel: false,
        durable: true,
        async onTask(t, a) {
            executed.push(t.payload.entity_id);
            a.success(t);
        },
    });
    await handler.start();
    try {
        expect(executed).toEqual(['retry']);
        expect(sends).toHaveBeenCalledTimes(1);
        expect((await store.getTasksByIds([dead[0].id]))[0].attempt_count).toBe(2);
        expect(await store.transition(dead[0], {status: 'scheduled'})).toBe(false);
        expect((await handler.getQuarantinedTasks(queue)).map((t) => t.id)).toEqual([dead[1].id]);
        expect(await handler.retryQuarantinedTask(dead[1].id)).toBe(true);
        await handler.runSchedulerOnce();
        expect(executed).toEqual(['retry', 'poison']);
        expect((await store.getTasksByIds([dead[1].id]))[0].attempt_count).toBe(1);
    } finally {
        await handler.shutdown();
    }
});

test('lock contention defers work without consuming execution attempts', async () => {
    const {handler, registry, store, locks} = setup();
    const lease = await locks.acquire('account', 5000);
    let calls = 0;
    registry.register(queue, 'pk-task', {
        multiple: false,
        parallel: false,
        durable: true,
        lock: {key: () => 'account'},
        async onTask(t, a) {
            calls++;
            a.success(t);
        },
    });
    await handler.start();
    try {
        const input = task('locked');
        await handler.addTasks([input]);
        expect(calls).toBe(0);
        expect((await store.getTasksByIds([input.id]))[0].attempt_count).toBe(0);
    } finally {
        await lease!.release();
        await handler.shutdown();
    }
});

test('late completion cannot remove a newer async attempt', async () => {
    const manager = new AsyncTaskManager<ObjectId>({maxTasks: 1, sweepIntervalMs: 2});
    let old!: () => void, next!: () => void;
    const input = task('x');
    manager.handoffTask(input, new Promise((resolve) => (old = resolve)), 5);
    await Bun.sleep(30);
    expect(manager.handoffTask(input, new Promise((resolve) => (next = resolve)))).toBe(true);
    old();
    await Bun.sleep(1);
    expect(manager.canAcceptTask()).toBe(false);
    next();
    await manager.shutdown();
});

test('a stalled attempt is bounded and its late result is fenced', async () => {
    const {handler, registry, store} = setup();
    let finish!: () => void;
    registry.register(queue, 'pk-task', {
        multiple: false,
        parallel: false,
        durable: {leaseTimeoutMs: 30, executionTimeoutMs: 50},
        async onTask(t, a) {
            await new Promise<void>((resolve) => (finish = resolve));
            a.success(t);
        },
    });
    await handler.start();
    try {
        const input = task('hung');
        await handler.addTasks([input]);
        await Bun.sleep(10);
        await handler.runSchedulerOnce();
        finish();
        await Bun.sleep(1);
        expect((await store.getTasksByIds([input.id]))[0].status).toBe('quarantined');
    } finally {
        await handler.shutdown();
    }
});

test('migration dry-run and repeat preserve pending work and terminal records', async () => {
    const old = task('old'),
        dead = task('dead'),
        done = task('done');
    const ids = [old.id, dead.id, done.id];
    await store.addTasksToScheduled([
        old,
        {...dead, status: 'processing', retries: 3, execution_stats: {retry_count: 2}},
        {...done, status: 'executed'},
    ]);
    const rows = () => store.getTasksByIds(ids);
    const inventory = await migrateV1Tasks(store, await rows());
    expect(inventory).toMatchObject({scheduled: 1, processing: 1, terminal: 1, migrated: 0});
    const opts = {apply: true, drained: true};
    expect((await migrateV1Tasks(store, await rows(), opts)).migrated).toBe(2);
    expect((await migrateV1Tasks(store, await rows(), opts)).migrated).toBe(0);
    expect((await store.getTasksByIds([dead.id]))[0]).toMatchObject({
        attempt_count: 2,
        retries: 3,
        status: 'scheduled',
    });
    expect((await store.getTasksByIds([done.id]))[0].status).toBe('executed');
});

test('lost publish and failed dispatch reset recover without charging an attempt', async () => {
    const {handler, registry, mq} = setup();
    const input = task('payment');
    let calls = 0;
    registry.register(queue, 'pk-task', {
        multiple: false,
        parallel: false,
        durable: true,
        async onTask(t, a) {
            calls++;
            a.success(t);
        },
    });
    const publish = spyOn(mq, 'addMessages');
    try {
        await client.db('recovery').command({collMod: 'tasks', validator: {status: {$ne: 'scheduled'}}});
        await expect(handler.addTasks([input])).rejects.toThrow();
        expect(publish).not.toHaveBeenCalled();
        await client
            .db('recovery')
            .command({
                collMod: 'tasks',
                validator: {$or: [{dispatch_id: {$exists: false}}, {status: {$ne: 'scheduled'}}]},
            });
        await handler.addTasks([input]);
        const [lost] = await store.getTasksByIds([input.id]);
        expect(lost.status).toBe('dispatched');
        expect(lost.attempt_count).toBe(0);
        await client.db('recovery').command({collMod: 'tasks', validator: {}});
        expect(await store.transition(lost, {lease_until: new Date(0)})).toBe(true);
        await handler.start();
        expect(publish).toHaveBeenCalledTimes(2);
        expect(calls).toBe(1);
        const [done] = await store.getTasksByIds([input.id]);
        expect(done).toMatchObject({status: 'executed', attempt_count: 1});
    } finally {
        await handler.shutdown();
    }
});

test.each(['current', 'legacy'] as const)('automatic %s immediate queue recovers a failed join without rerunning the step', async version => {
    const mq = new ImmediateQueue<ObjectId>();
    const messageQueue: IMessageQueue<ObjectId> = version === 'current' ? mq : {
        name: () => mq.name(),
        setLifecycleConfig: config => mq.setLifecycleConfig(config),
        register: queue => mq.register(queue),
        addMessages: (queue, messages) => mq.addMessages(queue, messages),
        consumeMessagesStream: (queue, processor, signal) => mq.consumeMessagesStream(queue, processor, signal),
        consumeMessagesBatch: (queue, processor, limit) => mq.consumeMessagesBatch(queue, processor, limit),
        shutdown: () => mq.shutdown(),
    };
    const registry = new TaskQueuesManager(messageQueue);
    const handler = new TaskHandler({
        messageQueue,
        taskQueuesManager: registry,
        storage: store,
        flowBarrierProvider: new InMemoryFlowBarrierProvider(),
        queues: {[queue]: {concurrency: 1, batchSize: 1}},
        pollIntervalMs: 60000,
    });
    let steps = 0;
    const joins: string[] = [];
    registry.register(queue, 'pk-task', {
        multiple: false,
        parallel: false,
        async onTask(t, actions) {
            actions.startFlow({
                steps: [{type: 'lc-step-task', queue_id: queue, payload: {data: 'step'}}],
                config: {join: {type: 'lc-join-task', queue_id: queue}},
            });
            actions.success(t);
        },
    });
    registry.register(queue, 'lc-step-task', {
        multiple: false,
        parallel: false,
        async onTask(t, actions) {
            steps++;
            actions.success(t, 12);
        },
    });
    registry.register(queue, 'lc-join-task', {
        multiple: false,
        parallel: false,
        async onTask(t, actions) {
            joins.push(String(t.id));
            actions.success(t);
        },
    });
    await handler.start();
    try {
        await client.db('recovery').command({collMod: 'tasks', validator: {type: {$ne: 'lc-join-task'}}});
        await handler.addTasks([task('trigger')]);
        expect(steps).toBe(0);
        await expect(handler.runSchedulerOnce()).rejects.toThrow(AggregateError);
        const [step] = await store.scan(physical, 'finalizing', 1);
        expect(step.type).toBe('lc-step-task');
        expect(step.join_id).toBeInstanceOf(ObjectId);
        expect(joins).toHaveLength(0);
        await client.db('recovery').command({collMod: 'tasks', validator: {}});
        expect(await store.transition(step, {lease_until: new Date(0)})).toBe(true);
        await handler.runSchedulerOnce();
        await handler.runSchedulerOnce();
        expect(steps).toBe(1);
        expect(joins).toEqual([String(step.join_id)]);
        expect(await store.scan(physical, 'finalizing', 1)).toHaveLength(0);
    } finally {
        await handler.shutdown();
    }
});

test('a repeated business ID keeps both delivery outcomes isolated', async () => {
    const {handler, registry} = setup();
    const deliveries = new Set<string>();
    registry.register(queue, 'pk-task', {
        multiple: false, parallel: false,
        async onTask(t, actions) {
            if (!t.delivery_id) throw new Error('Missing delivery');
            deliveries.add(t.delivery_id);
            actions.success(t);
        }
    });
    await handler.start();
    try {
        const event = task('duplicate');
        await handler.addTasks([event, {...event}]);
        expect(deliveries.size).toBe(2);
        expect(writes).toEqual([]);
        expect(await handler.getQuarantinedTasks(queue)).toHaveLength(0);
    } finally { await handler.shutdown(); }
});

test('duplicate failures share the stored quarantine only for matching events', async () => {
    const {handler, registry} = setup();
    registry.register(queue, 'pk-task', {
        multiple: true,
        async onTasks(_, actions) { actions.failAll('poison'); }
    });
    await handler.start();
    try {
        const event = task('duplicate');
        await handler.addTasks([event, {...event}]);
        const saved = await handler.getQuarantinedTasks(queue);
        expect(saved.map(row => row.id)).toEqual([event.id]);
        await expect(handler.addTasks([{...task('other'), id: event.id}])).rejects.toThrow('Unresolved');
        expect((await store.getTasksByIds([event.id]))[0].payload).toEqual(event.payload);
    } finally { await handler.shutdown(); }
});

test('an unconfigured producer preserves worker retry policy and explicit zero', async () => {
    const {handler, registry, mq} = setup();
    const producer = new TaskHandler({messageQueue: mq, taskQueuesManager: new TaskQueuesManager(mq), storage: store});
    registry.register(queue, 'pk-task', {
        multiple: false, parallel: false, retries: 3, retryDelayMs: 7500,
        async onTask(t, actions) { actions.fail(t, 'temporary failure'); }
    });
    await handler.start();
    try {
        const retry = task('retry');
        const once = task('once');
        await producer.addTasks([retry, {...once, retries: 0}]);
        expect((await store.getTasksByIds([retry.id]))[0]).toMatchObject({
            status: 'scheduled', retries: 3, retry_after: 7500, attempt_count: 1
        });
        expect((await store.getTasksByIds([once.id]))[0].status).toBe('quarantined');
    } finally { await handler.shutdown(); }
});

test('an expired first claim prevents a durable batch from invoking user code', async () => {
    const mq = new ImmediateQueue<ObjectId>();
    const registry = new TaskQueuesManager(mq);
    let calls = 0;
    let claims = 0;
    const handler = new TaskHandler({
        messageQueue: mq, taskQueuesManager: registry, storage: store, pollIntervalMs: 60000,
        lifecycleProvider: {
            onReliabilityEvent(event) {
                if (event.type === 'claimed' && ++claims === 2) Bun.sleepSync(150);
            }
        }
    });
    registry.register(queue, 'pk-task', {
        multiple: true, durable: {leaseTimeoutMs: 100, executionTimeoutMs: 2000},
        async onTasks(_, actions) { calls++; actions.successAll(); }
    });
    const batch = ['a', 'b'].map(label => ({
        ...task(label), queue_id: physical, durable: true, retries: 0, status: 'dispatched' as const,
        revision: crypto.randomUUID(), dispatch_id: crypto.randomUUID(), lease_until: new Date(Date.now() + 60000)
    }));
    await handler.start();
    try {
        await store.scheduleTasks(batch);
        await expect(mq.addMessages(queue, batch)).rejects.toThrow('Unresolved');
        expect(claims).toBe(2);
        expect(calls).toBe(0);
        await handler.runSchedulerOnce();
        expect(await handler.getQuarantinedTasks(queue)).toHaveLength(2);
    } finally { await handler.shutdown(); }
});

test('an incompatible Kinesis deadline is rejected before subscribing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tq-timeout-'));
    const mq = new KinesisQueue<ObjectId>({shardLockProvider: new FileShardLockProvider(dir), processorTimeoutMs: 300000});
    const registry = new TaskQueuesManager(mq);
    registry.register(queue, 'pk-task', {
        multiple: false, parallel: false, durable: {executionTimeoutMs: 600000},
        async onTask(t, actions) { actions.success(t); }
    });
    const handler = new TaskHandler({messageQueue: mq, taskQueuesManager: registry, storage: store});
    try {
        await expect(handler.start()).rejects.toThrow('MQ batch timeout');
    } finally {
        await handler.shutdown();
        await rm(dir, {recursive:true, force:true});
    }
});

test('a locked attempt retains its resource until the cancelled callback returns', async () => {
    const {handler, registry, locks} = setup();
    let cancel!: () => void, finish!: () => void;
    const cancelled = new Promise<void>(resolve => cancel = resolve);
    const blocked = new Promise<void>(resolve => finish = resolve);
    const input = task('payment');
    let calls = 0;
    registry.register(queue, 'pk-task', {
        multiple: false, parallel: false, lock: true, retries: 1,
        durable: {leaseTimeoutMs: 90, executionTimeoutMs: 160},
        async onTask(t, actions) {
            if (++calls === 1) {
                actions.signal?.addEventListener('abort', cancel, {once: true});
                await blocked;
            }
            actions.success(t, calls);
        }
    });
    await handler.start();
    const work = handler.addTasks([input]);
    try {
        await cancelled;
        await Bun.sleep(120);
        expect(await locks.acquire(String(input.id), 500)).toBeNull();
        expect((await store.getTasksByIds([input.id]))[0].status).toBe('processing');
        finish();
        await work;
        await handler.runSchedulerOnce();
        expect(calls).toBe(2);
        expect((await store.getTasksByIds([input.id]))[0]).toMatchObject({status:'executed', execution_result:2});
    } finally { finish(); await work; await handler.shutdown(); }
});

test('a worker without a barrier cannot claim a step from another worker', async () => {
    const {handler, registry, mq} = setup();
    let calls = 0;
    registry.register(queue, 'pk-task', {multiple:false, parallel:false, async onTask(t, actions) {
        calls++;
        actions.success(t);
    }});
    const step = {...task('step'), queue_id:physical, metadata:{flow_meta:{flow_id:'flow',step_index:0}},
        status:'dispatched' as const, revision:'step', dispatch_id:'notice', attempt_count:0, durable:true};
    await handler.start();
    try {
        await expect(handler.addTasks([step])).rejects.toThrow('Flow barrier');
        await store.scheduleTasks([step]);
        await expect(mq.addMessages(queue,[step])).rejects.toThrow('Unresolved');
        expect(calls).toBe(0);
        expect((await store.getTasksByIds([step.id]))[0]).toMatchObject({status:'dispatched',attempt_count:0});
    } finally { await handler.shutdown(); }
});

test('a conflicting child ID keeps its parent recoverable and preserves the original row', async () => {
    const {handler, registry} = setup();
    const parent = task('parent');
    const other = {...task('unrelated'),status:'executed' as const};
    await store.scheduleTasks([other]);
    registry.register(queue, 'pk-task', {multiple:false, parallel:false, durable:true,
        async onTask(t, actions) {
            actions.addTasks([{...task('child'), id:other.id}]);
            actions.success(t);
        }
    });
    await handler.start();
    try {
        await handler.addTasks([parent]);
        const [saved] = await store.getTasksByIds([parent.id]);
        expect(saved.status).toBe('finalizing');
        expect(saved.pending_children?.[0].payload).toEqual({entity_id:'child'});
        expect((await store.getTasksByIds([other.id]))[0].payload).toEqual(other.payload);
        expect(await store.transition(saved, {lease_until:new Date(0)})).toBe(true);
        await expect(handler.runSchedulerOnce()).rejects.toThrow(AggregateError);
        expect((await store.getTasksByIds([parent.id]))[0].status).toBe('finalizing');
    } finally { await handler.shutdown(); }
});
