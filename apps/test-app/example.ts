import {acknowledgeAll, type BaseMessage} from "@supergrowthai/mq";
import {messageQueue} from './lib/mq.js';
import {databaseAdapter, taskHandler} from "./lib/tq.js";

async function runExample() {
    await taskHandler.start();
    console.log('🚀 Starting memory-based TQ/MQ example...');

    // Add a simple message to the queue
    await messageQueue.addMessages("test-queue-mq", [
        {
            id: "msg-1",
            type: "example-task",
            payload: {message: "Hello from memory queue!"},
            execute_at: new Date(),
            status: 'scheduled',
            retries: 0,
            created_at: new Date(),
            updated_at: new Date(),
            queue_id: "test-queue-mq",
            processing_started_at: new Date()
        }
    ]);

    await messageQueue.consumeMessagesBatch("test-queue-mq", async (queueName: string, messages: BaseMessage<string>[]) => {
        console.log(`📨 Processing ${messages.length} messages from ${queueName}:`);
        for (const msg of messages) {
            console.log(`  - Message ID: ${msg.id}, Payload:`, msg.payload);
        }
        return acknowledgeAll(messages);
    });

    // Add a cron task using the cron adapter
    await taskHandler.addTasks([{
        id: "cron-1",
        type: "example-task",
        payload: {action: "cleanup"},
        execute_at: new Date(Date.now() + 5_000),
        status: 'scheduled',
        retries: 1,
        created_at: new Date(),
        updated_at: new Date(),
        queue_id: "test-queue-tq",
        processing_started_at: new Date()
    }]);

    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
        const [task] = await databaseAdapter.getTasksByIds(['cron-1']);
        if (task.status === 'executed') {
            console.log('✅ Example completed successfully!');
            return;
        }
        if (task.status === 'quarantined') throw new Error('Scheduled task was quarantined');
        await Bun.sleep(100);
    }
    throw new Error('Scheduled task did not finish');
}

// Run the example
runExample()
    .finally(() => taskHandler.shutdown())
    .catch(error => {
        console.error(error);
        process.exitCode = 1;
    });
