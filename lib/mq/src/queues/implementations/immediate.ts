import {acknowledgedIds} from "../../core";
import {AsyncLocalStorage} from "node:async_hooks";
import {
    BaseMessage,
    getEnvironmentQueueName,
    IMessageQueue,
    IQueueLifecycleProvider,
    MessageConsumer,
    QueueLifecycleConfig,
    QueueName
} from "../../core";
import {Logger, LogLevel} from "@supergrowthai/utils";

const logger = new Logger('ImmediateQueue', LogLevel.INFO);

/**
 * Immediate/synchronous message queue implementation.
 *
 * @description Processes messages immediately when added, without polling.
 * Messages are processed synchronously in the addMessages call.
 *
 * @use-case Development, testing, and scenarios requiring immediate processing
 * @multi-instance NOT SAFE - processors stored in process memory
 * @persistence None - messages processed immediately, never stored
 * @requires No external dependencies
 *
 * @important A processor MUST be registered via consumeMessagesStream BEFORE
 * calling addMessages, otherwise an error will be thrown.
 *
 */
export class ImmediateQueue<ID> implements IMessageQueue<ID> {
    readonly awaitsConsumer = true;
    private readonly publication = new AsyncLocalStorage<{pending: (() => Promise<void>)[]; open: boolean}>();
    private isRunning: boolean = false;
    private readonly processors = new Map<QueueName, {processor: MessageConsumer<ID>; nestedPublication?: 'deferred'}>();
    private registeredQueues: Set<QueueName> = new Set();
    private lifecycleProvider?: IQueueLifecycleProvider;
    private lifecycleMode: 'sync' | 'async' = 'async';
    private readonly active = new Set<Promise<unknown>>();
    private consumerId: string;

    constructor(private readonly maxBatchesPerPublication = 10000) {
        if (!Number.isSafeInteger(maxBatchesPerPublication) || maxBatchesPerPublication < 1) throw new RangeError('Invalid immediate publication limit');
        this.isRunning = true;
        this.consumerId = `immediate-${process.pid}-${Date.now()}`;
    }

    /**
     * Set lifecycle configuration for queue events
     */
    setLifecycleConfig(config: QueueLifecycleConfig): void {
        this.lifecycleProvider = config.lifecycleProvider;
        this.lifecycleMode = config.mode || 'async';
    }

    /**
     * Adds and immediately processes messages
     * @param queueId - The identifier for the queue
     * @param messages - Array of messages to add and process immediately
     */
    async addMessages(queueId: QueueName, messages: BaseMessage<ID>[]): Promise<void> {
        queueId = getEnvironmentQueueName(queueId);
        if (!messages.length) return;

        if (!this.registeredQueues.has(queueId)) {
            throw new Error(`Queue ${queueId} is not registered`);
        }

        // Emit onMessagePublished for each message
        if (this.lifecycleProvider?.onMessagePublished) {
            for (const msg of messages) {
                this.emitLifecycleEvent(
                    this.lifecycleProvider.onMessagePublished,
                    {
                        queue_id: queueId,
                        provider: 'immediate' as const,
                        message_type: msg.type,
                        message_id: msg.id as string | undefined
                    }
                );
            }
        }

        // Warn about deferred tasks — ImmediateQueue processes everything synchronously
        const deferredCount = messages.filter(m => m.execute_at && m.execute_at > new Date()).length;
        if (deferredCount > 0) {
            logger.warn(`[ImmediateQueue] ${deferredCount} message(s) have future execute_at but will be processed immediately. Use InMemoryQueue for testing deferred or retry-with-backoff scenarios.`);
        }

        logger.info(`Added ${messages.length} messages to immediate queue ${queueId}`);

        const registration = this.processors.get(queueId);
        if (registration) {
            const {processor, nestedPublication} = registration;
            if (nestedPublication !== 'deferred') {
                await this.consumeMessagesBatch(queueId, processor, messages.length, messages);
                return;
            }
            const deliver = () => {
                if (!this.isRunning) throw new Error('Immediate queue stopped before delivery');
                return this.consumeMessagesBatch(queueId, processor, messages.length, messages);
            };
            const parent = this.publication.getStore();
            if (parent?.open) {
                if (parent.pending.length >= this.maxBatchesPerPublication) throw new Error('Immediate publication batch limit exceeded');
                parent.pending.push(deliver);
                return;
            }
            const publication = {pending: [deliver], open: true};
            const work = this.publication.run(publication, async () => {
                const errors: unknown[] = [];
                try {
                    for (const batch of publication.pending) {
                        try { await batch(); } catch (error) { errors.push(error); }
                    }
                } finally {
                    publication.open = false;
                    publication.pending.length = 0;
                }
                if (errors.length === 1) throw errors[0];
                if (errors.length) throw new AggregateError(errors, 'Immediate publication failed');
            });
            this.active.add(work);
            try { await work; } finally { this.active.delete(work); }
        } else {
            throw new Error(
                `No processor registered for queue ${queueId}. ` +
                `In ImmediateQueue, you must call consumeMessagesStream() before addMessages().`
            );
        }
    }

    name(): string {
        return "immediate";
    }

    async waitForIdle(): Promise<void> {
        const errors = new Set<unknown>();
        while (this.active.size) {
            for (const result of await Promise.allSettled([...this.active])) {
                if (result.status === 'rejected') errors.add(result.reason);
            }
        }
        if (errors.size) throw new AggregateError(errors, 'Immediate delivery failed');
    }

    /**
     * Registers a processor for the queue
     * @param queueId - The identifier for the queue
     * @param processor - Function to process the messages
     * @param signal - Optional AbortSignal to stop consumption
     */
    async consumeMessagesStream(queueId: QueueName, processor: MessageConsumer<ID>, signal?: AbortSignal,
                                _batchSize?: number, nestedPublication?: 'deferred'): Promise<void> {
        queueId = getEnvironmentQueueName(queueId);

        if (!this.isRunning || signal?.aborted) {
            logger.warn(`Cannot register processor for queue ${queueId}: queue is shutting down or aborted`);
            return;
        }

        if (!this.registeredQueues.has(queueId)) {
            throw new Error(`Queue ${queueId} is not registered`);
        }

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

        // Store the processor for this queue
        this.processors.set(queueId, {processor, nestedPublication});
        logger.info(`Registered processor for immediate queue ${queueId}`);

        // Clean up on abort
        if (signal) {
            signal.addEventListener('abort', () => {
                this.processors.delete(queueId);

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

        return;
    }

    /**
     * Process a batch of messages immediately
     * @param queueId The queue identifier
     * @param processor Function to process tasks
     * @param limit Maximum number of messages to process
     * @param messagesOverride Optional messages to process instead of fetching from storage
     */
    async consumeMessagesBatch(
        queueId: QueueName,
        processor: MessageConsumer<ID>,
        limit: number = 10,
        messagesOverride?: BaseMessage<ID>[]
    ): Promise<void> {
        const operation = this.deliver(queueId, processor, limit, messagesOverride);
        this.active.add(operation);
        try { return await operation; }
        finally { this.active.delete(operation); }
    }

    private async deliver(
        queueId: QueueName,
        processor: MessageConsumer<ID>,
        limit: number = 10,
        messagesOverride?: BaseMessage<ID>[]
    ): Promise<void> {
        queueId = getEnvironmentQueueName(queueId);
        if (!this.isRunning) return;

        if (!this.registeredQueues.has(queueId)) {
            throw new Error(`Queue ${queueId} is not registered`);
        }

        try {
            const messages = messagesOverride || [];
            if (messages.length === 0) return;

            // Emit onMessageConsumed for each message
            if (this.lifecycleProvider?.onMessageConsumed) {
                const now = Date.now();
                for (const msg of messages) {
                    const age = now - (msg.created_at?.getTime() || now);
                    this.emitLifecycleEvent(
                        this.lifecycleProvider.onMessageConsumed,
                        {
                            queue_id: queueId,
                            provider: 'immediate' as const,
                            message_type: msg.type,
                            message_id: msg.id as string | undefined,
                            age_ms: age
                        }
                    );
                }
            }

            const batch = messages.map(m => ({...m, delivery_id: crypto.randomUUID()}));
            const result = await processor(`immediate:${queueId}`, batch);
            const ack = acknowledgedIds(result);
            if (batch.some(m => !ack.has(m.delivery_id))) throw new Error('Unresolved immediate delivery');

            logger.info(`Processed ${messages.length} messages from immediate queue ${queueId}`);
            return;
        } catch (error) {
            logger.error(`Error processing messages from immediate queue ${queueId}:`, error);
            throw error;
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
     * Stops accepting and processing tasks
     */
    async shutdown(): Promise<void> {
        this.isRunning = false;
        await Promise.allSettled([...this.active]);
        this.isRunning = false;
        this.processors.clear();
        logger.info('Immediate queue shut down');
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
