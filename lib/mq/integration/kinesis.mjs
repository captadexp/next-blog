import {KinesisQueue, FileShardLockProvider, acknowledgeAll, getEnvironmentQueueName} from '../dist/index.mjs';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const queue = process.env.MQ_TEST_QUEUE;
if (!queue || process.env.MQ_TEST_CONFIRM !== getEnvironmentQueueName(queue)) throw Error('Confirm the isolated stream with MQ_TEST_CONFIRM');
const dir = await mkdtemp(join(tmpdir(), 'mq-smoke-'));
const client = new KinesisQueue({shardLockProvider:new FileShardLockProvider(dir),minReadIntervalMs:250});
const id = crypto.randomUUID();
const now = new Date();
try {
    client.register(queue);
    await client.addMessages(queue,[{id,queue_id:queue,type:'smoke',payload:{},created_at:now,updated_at:now,execute_at:now,status:'scheduled'}]);
    let found = false;
    for (let i=0; i<30 && !found; i++) {
        await client.consumeMessagesBatch(queue, async (_,messages) => {
            found ||= messages.some(m=>m.id===id);
            return acknowledgeAll(messages);
        });
        if (!found) await new Promise(resolve=>setTimeout(resolve,1000));
    }
    if (!found) throw Error('Canary missing');
} finally {
    await client.shutdown();
    await rm(dir,{recursive:true,force:true});
}
