import {computeRetryDecision} from '../core/async/retry-utils';
import {describe, expect, it} from "bun:test";
import {TaskQueuesManager} from "../core/TaskQueuesManager.js";
import {TaskStore} from "../core/TaskStore.js";
import {TaskHandler} from "../core/TaskHandler.js";
import {TaskRunner} from "../core/TaskRunner.js";
import type {QueueName} from "@supergrowthai/mq";
import {ImmediateQueue, InMemoryQueue} from "@supergrowthai/mq";
import {CronTask, InMemoryAdapter} from "../adapters";
import type {
    ISingleTaskNonParallel,
    ISingleTaskParallel,
    IMultiTaskExecutor,
} from "../core/base/interfaces.js";
import type {ITaskLifecycleProvider, TaskContext} from "../core/lifecycle.js";

declare module "@supergrowthai/mq" {
    interface QueueRegistry {
        "test-fix-queue": "test-fix-queue";
    }

    interface MessagePayloadRegistry {
        "crash-task": { data: string };
        "normal-task": { value: number };
        "pk-task": { entity_id: string };
    }
}

const queueName = "test-fix-queue" as QueueName;

function makeTask(id: string, type: string = 'crash-task', overrides: Partial<CronTask<string>> = {}): CronTask<string> {
    return {
        id,
        type,
        queue_id: queueName,
        payload: {data: 'test'},
        execute_at: new Date(),
        status: 'scheduled',
        retries: 3,
        retry_after: 1000,
        created_at: new Date(),
        updated_at: new Date(),
        processing_started_at: new Date(),
        ...overrides,
    } as CronTask<string>;
}

// ============ T8: Executor errors swallowed ============

describe("T8: executor errors route tasks to failed (not ignored)", () => {
    it("sequential executor: throwing onTask marks task as failed", async () => {
        const messageQueue = new InMemoryQueue();
        const databaseAdapter = new InMemoryAdapter();
        const taskQueue = new TaskQueuesManager<string>(messageQueue);
        const taskStore = new TaskStore<string>(databaseAdapter);
        const taskRunner = new TaskRunner<string>({
            messageQueue,
            taskQueue,
            taskStore,
            generateId: () => databaseAdapter.generateId()
        });

        // Register executor that throws
        const crashExecutor: ISingleTaskNonParallel<string, "crash-task"> = {
            multiple: false,
            parallel: false,

            onTask: async (_task, _actions) => {
                throw new Error("Executor crashed!");
            },
        };

        taskQueue.register(queueName, "crash-task", crashExecutor);

        const task = makeTask('task-1');
        const results = await taskRunner.run('test-runner', [task]);

        // T8 fix: task should be in failedTasks, NOT ignoredTasks
        expect(results.failedTasks.length).toBe(1);
        expect(results.ignoredTasks.length).toBe(0);
        expect(results.failedTasks[0].id).toBe('task-1');
    });

    it("parallel executor: throwing onTask marks task as failed", async () => {
        const messageQueue = new InMemoryQueue();
        const databaseAdapter = new InMemoryAdapter();
        const taskQueue = new TaskQueuesManager<string>(messageQueue);
        const taskStore = new TaskStore<string>(databaseAdapter);
        const taskRunner = new TaskRunner<string>({
            messageQueue,
            taskQueue,
            taskStore,
            generateId: () => databaseAdapter.generateId()
        });

        const crashExecutor: ISingleTaskParallel<string, "crash-task"> = {
            multiple: false,
            parallel: true,
            chunkSize: 10,

            onTask: async (_task, _actions) => {
                throw new Error("Parallel executor crashed!");
            },
        };

        taskQueue.register(queueName, "crash-task", crashExecutor);

        const tasks = [makeTask('task-1'), makeTask('task-2')];
        const results = await taskRunner.run('test-runner', tasks);

        expect(results.failedTasks.length).toBe(2);
        expect(results.ignoredTasks.length).toBe(0);
    });

    it("multi executor: throwing onTasks marks all tasks as failed", async () => {
        const messageQueue = new InMemoryQueue();
        const databaseAdapter = new InMemoryAdapter();
        const taskQueue = new TaskQueuesManager<string>(messageQueue);
        const taskStore = new TaskStore<string>(databaseAdapter);
        const taskRunner = new TaskRunner<string>({
            messageQueue,
            taskQueue,
            taskStore,
            generateId: () => databaseAdapter.generateId()
        });

        const crashExecutor: IMultiTaskExecutor<string, "crash-task"> = {
            multiple: true,

            onTasks: async (_tasks, _actions) => {
                throw new Error("Multi executor crashed!");
            },
        };

        taskQueue.register(queueName, "crash-task", crashExecutor);

        const tasks = [makeTask('task-1'), makeTask('task-2'), makeTask('task-3')];
        const results = await taskRunner.run('test-runner', tasks);

        expect(results.failedTasks.length).toBe(3);
        expect(results.ignoredTasks.length).toBe(0);
    });

    it("successful executor still works correctly", async () => {
        const messageQueue = new InMemoryQueue();
        const databaseAdapter = new InMemoryAdapter();
        const taskQueue = new TaskQueuesManager<string>(messageQueue);
        const taskStore = new TaskStore<string>(databaseAdapter);
        const taskRunner = new TaskRunner<string>({
            messageQueue,
            taskQueue,
            taskStore,
            generateId: () => databaseAdapter.generateId()
        });

        const goodExecutor: ISingleTaskNonParallel<string, "normal-task"> = {
            multiple: false,
            parallel: false,

            onTask: async (task, actions) => {
                actions.success(task);
            },
        };

        taskQueue.register(queueName, "normal-task", goodExecutor);

        const task = makeTask('task-1', 'normal-task');
        const results = await taskRunner.run('test-runner', [task]);

        expect(results.successTasks.length).toBe(1);
        expect(results.failedTasks.length).toBe(0);
        expect(results.ignoredTasks.length).toBe(0);
    });
});

describe("retry scheduling", () => {
    it("respects zero delay and stops once the budget is consumed", () => {
        const task = makeTask('zero', 'normal-task', {retry_after: 0});
        const before = Date.now();
        const decision = computeRetryDecision(task, 1);
        if (decision.action !== 'retry') throw new Error('Expected retry');
        expect(decision.retryTask.execute_at.getTime()).toBeGreaterThanOrEqual(before);
        expect(decision.retryTask.execute_at.getTime()).toBeLessThanOrEqual(Date.now());
        expect(computeRetryDecision(decision.retryTask, 1)).toEqual({action: 'fail'});
    });

    it("counts persisted attempts even if the executor overwrites retry statistics", () => {
        const task = makeTask('exhausted', 'normal-task', {
            attempt_id: 'attempt', attempt_count: 3, execution_stats: {retry_count: 0}
        });
        expect(computeRetryDecision(task, 2)).toEqual({action: 'fail'});
    });
});

describe("executor partitioning", () => {
    it("passes the partition key through MQ to the executor", async () => {
        const messageQueue = new ImmediateQueue<string>();
        const registry = new TaskQueuesManager(messageQueue);
        const handler = new TaskHandler({messageQueue, taskQueuesManager: registry, storage: new InMemoryAdapter()});
        const keys: (string | undefined)[] = [];
        registry.register(queueName, 'pk-task', {
            multiple: false, parallel: false,
            getPartitionKey: task => {
                if (task.type !== 'pk-task') throw new Error('Unexpected message type');
                return task.payload.entity_id;
            },
            async onTask(task, actions) {
                keys.push(task.partition_key);
                actions.success(task);
            }
        });
        await handler.start();
        try {
            await handler.addTasks([makeTask('task-1', 'pk-task', {payload:{entity_id:'user-42'}})]);
            expect(keys).toEqual(['user-42']);
        } finally { await handler.shutdown(); }
    });
});

describe("durable + immediate execution", () => {
    it("resets tasks to 'scheduled' on MQ failure", async () => {
        const databaseAdapter = new InMemoryAdapter();
        const brokenMQ = new ImmediateQueue<string>();
        const taskQueue = new TaskQueuesManager<string>(brokenMQ);
        const taskHandler = new TaskHandler<string>({messageQueue: brokenMQ, taskQueuesManager: taskQueue, storage: databaseAdapter});

        const executor: ISingleTaskNonParallel<string, "normal-task"> = {
            multiple: false,
            parallel: false,

            onTask: async (task, actions) => actions.success(task),
        };
        taskQueue.register(queueName, "normal-task", executor);

        const taskId = databaseAdapter.generateId();
        const task = {
            ...makeTask(taskId, 'normal-task'),
            durable: true,
        };

        await taskHandler.addTasks([task]);

        const [stored] = await databaseAdapter.getTasksByIds([taskId]);
        expect(stored).toBeDefined();
        expect(stored.status).toBe('scheduled');

        await brokenMQ.shutdown();
    });

    it("mixed addTasks: durable + regular immediate + future", async () => {
        const messageQueue = new InMemoryQueue();
        const databaseAdapter = new InMemoryAdapter();
        const taskQueue = new TaskQueuesManager<string>(messageQueue);
        const taskHandler = new TaskHandler<string>({messageQueue, taskQueuesManager: taskQueue, storage: databaseAdapter});

        const executor: ISingleTaskNonParallel<string, "normal-task"> = {
            multiple: false,
            parallel: false,

            onTask: async (task, actions) => actions.success(task),
        };
        taskQueue.register(queueName, "normal-task", executor);

        const forceStoreId = databaseAdapter.generateId();
        const immediateId = databaseAdapter.generateId();
        const futureId = databaseAdapter.generateId();

        const futureDate = new Date(Date.now() + 10 * 60 * 1000); // 10 min from now

        await taskHandler.addTasks([
            makeTask(forceStoreId, 'normal-task', {durable: true}),
            makeTask(immediateId, 'normal-task'),
            makeTask(futureId, 'normal-task', {execute_at: futureDate}), // future task
        ]);

        const [forceStored] = await databaseAdapter.getTasksByIds([forceStoreId]);
        expect(forceStored).toBeDefined();
        expect(forceStored.status).toBe('dispatched');

        // regular immediate task: NOT in DB (MQ only)
        const immediateStored = await databaseAdapter.getTasksByIds([immediateId]);
        expect(immediateStored.length).toBe(0);

        // future task: in DB as 'scheduled'
        const [futureStored] = await databaseAdapter.getTasksByIds([futureId]);
        expect(futureStored).toBeDefined();
        expect(futureStored.status).toBe('scheduled');

        await messageQueue.shutdown();
    });

    it("durable=true but execute_at >2min routes to future path (DB only, no MQ)", async () => {
        const messageQueue = new InMemoryQueue();
        const databaseAdapter = new InMemoryAdapter();
        const taskQueue = new TaskQueuesManager<string>(messageQueue);
        const taskHandler = new TaskHandler<string>({messageQueue, taskQueuesManager: taskQueue, storage: databaseAdapter});

        const executor: ISingleTaskNonParallel<string, "normal-task"> = {
            multiple: false,
            parallel: false,

            onTask: async (task, actions) => actions.success(task),
        };
        taskQueue.register(queueName, "normal-task", executor);

        const taskId = databaseAdapter.generateId();
        const futureDate = new Date(Date.now() + 10 * 60 * 1000); // 10 min from now

        await taskHandler.addTasks([{
            ...makeTask(taskId, 'normal-task', {execute_at: futureDate}),
            durable: true,
        }]);

        const [stored] = await databaseAdapter.getTasksByIds([taskId]);
        expect(stored).toBeDefined();
        expect(stored.status).toBe('scheduled');

        await messageQueue.shutdown();
    });

    it("lifecycle onTaskScheduled emitted for durable tasks", async () => {
        const messageQueue = new InMemoryQueue();
        const databaseAdapter = new InMemoryAdapter();
        const taskQueue = new TaskQueuesManager<string>(messageQueue);

        const scheduledEvents: string[] = [];
        const lifecycleProvider: ITaskLifecycleProvider = {
            onTaskScheduled(ctx: TaskContext) {
                scheduledEvents.push(ctx.task_id as string);
            },
        };

        const taskHandler = new TaskHandler<string>({messageQueue, taskQueuesManager: taskQueue, storage: databaseAdapter, lifecycleProvider, lifecycle: {mode: 'sync'}});

        const executor: ISingleTaskNonParallel<string, "normal-task"> = {
            multiple: false,
            parallel: false,

            onTask: async (task, actions) => actions.success(task),
        };
        taskQueue.register(queueName, "normal-task", executor);

        const taskId = databaseAdapter.generateId();
        const task = {
            ...makeTask(taskId, 'normal-task'),
            durable: true,
        };

        await taskHandler.addTasks([task]);

        expect(scheduledEvents).toContain(taskId);

        await messageQueue.shutdown();
    });

    it("durable task is consumed and executed end-to-end", async () => {
        const messageQueue = new InMemoryQueue();
        const databaseAdapter = new InMemoryAdapter();
        const taskQueue = new TaskQueuesManager<string>(messageQueue);
        const taskHandler = new TaskHandler<string>({messageQueue, taskQueuesManager: taskQueue, storage: databaseAdapter});

        const executed: string[] = [];
        const executor: ISingleTaskNonParallel<string, "normal-task"> = {
            multiple: false,
            parallel: false,

            onTask: async (task, actions) => {
                executed.push(task.id as string);
                actions.success(task);
            },
        };
        taskQueue.register(queueName, "normal-task", executor);

        const taskId = databaseAdapter.generateId();
        const task = {
            ...makeTask(taskId, 'normal-task'),
            durable: true,
        };

        await taskHandler.addTasks([task]);

        const [beforeConsume] = await databaseAdapter.getTasksByIds([taskId]);
        expect(beforeConsume.status).toBe('dispatched');

        // Consume and execute
        await taskHandler.startConsumingTasks(queueName);
        await new Promise(resolve => setTimeout(resolve, 2000));

        expect(executed).toContain(taskId);

        // After execution, the task should be marked as 'executed' in DB
        const [afterConsume] = await databaseAdapter.getTasksByIds([taskId]);
        expect(afterConsume).toBeDefined();
        expect(afterConsume.status).toBe('executed');

        await messageQueue.shutdown();
    });
});

// ============ Integration: T8 tasks enter retry pipeline ============

describe("T8 integration: failed tasks enter postProcessTasks retry pipeline", () => {
    it("executor crash -> task retried via postProcessTasks", async () => {
        const messageQueue = new InMemoryQueue();
        const databaseAdapter = new InMemoryAdapter();
        const taskQueue = new TaskQueuesManager<string>(messageQueue);
        const taskHandler = new TaskHandler<string>({messageQueue, taskQueuesManager: taskQueue, storage: databaseAdapter}
        );

        // Register crashing executor with retries
        const crashExecutor: ISingleTaskNonParallel<string, "crash-task"> = {
            multiple: false,
            parallel: false,

            retries: 3,
            onTask: async () => {
                throw new Error("Crash!");
            },
        };

        taskQueue.register(queueName, "crash-task", crashExecutor);

        const taskId = databaseAdapter.generateId();
        const task = makeTask(taskId, 'crash-task', {retries: 3});

        await taskHandler.addTasks([{...task, durable: true, retry_after: 10000}]);

        // Start consuming
        await taskHandler.startConsumingTasks(queueName);

        await new Promise(resolve => setTimeout(resolve, 2000));

        const [stored] = await databaseAdapter.getTasksByIds([taskId]);
        expect(stored.status).toBe('scheduled');
        expect(stored.execution_stats?.retry_count).toBeGreaterThan(0);

        await messageQueue.shutdown();
    });
});
