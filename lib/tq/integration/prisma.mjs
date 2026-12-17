import {PrismaClient} from './generated/index.js';
import {PrismaLibSql} from '@prisma/adapter-libsql';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
const root = pathToFileURL(process.argv[2] + '/lib/');
const {migrateV1Tasks, PrismaAdapter, TaskQueuesManager, TaskHandler} = await import(new URL('tq/dist/index.mjs', root));
const {getEnvironmentQueueName, PrismaQueue} = await import(new URL('mq/dist/index.mjs', root));
const prismaClient = new PrismaClient({adapter: new PrismaLibSql({url:'file:./test.db'})});
const storage = new PrismaAdapter({prismaClient, messageModel: 'task'});
const mq = new PrismaQueue({prismaClient, messageModel: 'delivery'});
const registry = new TaskQueuesManager(mq);
const queue = 'fixture';
const handler = new TaskHandler({messageQueue:mq,taskQueuesManager:registry,storage});
const now = new Date();
const id = crypto.randomUUID();
let calls = 0;
registry.register(queue, 'payment', {multiple:false, parallel:false, durable:true, async onTask(t,a){
    calls++;
    a.success(t, {paid:true});
}});
try {
    await handler.addTasks([{id,queue_id:queue,type:'payment',payload:{order:id},execute_at:now,created_at:now,updated_at:now,status:'scheduled'}]);
    const [row] = await storage.getTasksByIds([id]);
    assert.equal(row.status,'dispatched');
    await mq.addMessages(queue,[row]);
    const legacy = await prismaClient.task.create({data:{
        id: crypto.randomUUID(), queue_id: getEnvironmentQueueName(queue), type: 'payment', payload: {order:'legacy'},
        status: 'scheduled', created_at: now, updated_at: now, execute_at: now, retry_after: null
    }});
    const report = await migrateV1Tasks(storage, [legacy], {apply: true, drained: true});
    assert.equal(report.migrated, 1);
    const [migrated] = await storage.getTasksByIds([legacy.id]);
    assert.equal(migrated.retry_after, 2000);
    await handler.start();
    assert.equal(calls,1);
    const [done] = await storage.getTasksByIds([id]);
    assert.equal(done.status,'executed');
    assert.equal(done.execution_result.paid,true);
    assert.equal(await prismaClient.delivery.count({where:{id,status:'executed'}}),2);
    assert.equal(await storage.transition(row,{status:'scheduled'}),false);
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
        const [payment] = await storage.getTasksByIds([legacy.id]);
        if (payment.status === 'executed') break;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    const [payment] = await storage.getTasksByIds([legacy.id]);
    assert.equal(payment.status, 'executed');
    assert.equal(payment.attempt_count, 1);
    assert.equal(calls, 2);
    const existing = await prismaClient.task.create({data: {
        id: crypto.randomUUID(), queue_id: getEnvironmentQueueName(queue), type: 'payment', payload: {},
        status: 'processing', created_at: now, updated_at: now, execute_at: now
    }});
    await storage.upsertTasks([{...existing, status: 'quarantined', quarantined_at: now}]);
    const [quarantined] = await storage.getTasksByIds([existing.id]);
    assert.equal(quarantined.status, 'quarantined');
    assert.equal(quarantined.quarantined_at.getTime(), now.getTime());
    console.log('Prisma fixture passed');
} finally {
    await handler.shutdown();
    await prismaClient.$disconnect();
}
