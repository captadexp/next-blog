import {CronTask} from "../adapters";
import {LegacyCacheKeyGenerator} from "memoose-js";

const taskIdCacheKeyGen = new LegacyCacheKeyGenerator("task-id-gen", false);

export function tId<T>(task: CronTask<T>) {
    if (task.id) return task.id.toString();
    if (task.task_hash) return task.task_hash;

    return taskIdCacheKeyGen.for(task.type, task.queue_id, task.created_at, task.payload);
}


export function executionKey<ID>(task: CronTask<ID>): string {
    if (task.attempt_id) return task.attempt_id;
    if (task.delivery_id) return task.delivery_id;
    return tId(task);
}
