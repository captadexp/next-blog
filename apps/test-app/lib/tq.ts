import {messageQueue} from "./mq";
import {InMemoryAdapter, TaskHandler, TaskQueuesManager} from "@supergrowthai/tq";

export const databaseAdapter = new InMemoryAdapter();

const taskQueuesManager = new TaskQueuesManager(messageQueue);

taskQueuesManager.register("test-queue-tq", "example-task", {
    multiple: false,
    parallel: false,

    onTask: async (task, action) => {
        console.log(JSON.stringify(task));
        action.success(task);
    }
});

export const taskHandler = new TaskHandler({
    messageQueue,
    taskQueuesManager,
    storage: databaseAdapter
});
