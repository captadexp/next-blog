import {deliveryUntil, processClaimed} from './delivery-lease';
import {
    BaseMessage,
    getEnvironmentQueueName,
    IMessageQueue,
    IQueueLifecycleProvider,
    MessageConsumer,
    QueueLifecycleConfig,
    QueueName
} from "../../core/index.js";
import {Logger, LogLevel} from "@supergrowthai/utils";
import {PrismaClient} from "@prisma/client/extension";

const logger = new Logger('PrismaQueue', LogLevel.INFO);


// ---- Type utilities ----

/** A Prisma client that is guaranteed to have model delegate K. */
export type ClientWithModel<K extends keyof PrismaClient> =
    Pick<PrismaClient, K>;

/** Extract the entity (row) type from a model delegate. */
type EntityOf<D> =
    D extends { findUnique(args: any): Promise<infer U | null> } ? U :
        D extends { findFirst(args: any): Promise<infer U | null> } ? U :
            D extends { findMany(args?: any): Promise<(infer U)[]> } ? U :
                never;

/** Compile-time guard: model’s entity must be compatible with the shape you require. */
type EnsureModelShape<Delegate, Needed> =
    EntityOf<Delegate> extends Needed ? unknown : never;

// ---- Queue ----

/**
 * Prisma-backed message queue implementation.
 *
 * @description Persists messages to any Prisma model with status tracking.
 *
 * @persistence Full - messages stored in database until processed/expired
 * @requires Prisma client with a model matching BaseMessage structure
 *
 * @features
 * - execute_at scheduling: messages only consumed when execute_at <= now
 * - expires_at expiration: messages marked 'expired' if past expiry
 *
 * @typeParam TId - The ID type (string, number, etc.)
 * @typeParam K - The Prisma model key (e.g. 'messageQueue')
 * @typeParam Msg - The message type extending BaseMessage<TId>
 *
 * @example
 * ```typescript
 * const queue = new PrismaQueue({
 *   prismaClient: prisma,
 *   messageModel: 'messageQueue',
 * });
 * ```
 */
export class PrismaQueue<
    TId = any,
    K extends keyof PrismaClient = never,
    Msg extends BaseMessage<TId> = BaseMessage<TId>
> implements IMessageQueue<TId> {

    private isRunning = false;
    private processingIntervals = new Map<QueueName, NodeJS.Timeout>();
    private registeredQueues = new Set<QueueName>();
    private lifecycleProvider?: IQueueLifecycleProvider;
    private lifecycleMode: 'sync' | 'async' = 'async';
    private readonly active = new Set<Promise<unknown>>();
    private consumerId: string;

    constructor(private config: {
        prismaClient: ClientWithModel<K>;
        messageModel: K;
        /**
         * Phantom type param that enforces:
         *  - client has model K
         *  - entity type of client[K] extends Msg (which extends BaseMessage<TId>)
         * Do not pass at runtime.
         */
        _shapeCheck?: EnsureModelShape<PrismaClient[K], Msg> & (Msg extends BaseMessage<TId> & {
            delivery_id?: string,
            id: TId
        } ? unknown : never);
    }) {
        this.consumerId = `prisma-${process.pid}-${Date.now()}`;
    }

    /**
     * Set lifecycle configuration for queue events
     */
    setLifecycleConfig(config: QueueLifecycleConfig): void {
        this.lifecycleProvider = config.lifecycleProvider;
        this.lifecycleMode = config.mode || 'async';
    }

    async addMessages(queueId: QueueName, messages: Msg[]): Promise<void> {
        queueId = getEnvironmentQueueName(queueId);
        if (!messages.length) return;

        if (!this.registeredQueues.has(queueId)) {
            throw new Error(`Queue ${queueId} is not registered`);
        }

        try {
            await this.delegate.createMany({
                data: messages.map(message => ({
                    ...message,
                    delivery_id: crypto.randomUUID(), delivery_attempt: 0,
                    queue_id: queueId,
                    created_at: message.created_at,
                    status: 'scheduled'
                })),

            });

            // Emit onMessagePublished for each message
            if (this.lifecycleProvider?.onMessagePublished) {
                for (const msg of messages) {
                    this.emitLifecycleEvent(
                        this.lifecycleProvider.onMessagePublished,
                        {
                            queue_id: queueId,
                            provider: 'prisma' as const,
                            message_type: msg.type,
                            message_id: String(msg.id)
                        }
                    );
                }
            }

            logger.info(`Added ${messages.length} messages to Prisma queue ${queueId}`);
        } catch (error) {
            logger.error(`Error adding messages to Prisma queue ${queueId}:`, error);
            throw error;
        }
    }

    get prismaClient(): PrismaClient {
        // runtime cast remains fine; compile-time access goes through `delegate`
        return this.config.prismaClient as unknown as PrismaClient;
    }

    /** String name if you need it for logs */
    get messageTableName(): string {
        return String(this.config.messageModel);
    }

    private get delegate(): PrismaClient[K] {
        return this.config.prismaClient[this.config.messageModel];
    }

    name(): string {
        return "prisma";
    }

    register(queueId: QueueName): void {
        const normalizedQueueId = getEnvironmentQueueName(queueId);
        this.registeredQueues.add(normalizedQueueId);
        logger.info(`Registered queue ${normalizedQueueId}`);
    }

    async consumeMessagesStream(
        queueId: QueueName,
        processor: MessageConsumer<TId>,
        signal?: AbortSignal, batchSize?: number
    ): Promise<void> {
        queueId = getEnvironmentQueueName(queueId);
        if (signal?.aborted) return;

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

        logger.info(`Started consuming from Prisma queue ${queueId}`);
        await this.consumeMessagesBatch(queueId, processor, batchSize);

        return;
    }

    async consumeMessagesBatch(
        queueId: QueueName,
        processor: MessageConsumer<TId>,
        limit: number = 10
    ): Promise<void> {
        const operation = this.deliver(queueId, processor, limit);
        this.active.add(operation);
        try { return await operation; }
        finally { this.active.delete(operation); }
    }

    private async deliver(
        queueId: QueueName,
        processor: MessageConsumer<TId>,
        limit: number = 10
    ): Promise<void> {
        queueId = getEnvironmentQueueName(queueId);
        if (!this.isRunning) return;

        if (!this.registeredQueues.has(queueId)) {
            throw new Error(`Queue ${queueId} is not registered`);
        }

        const now = new Date();
        const token = crypto.randomUUID();
        const ready = {queue_id: queueId, OR: [
            {status: 'scheduled', execute_at: {lte: now}},
            {status: 'processing', delivery_until: {lte: now}}
        ]};
        await this.delegate.updateMany({where: {...ready, expires_at: {lte: now}}, data: {status: 'expired'}});
        const orderBy = [{created_at: 'asc'}, {delivery_id: 'asc'}] as const;
        const ids = await this.delegate.findMany({where: ready, select: {delivery_id: true}, orderBy, take: limit});
        if (!ids.length) return;
        await this.delegate.updateMany({where: {...ready, delivery_id: {in: ids.map((row: {delivery_id: string}) => row.delivery_id)}},
            data: {status: 'processing', delivery_token: token, delivery_until: deliveryUntil(), delivery_attempt: {increment: 1}}});
        const owner = {queue_id: queueId, status: 'processing', delivery_token: token};
        const rows = await this.delegate.findMany({where: owner, orderBy}) as (Msg & {delivery_id: string})[];
        const update = async (ids: string[], patch: Partial<BaseMessage<TId>>) =>
            (await this.delegate.updateMany({where: {...owner, delivery_until: {gt: new Date()}, delivery_id: {in: ids}}, data: patch})).count;
        if (!rows.length) return;
        const messages = rows.map(({delivery_token, delivery_until, ...m}) =>
            ({...m, status: 'scheduled' as const}));
        for (const message of messages) this.emitLifecycleEvent(this.lifecycleProvider?.onMessageConsumed, {
            queue_id: queueId, provider: 'prisma' as const, message_type: message.type,
            message_id: message.id?.toString(), age_ms: Date.now() - message.created_at.getTime()
        });
        await processClaimed(`prisma:${queueId}`, messages, rows.map(row => row.delivery_id), processor, update);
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

        logger.info('Prisma queue shut down');
    }

}
