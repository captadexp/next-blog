import {BaseMessage} from "@supergrowthai/mq";

/**
 * Extended task structure for cron tasks with additional fields
 */
export type CronTask<ID = any> = BaseMessage<ID> & {
    metadata?: BaseMessage<ID>['metadata'] & {discard_on_finalize?: true}
    origin_id?: string
    revision?: string
    worker_id?: string
    lease_until?: Date
    deadline?: Date
    attempt_count?: number
    attempt_id?: string
    quarantined_at?: Date | null
    pending_children?: CronTask<ID>[]
    join_id?: ID
    task_group?: string
    task_hash?: string
    /** Result returned by executor via actions.success(task, result) */
    execution_result?: unknown
    /** Optional entity binding for RFC-003 entity-task projection */
    entity?: { id: string; type: string }
}

export function taskUpsertUpdate<ID>(task: CronTask<ID>, updated_at: Date) {
    const {status, execute_at, execution_stats, quarantined_at} = task;
    return {status, execute_at, execution_stats, updated_at,
        ...(quarantined_at === undefined ? {} : {quarantined_at})};
}
