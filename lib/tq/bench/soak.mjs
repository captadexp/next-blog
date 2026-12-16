import {ImmediateQueue} from '@supergrowthai/mq';
import {TaskHandler, TaskQueuesManager, InMemoryAdapter} from '../dist/index.mjs';
import {monitorEventLoopDelay} from 'node:perf_hooks';
const duration = Number(process.env.SECONDS_TO_RUN ?? 5);
const workers = Number(process.env.WORKERS ?? 1);
const size = Number(process.env.BATCH_SIZE ?? 5000);
if (![duration, workers, size].every(n => Number.isSafeInteger(n) && n > 0)) throw Error('Require positive integers');
const lag = monitorEventLoopDelay();
lag.enable();
const cpu = process.cpuUsage();
const start = performance.now();
const timings = [];
let count = 0, critical = 0, batches = 0;
const instances = Array.from({length:workers}, () => {
    const messageQueue = new ImmediateQueue();
    const registry = new TaskQueuesManager(messageQueue);
    const handler = new TaskHandler({messageQueue,taskQueuesManager:registry,storage:new InMemoryAdapter(),
        queues:{events:{batchSize:size},payments:{concurrency:2}}});
    registry.register('events','event',{multiple:true, async onTasks(tasks, actions){
        count += tasks.length;
        actions.successAll();
    }});
    registry.register('payments','charge',{multiple:false,parallel:false,durable:true,async onTask(t,a){
        critical++;
        a.success(t);
    }});
    return handler;
});
try {
    await Promise.all(instances.map(async (handler,i) => {
        await handler.start();
        let n=0;
        do {
            const now = new Date();
            const base = {created_at:now, updated_at:now, execute_at:now, status:'scheduled'};
            const batch = Array.from({length:size}, (_,j) => ({...base,id:String(j),queue_id:'events',type:'event',payload:{j}}));
            const before = performance.now();
            await Promise.all([handler.addTasks(batch),handler.addTasks([{...base,id:'p'+i+'-'+n++,type:'charge',queue_id:'payments',payload:{}}])]);
            const ms = performance.now()-before;
            batches++;
            if (timings.length<10000) timings.push(ms);
            else timings[batches%10000] = ms;
            await new Promise(resolve => setImmediate(resolve));
        } while (performance.now()-start<duration*1000);
    }));
} finally {
    await Promise.all(instances.map(h => h.shutdown()));
    lag.disable();
}
timings.sort((a,b)=>a-b);
const percentile = n => timings[Math.floor(timings.length*n)];
if (count !== batches*size || critical !== batches) throw Error('Dropped or duplicate execution');
console.log(JSON.stringify({workers,batches,count,critical,eventsPerSecond:count*1000/(performance.now()-start),
    batchMs:{p50:percentile(.5),p95:percentile(.95),p99:percentile(.99)},rss:process.memoryUsage().rss,
    cpuMicros:process.cpuUsage(cpu),eventLoopP99Ms:lag.percentile(99)/1e6}));
