// Core types and utilities
export * from "./types.js";

// Adapters
export * from "./adapters/index.js";

// Core modules
export {TaskStore} from "./core/TaskStore.js";
export {MatureTaskScheduler} from "./core/MatureTaskScheduler.js";
export type {TaskHandlerOptions} from "./core/TaskHandler.js";
export {TaskHandler} from "./core/TaskHandler.js";
export {TaskRunner} from "./core/TaskRunner.js";
export {TaskQueuesManager} from "./core/TaskQueuesManager.js";
export {getEnabledQueues} from "./core/environment.js";

// Actions
export {Actions} from "./core/Actions.js";
export {AsyncActions} from "./core/async/AsyncActions.js";

// Async task management
export {AsyncTaskManager} from "./core/async/AsyncTaskManager.js";

// Base interfaces (includes typed executor support)
export * from "./core/base/interfaces.js";

// Notification interfaces
export * from "./core/ITaskNotificationProvider.js";

// Lifecycle interfaces
export * from "./core/lifecycle.js";

// Task processor types
export * from "./core/task-processor-types.js";

// Log context (RFC-005)
export {runWithLogContext, getLogContext} from "./core/log-context.js";
export type {LogStore} from "./core/log-context.js";

// Entity projection (RFC-003)
export * from "./core/entity/index.js";

// Flow orchestration (RFC-002)
export * from "./core/flow/index.js";

// Utilities
export * from "./utils/task-id-gen.js";

// Reference providers
export * from "./providers/index.js";
export * from "./core/locks.js";
export {migrateV1Tasks} from "./migrate.js";
