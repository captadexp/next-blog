import {acknowledgeAll} from "../core";
import {describe, expect, it, setSystemTime} from "bun:test";
import type {BaseMessage, IQueueLifecycleProvider, QueueInfo, QueueName} from "../core";
import {ImmediateQueue, InMemoryQueue} from "../queues";

declare module "../core/types.js" {
    interface QueueRegistry {
        "test-queue": "test-queue";
    }
}

describe("simple mq test", () => {
    it("awaits a nested immediate delivery inside its parent by default", async () => {
        const queue = new ImmediateQueue<string>();
        const order: string[] = [];
        const now = new Date();
        try {
            queue.register('test-queue');
            await queue.consumeMessagesStream('test-queue', async (_, batch) => {
                const [message] = batch;
                if (message.id === 'parent') {
                    order.push('parent started');
                    await queue.addMessages('test-queue', [{...message, id: 'child'}]);
                    order.push('parent resumed');
                } else {
                    order.push('child handled');
                }
                return acknowledgeAll(batch);
            });
            await queue.addMessages('test-queue', [{
                id: 'parent', type: 'test-message', payload: {message: 'parent'}, queue_id: 'test-queue',
                created_at: now, updated_at: now, execute_at: now, status: 'scheduled'
            }]);
            expect(order).toEqual(['parent started', 'child handled', 'parent resumed']);
        } finally {
            await queue.shutdown();
        }
    });
    it("retains an unresolved delivery and respects its retry time across drains", async () => {
        const queue = new InMemoryQueue('manual');
        const now = new Date('2026-01-01T00:00:00Z');
        const attempts: string[] = [];
        setSystemTime(now);
        try {
            queue.register('test-queue');
            await queue.addMessages('test-queue', [{
                id: 'retry', type: 'test-message', payload: {message: 'retry'}, queue_id: 'test-queue',
                created_at: now, updated_at: now, execute_at: now, status: 'scheduled'
            }]);
            await expect(queue.drainTasks()).rejects.toThrow('No consumer');
            await queue.consumeMessagesStream('test-queue', async (_, batch) => {
                const id = batch[0].delivery_id;
                if (id === undefined) throw new Error('Missing delivery ID');
                attempts.push(id);
                return attempts.length === 1 ? {acknowledged: [], retry: [id]} : acknowledgeAll(batch);
            });
            await expect(queue.drainTasks()).rejects.toThrow('Unacknowledged');
            const [originalDelivery] = attempts;
            await queue.drainTasks();
            expect(attempts).toEqual([originalDelivery]);
            setSystemTime(new Date(now.getTime() + 1000));
            await queue.drainTasks();
            expect(attempts).toEqual([originalDelivery, originalDelivery]);
        } finally {
            setSystemTime();
            await queue.shutdown();
        }
    });
    it("should produce and consume messages", async () => {
        // Setup
        const queue = new InMemoryQueue('manual');
        const queueName: QueueName = "test-queue";

        // Register the queue
        queue.register(queueName);

        // Track consumed messages
        const consumedMessages: BaseMessage<string>[] = [];
        let processorCalled = false;

        // Start consuming messages
        await queue.consumeMessagesStream(queueName, async (id, messages) => {
            processorCalled = true;
            consumedMessages.push(...messages);
            // No result needed - MQ just delivers messages
            return acknowledgeAll(messages);
        });

        // Create test messages
        const testMessages: BaseMessage<string>[] = [
            {
                id: "message1",
                type: "test-message",
                payload: {message: "Hello World 1"},
                execute_at: new Date(),
                status: "scheduled",
                retries: 0,
                created_at: new Date(),
                updated_at: new Date(),
                queue_id: queueName
            },
            {
                id: "message2",
                type: "test-message",
                payload: {message: "Hello World 2"},
                execute_at: new Date(),
                status: "scheduled",
                retries: 0,
                created_at: new Date(),
                updated_at: new Date(),
                queue_id: queueName
            }
        ];

        // Add messages to the queue
        await queue.addMessages(queueName, testMessages);

        await queue.drainTasks();

        // Verify the processor was called
        expect(processorCalled).toBe(true);

        // Verify messages were consumed
        expect(consumedMessages.length).toBe(2);
        expect(consumedMessages[0].payload).toEqual({message: "Hello World 1"});
        expect(consumedMessages[1].payload).toEqual({message: "Hello World 2"});

        // Cleanup
        await queue.shutdown();

        console.log("✅ Test passed: Successfully produced and consumed messages");
    });

    it("should trigger lifecycle callbacks", async () => {
        // Setup
        const queue = new InMemoryQueue();
        const queueName: QueueName = "test-queue";

        // Track lifecycle events
        const events: string[] = [];

        // Create lifecycle provider
        const lifecycleProvider: IQueueLifecycleProvider = {
            onMessagePublished(info: QueueInfo & { message_type: string; message_id?: string }) {
                events.push(`published:${info.message_id}`);
            },
            onMessageConsumed(info: QueueInfo & { message_type: string; message_id?: string; age_ms: number }) {
                events.push(`consumed:${info.message_id}`);
            },
            onConsumerConnected(info: { consumer_id: string; consumer_type: 'worker' | 'shard'; queue_id: string }) {
                events.push(`connected:${info.consumer_id}`);
            },
            onConsumerDisconnected(info: {
                consumer_id: string;
                consumer_type: 'worker' | 'shard';
                queue_id: string;
                reason: string
            }) {
                events.push(`disconnected:${info.consumer_id}:${info.reason}`);
            }
        };

        // Set lifecycle config
        queue.setLifecycleConfig({
            lifecycleProvider,
            mode: 'sync'
        });

        // Register the queue
        queue.register(queueName);

        // Start consuming
        const abortController = new AbortController();
        await queue.consumeMessagesStream(queueName, async (id, messages) => {
            // Process messages
            return acknowledgeAll(messages);
        }, abortController.signal);

        // Add messages (should trigger onMessagePublished)
        const testMessages: BaseMessage<string>[] = [
            {
                id: "lifecycle-msg-1",
                type: "test-message",
                payload: {message: "Lifecycle test"},
                execute_at: new Date(),
                status: "scheduled",
                retries: 0,
                created_at: new Date(),
                updated_at: new Date(),
                queue_id: queueName
            }
        ];

        await queue.addMessages(queueName, testMessages);

        // Wait for processing
        await new Promise(resolve => setTimeout(resolve, 1500));

        // Abort to trigger disconnected
        abortController.abort();

        // Wait for cleanup
        await new Promise(resolve => setTimeout(resolve, 100));

        // Verify events
        expect(events.some(e => e.startsWith('connected:'))).toBe(true);
        expect(events.some(e => e.startsWith('published:'))).toBe(true);
        expect(events.some(e => e.startsWith('consumed:'))).toBe(true);
        expect(events.some(e => e.startsWith('disconnected:'))).toBe(true);

        // Cleanup
        await queue.shutdown();

        console.log("✅ Test passed: Lifecycle callbacks triggered correctly");
        console.log("  Events:", events);
    });
})
