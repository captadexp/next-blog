import {acknowledgedIds} from "../../core";
import type {
    BaseMessage,
    IMessageQueue,
    IQueueLifecycleProvider,
    MessageConsumer,
    QueueLifecycleConfig,
    QueueName
} from "../../core";
import {getEnvironmentQueueName} from "../../core";
import {Logger, LogLevel} from "@supergrowthai/utils";

const logger = new Logger('InMemoryQueue', LogLevel.INFO);

function isReady(message: BaseMessage<string>, now: Date): boolean {
    return message.status === 'scheduled' && message.execute_at <= now &&
        (!message.expires_at || message.expires_at > now);
}

/**
 * In-memory message queue implementation.
 *
 * @description Stores messages in process memory. Suitable for development,
 * testing, and single-process applications where persistence is not required.
 *
 * @use-case Development and testing only
 * @multi-instance NOT SAFE - messages stored in process memory, not shared between instances
 * @persistence None - all messages lost on process restart
 * @requires No external dependencies
 *
 * @example
 * ```typescript
 * const queue = new InMemoryQueue();
 * queue.register('my-queue');
 * await queue.addMessages('my-queue', [message]);
 * ```
 */
export class InMemoryQueue implements IMessageQueue<string> {
    private readonly queues = new Map<QueueName, (BaseMessage<string> & {delivery_id: string})[]>();
    private isRunning: boolean = false;
    private processingIntervals: Map<QueueName, NodeJS.Timeout> = new Map();
    private registeredQueues: Set<QueueName> = new Set();
    private lifecycleProvider?: IQueueLifecycleProvider;
    private lifecycleMode: 'sync' | 'async' = 'async';
    private readonly active = new Set<Promise<unknown>>();
    private readonly manualConsumers = new Map<QueueName, {processor: MessageConsumer<string>; batchSize?: number}>();
    private draining?: {maxBatches?: number; done: Promise<number>};
    private consumerId: string;

    constructor(private readonly mode: 'poll' | 'manual' = 'poll') {
        this.consumerId = `memory-${process.pid}-${Date.now()}`;
    }

    /**
     * Set lifecycle configuration for queue events
     */
    setLifecycleConfig(config: QueueLifecycleConfig): void {
        this.lifecycleProvider = config.lifecycleProvider;
        this.lifecycleMode = config.mode || 'async';
    }

    /**
     * Adds messages to the in-memory queue
     * @param queueId - The identifier for the queue
     * @param messages - Array of messages to add to the queue
     */
    async addMessages(queueId: QueueName, messages: BaseMessage<string>[]): Promise<void> {
        queueId = getEnvironmentQueueName(queueId);
        if (!messages.length) {
            return;
        }

        if (!this.registeredQueues.has(queueId)) {
            throw new Error(`Queue ${queueId} is not registered`);
        }

        if (!this.queues.has(queueId)) {
            this.queues.set(queueId, []);
        }

        const queue = this.queues.get(queueId)!;
        for (const message of messages) queue.push({...message, delivery_id: crypto.randomUUID()});

        // Emit onMessagePublished for each message
        if (this.lifecycleProvider?.onMessagePublished) {
            for (const msg of messages) {
                this.emitLifecycleEvent(
                    this.lifecycleProvider.onMessagePublished,
                    {
                        queue_id: queueId,
                        provider: 'memory' as const,
                        message_type: msg.type,
                        message_id: msg.id
                    }
                );
            }
        }

        logger.info(`Added ${messages.length} messages to in-memory queue ${queueId}`);
    }

    /**
     * Returns the name of this queue implementation
     */
    name(): string {
        return "memory";
    }

    /**
     * Consumes messages from the in-memory queue
     * @param queueId - The identifier for the queue
     * @param processor - Function to process the messages
     * @param signal - Optional AbortSignal to stop consumption
     */
    async consumeMessagesStream(
        queueId: QueueName,
        processor: MessageConsumer<string>,
        signal?: AbortSignal, batchSize?: number
    ): Promise<void> {
        queueId = getEnvironmentQueueName(queueId);
        if (signal?.aborted) return;
        this.isRunning = true;

        if (!this.registeredQueues.has(queueId)) {
            throw new Error(`Queue ${queueId} is not registered`);
        }

        // Create the queue if it doesn't exist
        if (!this.queues.has(queueId)) {
            this.queues.set(queueId, []);
        }

        // Set up a polling interval for this queue if not already set
        if (this.processingIntervals.has(queueId) || this.manualConsumers.has(queueId)) {
            logger.warn(`Queue ${queueId} already has a consumer registered. Multiple consumers for the same queue may cause unexpected behavior.`);
        } else {
            // Emit consumer connected
            if (this.lifecycleProvider?.onConsumerConnected) {
                this.emitLifecycleEvent(
                    this.lifecycleProvider.onConsumerConnected,
                    {
                        consumer_id: this.consumerId,
                        consumer_type: 'worker' as const,
                        queue_id: queueId
                    }
                );
            }

            if (this.mode === 'manual') {
                this.manualConsumers.set(queueId, {processor, batchSize});
            } else {
                const interval = setInterval(async () => {
                    if (this.isRunning && (!signal || !signal.aborted)) {
                        await this.consumeMessagesBatch(queueId, processor, batchSize).catch(error => logger.error("Delivery failed", error));
                    }
                }, 1000);
                this.processingIntervals.set(queueId, interval);
            }

            // Clean up on abort
            if (signal) {
                signal.addEventListener('abort', () => {
                    clearInterval(this.processingIntervals.get(queueId));
                    this.processingIntervals.delete(queueId);
                    this.manualConsumers.delete(queueId);

                    // Emit consumer disconnected
                    if (this.lifecycleProvider?.onConsumerDisconnected) {
                        this.emitLifecycleEvent(
                            this.lifecycleProvider.onConsumerDisconnected,
                            {
                                consumer_id: this.consumerId,
                                consumer_type: 'worker' as const,
                                queue_id: queueId,
                                reason: 'shutdown' as const
                            }
                        );
                    }
                });
            }
        }

        logger.info(`Started consuming from in-memory queue ${queueId}`);
        return;
    }

    /**
     * Process a batch of messages from the queue
     * @param queueId The queue to process from
     * @param processor Function to process tasks
     * @param limit Maximum number of messages to process
     * @returns void
     */
    async consumeMessagesBatch(
        queueId: QueueName,
        processor: MessageConsumer<string>,
        limit: number = 10
    ): Promise<void> {
        const operation = this.deliver(queueId, processor, limit);
        this.active.add(operation);
        try { await operation; }
        finally { this.active.delete(operation); }
    }

    get manualDelivery(): boolean {
        return this.mode === 'manual';
    }

    drainTasks(options?: {maxBatches: number}): Promise<number> {
        if (this.mode !== 'manual') throw new Error('drainTasks requires manual consumption');
        const maxBatches = options?.maxBatches;
        if (maxBatches !== undefined && (!Number.isSafeInteger(maxBatches) || maxBatches < 1)) {
            throw new RangeError('maxBatches must be a positive integer');
        }
        if (this.draining && this.draining.maxBatches !== maxBatches) {
            throw new Error('A drain with a different batch limit is already running');
        }
        if (!this.draining) {
            const done = Promise.resolve().then(async () => {
                let batches = 0;
                let delivered: boolean;
                do {
                    delivered = false;
                    for (const [queue, messages] of this.queues) {
                        const consumer = this.manualConsumers.get(queue);
                        if (consumer) {
                            if (!this.isRunning) throw new Error('Queue stopped during drain');
                            if (await this.deliver(queue, consumer.processor, consumer.batchSize)) {
                                delivered = true;
                                batches++;
                                if (batches === maxBatches) return batches;
                            }
                        } else {
                            const now = new Date();
                            if (messages.some(message => isReady(message, now))) throw new Error(`No consumer for ${queue}`);
                        }
                    }
                } while (delivered);
                return batches;
            }).finally(() => { this.draining = undefined; });
            this.draining = {maxBatches, done};
        }
        return this.draining.done;
    }

    private async deliver(
        queueId: QueueName,
        processor: MessageConsumer<string>,
        limit: number = 10
    ): Promise<boolean> {
        queueId = getEnvironmentQueueName(queueId);

        if (!this.registeredQueues.has(queueId)) {
            throw new Error(`Queue ${queueId} is not registered`);
        }

        if (!this.queues.has(queueId)) {
            this.queues.set(queueId, []);
            return false;
        }

        const queue = this.queues.get(queueId)!;
        if (queue.length === 0) return false;

        const now = new Date();

        // Mark expired messages
        for (let i = queue.length - 1; i >= 0; i--) {
            const msg = queue[i];
            if (msg.expires_at && msg.expires_at < now && msg.status === 'scheduled') {
                msg.status = 'expired';
                msg.updated_at = now;
                queue.splice(i, 1); // Remove expired messages from queue
                logger.debug(`Message ${msg.id} expired and removed from queue`);
            }
        }

        // Filter messages that are ready to execute (execute_at <= now)
        const readyMessages = queue.filter(message => isReady(message, now));

        // Take up to limit messages
        const batch = readyMessages.slice(0, limit);

        if (batch.length === 0) return false;

        const taken = new Set(batch);
        this.queues.set(queueId, queue.filter(m => !taken.has(m)));

        // Emit onMessageConsumed for each message
        if (this.lifecycleProvider?.onMessageConsumed) {
            const nowMs = Date.now();
            for (const msg of batch) {
                const age = nowMs - (msg.created_at?.getTime() || nowMs);
                this.emitLifecycleEvent(
                    this.lifecycleProvider.onMessageConsumed,
                    {
                        queue_id: queueId,
                        provider: 'memory' as const,
                        message_type: msg.type,
                        message_id: msg.id,
                        age_ms: age
                    }
                );
            }
        }

        let ack = new Set<string>();
        try {
            const result = await processor(`memory:${queueId}`, batch);
            ack = acknowledgedIds(result);
            if (this.mode === 'manual' && batch.some(message => !ack.has(message.delivery_id))) {
                throw new Error('Unacknowledged in-memory delivery');
            }
            return true;
        } finally {
            for (const message of batch) {
                if (ack.has(message.delivery_id)) continue;
                message.delivery_attempt = (message.delivery_attempt ?? 0) + 1;
                message.execute_at = new Date(Date.now() + 1000);
                this.queues.get(queueId)!.push(message);
            }
        }
    }

    private emitLifecycleEvent<T>(
        callback: ((ctx: T) => void | Promise<void>) | undefined,
        ctx: T
    ): void {
        if (!callback) return;
        try {
            const result = callback(ctx);
            if (result instanceof Promise) {
                result.catch(err => logger.error(`[MQ] Lifecycle callback error: ${err}`));
            }
        } catch (err) {
            logger.error(`[MQ] Lifecycle callback error: ${err}`);
        }
    }

    /**
     * Stops consuming messages and cleans up resources
     */
    async shutdown(): Promise<void> {
        this.isRunning = false;
        await Promise.allSettled([...this.active]);
        if (this.draining) await Promise.allSettled([this.draining.done]);
        this.manualConsumers.clear();

        for (const [queueId, interval] of this.processingIntervals.entries()) {
            clearInterval(interval);
            this.processingIntervals.delete(queueId);
        }

        logger.info('In-memory queue shut down');
    }

    /**
     * Registers a queue with the message queue
     * @param queueId The queue to register
     */
    register(queueId: QueueName): void {
        const normalizedQueueId = getEnvironmentQueueName(queueId);
        this.registeredQueues.add(normalizedQueueId);
        logger.info(`Registered queue ${normalizedQueueId}`);
    }
}
