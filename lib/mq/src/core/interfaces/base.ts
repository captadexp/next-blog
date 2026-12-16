import {QueueName, TypedMessage} from "../types.js";

/** Framework metadata namespace on messages — keeps non-business fields off payload */
export interface MessageMetadata {
    /** User-provided key-value pairs for log correlation (RFC-005) */
    log_context?: Record<string, string>;
    /** Flow orchestration metadata (RFC-002) — opaque at mq layer, cast to FlowMeta in tq */
    flow_meta?: Record<string, unknown>;
}

/**
 * Base message structure required by the message queue system
 */
export type BaseMessage<ID = any> = TypedMessage & {
    id?: ID;
    execute_at: Date;
    status: 'scheduled' | 'processing' | 'executed' | 'failed' | 'expired' | 'ignored' | 'quarantined' | 'discarded' | 'dispatched' | 'finalizing';
    created_at: Date;
    updated_at: Date;
    queue_id: QueueName;

    retries?: number;
    retry_after?: number;
    expires_at?: Date;

    processing_started_at?: Date;

    delivery_id?: string;
    delivery_attempt?: number;
    delivery_token?: string;
    delivery_until?: Date;
    dispatch_id?: string;
    durable?: boolean;
    execution_stats?: Record<string, unknown>;

    /** Executor-defined override for Kinesis partition key */
    partition_key?: string;

    /** Framework metadata (log_context, future: tracing, priority, flow orchestration) */
    metadata?: MessageMetadata;
};

export type MessageConsumer<ID> = (queueId: string, messages: BaseMessage<ID>[], signal?: AbortSignal) => Promise<BatchOutcome>;

export interface BatchOutcome {
    acknowledged: string[];
    retry: string[];
}

export function acknowledgedIds(outcome: unknown): Set<string> {
    if (!outcome || typeof outcome !== 'object' || !('acknowledged' in outcome) ||
        !Array.isArray(outcome.acknowledged) || !('retry' in outcome) || !Array.isArray(outcome.retry)) {
        throw new Error('Missing explicit batch outcome');
    }
    const ack = new Set<string>(outcome.acknowledged);
    for (const id of outcome.retry) ack.delete(id);
    return ack;
}

export function acknowledgeAll(messages: BaseMessage<unknown>[]): BatchOutcome {
    return {acknowledged: messages.map(message => message.delivery_id!), retry: []};
}
