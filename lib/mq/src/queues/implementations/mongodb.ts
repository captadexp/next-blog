import {deliveryUntil, processClaimed} from './delivery-lease';
import type {
    BaseMessage,
    IMessageQueue,
    IQueueLifecycleProvider,
    MessageConsumer,
    QueueLifecycleConfig
} from "../../core";
import {getEnvironmentQueueName, QueueName} from "../../core";
import {Logger, LogLevel} from "@supergrowthai/utils";
import {ObjectId} from "bson";
import {Collection} from "mongodb";

const logger = new Logger('MongoDBQueue', LogLevel.INFO);


/**
 * MongoDB-backed message queue implementation.
 *
 * @description Persists messages to MongoDB collection with status tracking.
 *
 * @persistence Full - messages stored in MongoDB until processed/expired
 * @requires MongoDB connection via abstract `collection` getter
 *
 * @features
 * - execute_at scheduling: messages only consumed when execute_at <= now
 * - expires_at expiration: messages marked 'expired' if past expiry
 *
 * @example
 * ```typescript
 * class MyMongoQueue extends MongoDBQueue {
 *   get collection() { return db.collection('messages'); }
 * }
 * ```
 */
export abstract class MongoDBQueue implements IMessageQueue<ObjectId> {
    private isRunning: boolean = false;
    private processingIntervals: Map<QueueName, NodeJS.Timeout> = new Map();
    private registeredQueues: Set<QueueName> = new Set();
    private lifecycleProvider?: IQueueLifecycleProvider;
    private lifecycleMode: 'sync' | 'async' = 'async';
    private readonly active = new Set<Promise<unknown>>();
    private consumerId: string;

    protected constructor() {
        this.consumerId = `mongodb-${process.pid}-${Date.now()}`;
        logger.warn(
            `MongoDBQueue: the MQ collection must be ` +
            `separate from the Task DB collection to avoid duplicate _id conflicts.`
        );
    }

    /**
     * Set lifecycle configuration for queue events
     */
    setLifecycleConfig(config: QueueLifecycleConfig): void {
        this.lifecycleProvider = config.lifecycleProvider;
        this.lifecycleMode = config.mode || 'async';
    }

    async addMessages(queueId: QueueName, messages: BaseMessage<ObjectId>[]): Promise<void> {
        queueId = getEnvironmentQueueName(queueId);

        if (!messages.length) return;

        if (!this.registeredQueues.has(queueId)) {
            throw new Error(`Queue ${queueId} is not registered`);
        }

        const collection = await this.collection;

        try {
            const messagesToInsert = messages
                .map(message => {
                    const messageData = message;
                    return {
                        ...messageData,
                        queue_id: queueId,
                        _id: new ObjectId(), status: 'scheduled' as const, delivery_id: crypto.randomUUID(), delivery_attempt: 0,
                        created_at: message.created_at
                    };
                });

            await collection.insertMany(messagesToInsert);

            // Emit onMessagePublished for each message
            if (this.lifecycleProvider?.onMessagePublished) {
                for (const msg of messages) {
                    this.emitLifecycleEvent(
                        this.lifecycleProvider.onMessagePublished,
                        {
                            queue_id: queueId,
                            provider: 'mongodb' as const,
                            message_type: msg.type,
                            message_id: msg.id?.toString()
                        }
                    );
                }
            }

            logger.info(`Added ${messages.length} messages to MongoDB queue ${queueId}`);
        } catch (error) {
            logger.error(`Error adding messages to MongoDB queue ${queueId}:`, error);
            throw error;
        }
    }

    abstract get collection(): Promise<Collection<BaseMessage<ObjectId> & { _id?: ObjectId }>>;

    register(queueId: QueueName): void {
        const normalizedQueueId = getEnvironmentQueueName(queueId);
        this.registeredQueues.add(normalizedQueueId);
        logger.info(`Registered queue ${normalizedQueueId}`);
    }

    name(): string {
        return "mongodb";
    }

    async consumeMessagesStream(queueId: QueueName, processor: MessageConsumer<ObjectId>, signal?: AbortSignal, batchSize?: number): Promise<void> {
        queueId = getEnvironmentQueueName(queueId);

        if (signal?.aborted) {
            return;
        }

        if (!this.registeredQueues.has(queueId)) {
            throw new Error(`Queue ${queueId} is not registered`);
        }

        this.isRunning = true;

        if (!this.processingIntervals.has(queueId)) {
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

            const interval = setInterval(async () => {
                if (this.isRunning && (!signal || !signal.aborted)) {
                    await this.consumeMessagesBatch(queueId, processor, batchSize).catch(error => logger.error("Delivery failed", error));
                }
            }, 5000);

            this.processingIntervals.set(queueId, interval);

            // Clean up on abort
            if (signal) {
                signal.addEventListener('abort', () => {
                    clearInterval(interval);
                    this.processingIntervals.delete(queueId);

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

        logger.info(`Started consuming from MongoDB queue ${queueId}`);
        await this.consumeMessagesBatch(queueId, processor, batchSize);

        return
    }

    async consumeMessagesBatch(
        queueId: QueueName,
        processor: MessageConsumer<ObjectId>,
        limit: number = 10
    ): Promise<void> {
        const operation = this.deliver(queueId, processor, limit);
        this.active.add(operation);
        try { return await operation; }
        finally { this.active.delete(operation); }
    }

    private async deliver(
        queueId: QueueName,
        processor: MessageConsumer<ObjectId>,
        limit: number = 10
    ): Promise<void> {
        queueId = getEnvironmentQueueName(queueId);

        if (!this.isRunning) return;

        if (!this.registeredQueues.has(queueId)) {
            throw new Error(`Queue ${queueId} is not registered`);
        }

        const now = new Date();
        const token = crypto.randomUUID();
        const collection = await this.collection;
        const ready = {queue_id: queueId, $or: [
            {status: 'scheduled' as const, execute_at: {$lte: now}},
            {status: 'processing' as const, delivery_until: {$lte: now}}
        ]};
        await collection.updateMany({...ready, expires_at: {$lte: now}}, {$set: {status: 'expired'}});
        const order = {execute_at: 1, _id: 1} as const;
        const ids = await collection.find(ready, {projection: {_id: 1}}).sort(order).limit(limit).toArray();
        if (!ids.length) return;
        await collection.updateMany({...ready, _id: {$in: ids.map(row => row._id)}},
            {$set: {status: 'processing', delivery_token: token, delivery_until: deliveryUntil()}, $inc: {delivery_attempt: 1}});
        const owner = {queue_id: queueId, status: 'processing' as const, delivery_token: token};
        const rows = await collection.find(owner).sort(order).toArray();
        const update = async (ids: ObjectId[], patch: Partial<BaseMessage<ObjectId>>) =>
            (await collection.updateMany({...owner, delivery_until: {$gt: new Date()}, _id: {$in: ids}}, {$set: patch})).matchedCount;
        if (!rows.length) return;
        const messages = rows.map(({_id, delivery_token, delivery_until, ...m}) =>
            ({...m, delivery_id: m.delivery_id ?? String(_id), status: 'scheduled' as const}));
        for (const message of messages) this.emitLifecycleEvent(this.lifecycleProvider?.onMessageConsumed, {
            queue_id: queueId, provider: 'mongodb' as const, message_type: message.type,
            message_id: message.id?.toString(), age_ms: Date.now() - message.created_at.getTime()
        });
        await processClaimed(`mongodb:${queueId}`, messages, rows.map(row => row._id), processor, update);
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

    async shutdown(): Promise<void> {
        this.isRunning = false;
        await Promise.allSettled([...this.active]);

        for (const [queueId, interval] of this.processingIntervals.entries()) {
            clearInterval(interval);
            this.processingIntervals.delete(queueId);
        }

        logger.info('MongoDB queue shut down');
    }
}
