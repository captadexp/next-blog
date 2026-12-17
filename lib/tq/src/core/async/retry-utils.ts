import {CronTask} from "../../adapters";
import type {TerminalFailure} from '../base/interfaces';

const MAX_RETRY_DELAY_MS = 5 * 60 * 1000; // 5 minutes

export type RetryDecision<ID> =
    | {action: 'retry'; retryTask: CronTask<ID>}
    | {action: 'fail'; retryTask?: never};

export function retryPolicy<ID>(task: CronTask<ID>, executor?: {retries?: number; retryDelayMs?: number}) {
    const {retries = 0, retryDelayMs = 2000} = executor === undefined ? {} : executor;
    const budget = task.retries == null ? retries : task.retries;
    const delay = task.retry_after == null ? retryDelayMs : task.retry_after;
    if (!Number.isSafeInteger(budget) || budget < 0 || !Number.isSafeInteger(delay) || delay < 0) {
        throw new Error('Invalid retry policy');
    }
    return {retries: budget, retry_after: delay};
}

export function computeRetryDecision<ID>(
    task: CronTask<ID>,
    maxRetries: number,
    disposition?: TerminalFailure['disposition']
): RetryDecision<ID> {
    if (disposition !== undefined) return {action: 'fail'};
    const {retry_count = 0} = {...task.execution_stats};
    const retryCount = task.attempt_id && task.attempt_count ? task.attempt_count - 1 : retry_count;
    if (typeof retryCount !== 'number' || !Number.isSafeInteger(retryCount) || retryCount < 0) {
        throw new Error('Invalid retry count');
    }

    if (retryCount >= maxRetries) {
        return {action: 'fail'};
    }

    const {retry_after: base} = retryPolicy(task);
    const cap = Math.min(MAX_RETRY_DELAY_MS, base * 2 ** Math.min(retryCount, 30));
    const retryAfter = Math.floor(cap * (0.5 + Math.random() * 0.5));
    const executeAt = Date.now() + retryAfter;

    return {
        action: 'retry',
        retryTask: {
            ...task,
            status: 'scheduled' as const,
            execute_at: new Date(executeAt),
            execution_stats: {
                ...task.execution_stats,
                retry_count: retryCount + 1
            }
        }
    };
}
