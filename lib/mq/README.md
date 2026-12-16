# @supergrowthai/mq

## Version 2

Each transport assigns a delivery identity independent of the business task ID. Return an explicit outcome from every processor. Acknowledge only after the work or its retry record is durable.

```ts
import {acknowledgeAll} from '@supergrowthai/mq'

queue.register('events')
await queue.consumeMessagesStream('events', async (consumer, messages, signal) => {
    await ingest(messages, signal)
    return acknowledgeAll(messages)
})
```

For partial results return `{acknowledged, retry}` with arrays of delivery IDs. Retry takes precedence for conflicting results. Missing acknowledgements remain unresolved. MongoDB and Prisma condition updates on the delivery token and live lease. InMemoryQueue requeues unresolved messages. ImmediateQueue rejects unresolved sends.

Kinesis advances only through the contiguous resolved prefix. Supply `quarantineMalformed` to persist undecodable records by ID before advancing. Without successful persistence the record blocks checkpoint progress. Set `partition_key` or `defaultPartitionKey` for ordering. Otherwise routing uses message identity or a generated UUID.

Kinesis checks ownership before delivery and checkpointing. Loss of the shard signals cancellation to the processor. Pass the signal through to downstream operations. Batch reads take a shard lease without advertising a streaming worker. The optional `processorTimeoutMs` sets a deadline for a whole streaming batch. Leave it unset when TQ owns the execution deadlines.

See the [v2 rollout guide](../../docs/rfc-006-tq-mq-v2/README.md).

## Kinesis resharding and shutdown

Set the optional `minReadIntervalMs` on `KinesisQueue` or `KinesisShardRebalancer` to space logical `GetRecords` calls for each stream/shard. The first call is immediate; the interval is measured from call start, so fetch and processing time count toward it. Existing idle delays and throttle backoff still apply. The queue also applies the interval across batch-consumer calls. The value must be a non-negative integer; leaving it unset preserves existing polling behavior.

The interval is local to the queue or rebalancer instance and does not survive process restart or lease transfer. It paces SDK `send` calls, not physical retry attempts made inside the AWS SDK. Those attempts count against Kinesis limits too. Configure the client's retry policy (for example, `maxAttempts: 1`) or use an attempt-level limiter when a strict request budget is required. Other readers share the shard's throughput.

Shard discovery follows every `ListShards` page. A consumer drains a closed shard before recording a per-consumer completion marker in the configured checkpoint provider. By default, children become eligible once their listed parents have completed; `waitForParents: false` allows out-of-order consumption. Parents no longer present in Kinesis discovery are treated as expired. Existing sequence checkpoints remain unchanged.

Checkpoint providers must support arbitrary string keys and persist the separate `:shard-end` marker for each stream/shard namespace. Existing sequence-only checkpoints are resumed and drained; they are not assumed complete. Missing or failed checkpoint reads do not prove completion. A Kinesis stream remains subject to its retention period.

Shutdown stops acquisition and drains active consumers. Processors receive an abort signal and should propagate cancellation to downstream operations. A shutdown deadline bounds the caller's wait. Allow time to drain before terminating a worker.

Observe `onShardEvent` for completion, repeated failure and lease loss. Publishing can partially succeed when a later request fails. Use stable event IDs and tolerate redelivery.

<details>
<summary>Archived v1 examples and interfaces</summary>

## Features

- **Clean Architecture**: Constructor-based dependency injection with no global state
- **Multiple Queue Providers**: Kinesis, MongoDB, In-Memory, and Immediate queues
- **Pluggable Lock Providers**: Multiple shard lock providers for distributed coordination
- **TypeScript Support**: Full type definitions included
- **Named Exports**: Tree-shakable, explicit imports
- **Fail-Fast Design**: Required dependencies enforce proper configuration

## Installation

```bash
npm install @supergrowthai/mq
```

## Quick Start

```typescript
import {InMemoryQueue, BaseMessage} from '@supergrowthai/mq';

// 1. Create message queue instance
const messageQueue = new InMemoryQueue();

// 2. Register queues
messageQueue.register('email-queue');

// 3. Add messages
await messageQueue.addMessages('email-queue', [
    {
        _id: 'task-1',
        type: 'send-email',
        payload: {to: 'user@example.com', subject: 'Hello'},
        execute_at: new Date(),
        status: 'scheduled',
        retries: 0,
        created_at: new Date(),
        updated_at: new Date(),
        queue_id: 'email-queue',
        processing_started_at: new Date()
    }
]);

// 4. Process messages
await messageQueue.consumeMessagesStream('email-queue', async (queueId, messages) => {
    console.log(`Processing ${messages.length} messages from ${queueId}`);

    // Process your messages here
    for (const message of messages) {
        try {
            // Your message processing logic
            console.log(`Processing message: ${message.type}`);
            // Do something with message.payload
        } catch (error) {
            console.error('Message processing failed:', error);
        }
    }
});

// Optional: Process with AbortSignal for graceful shutdown
const abortController = new AbortController();
await messageQueue.consumeMessagesStream('email-queue', processor, abortController.signal);
```

## Queue Implementations

### InMemoryQueue

Fast in-memory queue for development and testing:

```typescript
import {InMemoryQueue} from '@supergrowthai/mq';

const messageQueue = new InMemoryQueue();
```

### ImmediateQueue

Executes tasks immediately without queueing:

```typescript
import {ImmediateQueue} from '@supergrowthai/mq';

const messageQueue = new ImmediateQueue();
```

### MongoDBQueue

Persistent queue using MongoDB with distributed locking:

```typescript
import {MongoDBQueue} from '@supergrowthai/mq';
import {CacheProvider} from 'memoose-js';
import {Collection} from 'mongodb';

// Extend MongoDBQueue to provide your own collection
class MyMongoDBQueue extends MongoDBQueue {
    constructor(cacheAdapter: CacheProvider<string>) {
        super(cacheAdapter);
    }

    get collection() {
        // Return your MongoDB collection
        return Promise.resolve(/* your collection */);
    }
}

const cacheAdapter: CacheProvider<string> = /* your cache implementation */;
const messageQueue = new MyMongoDBQueue(cacheAdapter);
```

### KinesisQueue

Distributed queue using AWS Kinesis for high throughput:

```typescript
import {KinesisQueue, IShardLockProvider, FileShardLockProvider} from '@supergrowthai/mq';

// Create shard lock provider
const shardLockProvider: IShardLockProvider = new FileShardLockProvider();

// Create Kinesis queue
const messageQueue = new KinesisQueue({
    shardLockProvider,
    instanceId: process.env.INSTANCE_ID || 'worker-1'
});
```

#### Adaptive Processing Strategy

`KinesisQueue` supports an optional `IAdaptiveStrategy` for dynamic batch size and backoff control per shard. The built-in `AIMDStrategy` (Additive Increase / Multiplicative Decrease) adjusts automatically based on success/failure rates:

```typescript
import {KinesisQueue, AIMDStrategy, FileShardLockProvider} from '@supergrowthai/mq';

const messageQueue = new KinesisQueue({
    shardLockProvider: new FileShardLockProvider(),
    instanceId: 'worker-1',
    adaptiveStrategy: new AIMDStrategy({
        minBatch: 10,           // Floor for batch size (default: 10)
        maxBatch: 500,          // Ceiling for batch size (default: 500)
        addStep: 10,            // Batch size increase per M successes (default: 10)
        decreaseFactor: 0.5,    // Batch size multiplier on failure (default: 0.5)
        backoffThreshold: 10,   // Consecutive errors before circuit-breaker (default: 10)
    })
});
```

Without a strategy, `KinesisQueue` uses fixed defaults. You can implement `IAdaptiveStrategy` for custom logic:

```typescript
import type {IAdaptiveStrategy, BatchResult, AdaptiveSnapshot} from '@supergrowthai/mq';

class MyStrategy implements IAdaptiveStrategy {
    getBatchSize(shardId: string): number { /* ... */ }
    getProcessingDelay(shardId: string): number { /* ... */ }
    shouldBackoff(shardId: string): boolean { /* ... */ }
    recordBatchResult(result: BatchResult): void { /* ... */ }
    getSnapshot(shardId?: string): AdaptiveSnapshot { /* ... */ }
}
```

## Shard Lock Providers

For Kinesis queues, you need to provide a shard lock provider:

### FileShardLockProvider

File-based locking for single-machine deployments:

```typescript
import {FileShardLockProvider} from '@supergrowthai/mq';

const shardLockProvider = new FileShardLockProvider('/tmp/kinesis-locks');
```

### MongoRedisShardLockProvider

Combined MongoDB and Redis-based locking for distributed deployments:

```typescript
import {MongoRedisShardLockProvider} from '@supergrowthai/mq';

const shardLockProvider = new MongoRedisShardLockProvider(
    mongoCollection,  // MongoDB collection for checkpoints
    redisClient      // Redis client for distributed locks
);
```

### RedisClusterShardLockProvider

Redis cluster-based locking for high-availability deployments:

```typescript
import {RedisClusterShardLockProvider} from '@supergrowthai/mq';

const shardLockProvider = new RedisClusterShardLockProvider(
    redisClusterClient  // Redis cluster client
);
```

### Custom Shard Lock Provider

Implement your own shard lock provider:

```typescript
import {IShardLockProvider} from '@supergrowthai/mq';

class CustomShardLockProvider implements IShardLockProvider {
    async acquireLock(key: string, value: any, lockTTLMs: number): Promise<boolean> {
        // Your implementation
        return true;
    }

    async setCheckpoint(shardId: string, sequenceNumber: string): Promise<void> {
        // Your implementation
    }

    async getCheckpoint(shardId: string): Promise<string | null> {
        // Your implementation
        return null;
    }

    async renewLock(shardId: string, lockTTLMs: number): Promise<void> {
        // Your implementation
    }

    async releaseLock(key: string, instanceId: string): Promise<void> {
        // Your implementation
    }

    async sendHeartbeat(streamId: string, instanceId: string, ttlMs: number): Promise<void> {
        // Your implementation
    }

    async getActiveInstances(streamId: string): Promise<string[]> {
        // Your implementation
        return [];
    }
}
```

## Message Processing

### Message Consumer Function

The message consumer function receives messages and processes them:

```typescript
import {MessageConsumer} from '@supergrowthai/mq';

const processor: MessageConsumer<any, any> = async (queueId: string, messages) => {
    for (const message of messages) {
        try {
            // Process your message
            await processMessage(message);
            console.log(`Processed message: ${message.type}`);
        } catch (error) {
            console.error('Message processing failed:', error);
        }
    }
};

// Use the processor
await messageQueue.consumeMessagesStream('my-queue', processor);

// With AbortSignal for cancellation
const abortController = new AbortController();
await messageQueue.consumeMessagesStream('my-queue', processor, abortController.signal);
```

### Batch Processing

Process a specific number of messages:

```typescript
await messageQueue.consumeMessagesBatch('my-queue', processor, 10);
console.log('Processed batch of messages successfully');
```

## Architecture Benefits

### No Global State

- All dependencies are injected via constructors
- No singletons or global variables
- Easy to test and mock

### Fail-Fast Design

- Required dependencies are enforced at compile time
- No optional parameters with defaults
- Clear error messages when dependencies are missing

### Clean Separation

- Queue implementations are separate from storage adapters
- Lock providers are pluggable
- Each component has a single responsibility

## Example: Production Setup

```typescript
import {MongoDBQueue, BaseMessage} from '@supergrowthai/mq';
import {RedisCacheProvider} from 'memoose-js';
import {Collection, MongoClient} from 'mongodb';

// Extend MongoDBQueue for production use
class ProductionMongoDBQueue extends MongoDBQueue {
    private mongoClient: MongoClient;
    private dbName: string;

    constructor(cacheProvider: RedisCacheProvider, mongoClient: MongoClient, dbName: string) {
        super(cacheProvider);
        this.mongoClient = mongoClient;
        this.dbName = dbName;
    }

    get collection(): Promise<Collection<BaseMessage>> {
        return Promise.resolve(
            this.mongoClient.db(this.dbName).collection<BaseMessage>('messages')
        );
    }
}

// Cache provider for distributed locking
const cacheProvider = new RedisCacheProvider('redis', {
    host: process.env.REDIS_HOST,
    port: parseInt(process.env.REDIS_PORT || '6379')
});

// MongoDB client
const mongoClient = new MongoClient(process.env.MONGODB_URI!);
await mongoClient.connect();

// Create queue with all dependencies
const messageQueue = new ProductionMongoDBQueue(
    cacheProvider,
    mongoClient,
    'myapp'
);

// Register your queues
messageQueue.register('email-queue');
messageQueue.register('image-processing-queue');

// Start processing
await messageQueue.consumeMessagesStream('email-queue', emailProcessor);
await messageQueue.consumeMessagesStream('image-processing-queue', imageProcessor);
```

## Queue Notifications

Implement queue event notifications for monitoring and logging:

```typescript
import {QueueNotifier, QueueStats, ErrorContext} from '@supergrowthai/mq';

const notifier: QueueNotifier = {
    async onShutdown(instanceId: string, stats: QueueStats) {
        console.log(`Queue ${stats.queueName} shutting down`);
        console.log(`Processed: ${stats.messagesProcessed}, Produced: ${stats.messagesProduced}`);
    },

    async onError(error: Error, context: ErrorContext) {
        console.error(`Error in ${context.operation}:`, error);
        // Send to monitoring service
    }
};

// Pass notifier when creating queue instances
const messageQueue = new KinesisQueue({
    shardLockProvider,
    instanceId: 'worker-1',
    notifier
});
```

## Queue Lifecycle Callbacks

Monitor queue events for health checks, metrics collection, and observability:

```typescript
import {IQueueLifecycleProvider, QueueInfo, ConsumerInfo} from '@supergrowthai/mq';

const lifecycleProvider: IQueueLifecycleProvider = {
    onMessagePublished(info: QueueInfo & { message_type: string; message_id?: string }) {
        console.log(`Message published: ${info.message_id} to ${info.queue_id}`);
    },

    onMessageConsumed(info: QueueInfo & { message_type: string; message_id?: string; age_ms: number }) {
        console.log(`Message consumed: ${info.message_id}, age: ${info.age_ms}ms`);
    },

    onConsumerConnected(info: ConsumerInfo) {
        console.log(`Consumer connected: ${info.consumer_id} (${info.consumer_type})`);
    },

    onConsumerDisconnected(info: ConsumerInfo & { reason: string }) {
        console.log(`Consumer disconnected: ${info.consumer_id}, reason: ${info.reason}`);
    },

    // Kinesis-specific: checkpoint events
    onConsumerCheckpoint(info: { consumer_id: string; shard_id: string; sequence_number: string }) {
        console.log(`Checkpoint: shard ${info.shard_id} at ${info.sequence_number}`);
    }
};

// Set lifecycle config on queue
const messageQueue = new InMemoryQueue();
messageQueue.setLifecycleConfig({
    lifecycleProvider,
    mode: 'async'  // 'sync' or 'async' (default: async)
});
```

### Unified Consumer Model

For Kinesis queues, individual shards are treated as sub-consumers:

```typescript
// Worker consumer
{
    consumer_id: 'memory-12345-1704067200',
        consumer_type
:
    'worker',
        queue_id
:
    'my-queue'
}

// Kinesis shard consumer
{
    consumer_id: 'shard-shardId-001',
        consumer_type
:
    'shard',
        queue_id
:
    'my-kinesis-stream',
        shard_id
:
    'shardId-001',
        parent_consumer_id
:
    'kinesis-worker-12345'
}
```

### QueueInfo Properties

| Property | Type   | Description                                          |
|----------|--------|------------------------------------------------------|
| queue_id | string | Queue identifier                                     |
| provider | string | Queue provider name ('memory', 'mongodb', 'kinesis') |

### ConsumerInfo Properties

| Property           | Type                | Description                            |
|--------------------|---------------------|----------------------------------------|
| consumer_id        | string              | Unique consumer identifier             |
| consumer_type      | 'worker' \| 'shard' | Type of consumer                       |
| queue_id           | string              | Queue being consumed                   |
| shard_id           | string?             | Kinesis shard ID (for shard consumers) |
| parent_consumer_id | string?             | Parent worker ID (for shard consumers) |

## TypeScript Support

Full TypeScript definitions are included:

```typescript
import {
    IMessageQueue,
    BaseMessage,
    MessageConsumer,
    IShardLockProvider,
    QueueName,
    QueueNotifier,
    AIMDStrategy
} from '@supergrowthai/mq';

import type {
    IAdaptiveStrategy,
    BatchResult,
    AdaptiveSnapshot
} from '@supergrowthai/mq';

// All interfaces are fully typed for excellent IDE support
```

### `BaseMessage` Fields

Messages include an optional `partition_key` field to override Kinesis partition routing:

```typescript
const message: BaseMessage = {
    type: 'process-order',
    payload: { orderId: '123', userId: 'u-456' },
    execute_at: new Date(),
    status: 'scheduled',
    created_at: new Date(),
    updated_at: new Date(),
    queue_id: 'order-queue',
    partition_key: 'u-456'  // Routes to same Kinesis shard for ordering
};
```

When `partition_key` is set, it overrides the default partition routing (which uses `message.type`). This is typically set by executor-level `getPartitionKey` in `@supergrowthai/tq` rather than manually.

## License

MIT

</details>
