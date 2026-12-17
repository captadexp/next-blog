import {CronTask} from "../../adapters";
import {MessageType, TypedMessage} from "@supergrowthai/mq";
import {Logger} from "@supergrowthai/utils";
import type {StartFlowInput} from "../flow/types.js";

/**
 * Type helper to extract the correct CronTask type based on message type
 */
export type TypedCronTask<ID, T extends MessageType> = CronTask<ID> & TypedMessage<T>;

export interface DurableConfig {
    leaseTimeoutMs?: number;
    executionTimeoutMs?: number;
}

export interface IBaseExecutor<ID> {
    durable?: boolean | DurableConfig
    lock?: boolean | {key?: (task: CronTask<ID>) => string; ttlMs?: number}
    retries?: number
    retryDelayMs?: number
    multiple: boolean,
    asyncConfig?: {
        handoffTimeout: number;  // ms before handoff to async (e.g., 5000 for 5 seconds)
        maxConcurrentAsync?: number;  // max concurrent async tasks of this type
    }
    /** Optional static partition key for ordering guarantees (e.g., return payload.user_id) */
    getPartitionKey?: (task: CronTask<ID>) => string;
}

export type TerminalFailure = {disposition: 'quarantine' | 'discard'; reason: Error | string};
export type TaskFailure = Error | string | TerminalFailure;

export type ExecutorActions<ID = any> = {
    readonly signal?: AbortSignal;
    addTasks(task: CronTask<ID>[]): void;
    fail(task: CronTask<ID>, error?: TaskFailure, meta?: Record<string, unknown>): void;
    success(task: CronTask<ID>, result?: unknown): void;
    /** Fan-out/fan-in flow orchestration (RFC-002) */
    startFlow(input: StartFlowInput): string;
    /** Child logger scoped to this task's log_context (RFC-005) */
    readonly log: Logger;
}

export interface IMultiTaskExecutor<ID = any, T extends MessageType = MessageType> extends IBaseExecutor<ID> {
    multiple: true;

    onTasks(tasks: T extends MessageType ? TypedCronTask<ID, T>[] : CronTask<ID>[], action: ExecutorActions<ID> & {successAll(): void; failAll(error?: TaskFailure): void}): Promise<void>
}

export interface ISingleTaskExecutor<ID = any, T extends MessageType = MessageType> extends IBaseExecutor<ID> {
    parallel: boolean;
    multiple: false;

    onTask(task: T extends MessageType ? TypedCronTask<ID, T> : CronTask<ID>, action: ExecutorActions<ID>): Promise<void>;
}

export interface ISingleTaskNonParallel<ID = any, T extends MessageType = MessageType> extends ISingleTaskExecutor<ID, T> {
    parallel: false;
    multiple: false;
}

export interface ISingleTaskParallel<ID = any, T extends MessageType = MessageType> extends ISingleTaskExecutor<ID, T> {
    chunkSize: number;
    parallel: true;
    multiple: false;
}

export type TaskExecutor<ID = any, T extends MessageType = MessageType> =
    | IMultiTaskExecutor<ID, T>
    | ISingleTaskNonParallel<ID, T>
    | ISingleTaskParallel<ID, T>
