import {CronTask} from "../adapters";
import type {TerminalFailure} from './base/interfaces';

export type FailedTask<ID> = CronTask<ID> & {disposition?: TerminalFailure['disposition']};

/**
 * Result from processing tasks - specific to TQ (Task Queue) logic
 */
export interface ProcessedTaskResult<ID = any> {
    failedTasks: FailedTask<ID>[];
    newTasks: CronTask<ID>[];
    successTasks: CronTask<ID>[];
}
