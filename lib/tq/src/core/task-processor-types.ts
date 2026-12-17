import {CronTask} from "../adapters";
import type {TerminalFailure} from './base/interfaces';

/**
 * Result from processing tasks - specific to TQ (Task Queue) logic
 */
export interface ProcessedTaskResult<ID = any> {
    failedTasks: CronTask<ID>[];
    failureDispositions?: ReadonlyMap<CronTask<ID>, TerminalFailure['disposition']>;
    newTasks: CronTask<ID>[];
    successTasks: CronTask<ID>[];
}
