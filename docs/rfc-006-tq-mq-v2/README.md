# TQ and MQ v2 rollout

Upgrade the producer, workers, task adapter, MQ adapter and flow provider together. A v1 worker can acknowledge a delivery without writing a v2 outcome. Keep the versions on separate queues during a staged rollout.

## Cutover

1. Stop producers. Drain v1 deliveries, finish or reconcile active flows and stop v1 workers. Verify closed Kinesis shards have been drained. Snapshot tasks, deliveries, checkpoints and barriers.
2. Inventory pending tasks. For MongoDB, set `MONGO_URI` and run the first command below. Check the database and collection names. Resolve missing retry budgets before applying. The CLI uses zero when no budget was stored. Use `migrateV1Tasks` with an explicit `retries` callback for executor-specific budgets.
3. Apply only after reviewing the inventory. The CLI checks for scheduled or processing deliveries and unresolved flows and creates indexes. It cannot verify that external producers or Kinesis readers have stopped.
4. Start a v2 worker on an isolated queue. Check duplicate delivery, poison isolation, queue lag and lease recovery. Enable producers once those checks pass.

```sh
bun lib/tq/scripts/migrate-mongo.ts DATABASE TASKS DELIVERIES
bun lib/tq/scripts/migrate-mongo.ts DATABASE TASKS DELIVERIES --apply --drained
```

The migration preserves terminal rows and recorded retry counts. Processing rows become scheduled because v1 cannot prove whether the executor started. Reconcile ambiguous external side effects using business idempotency keys. Rerunning skips rows with a v2 revision.

Prisma users should adapt [the fixture schema](../../lib/tq/integration/schema.prisma) and run the migration over their own cursor. Keep delivery IDs unique independently of task IDs. Provision indexes for due work and expired leases. A custom storage adapter must reject partial inserts, scan by queue and state, and atomically compare status, revision and any lease guard in `transition`. A bulk insert can fail after some rows have been written. Reconcile by ID before submitting again.

For Kinesis, keep sequence checkpoints and separate end markers. Custom checkpoint providers must fence writes by ownership. MongoRedis implementations must install and check the generation in the checkpoint store. Preserve Redis barrier state until every pending join is confirmed.

## Recovery requirements

- Include nullable `origin_id` in both Prisma models before enabling workers. It identifies the delivery, join or parent attempt that created a durable task. Direct MQ producers should supply a stable task ID. Replaying the same notice can reuse the stored task. A different origin with that ID is a conflict and requires reconciliation.
- Migration resolves SQL null retry values before scheduling. Explicit zero remains zero. The default retry delay is 2,000 ms.
- Configure the same flow barrier on each participating worker. Redis retains unfinished barriers and a terminal marker per completed or aborted flow. The configured TTL applies to finished result data after join confirmation. Budget for these keys and remove markers only after all related deliveries, timeouts and replay windows have passed.
- With Kinesis, leave `processorTimeoutMs` unset to use TQ execution deadlines. An explicit stream batch timeout must exceed each execution deadline and allow for queue waits, sequential work and persistence. Batch-only readers do not join the streaming worker pool.
- On cancellation, a locked callback retains its resource while it settles. During forced shutdown renewal stops and the lease expires. Keep downstream idempotency keys or fencing in place for worker death, lease loss and callbacks that ignore cancellation.

To roll back, stop v2 producers and workers, reconcile side effects and pending v2 deliveries, and restore a consistent snapshot before restarting v1. Restoring a database cannot undo an external payment.

## Verification

Build MQ before TQ. Run the focused tests from the repository root. The recovery tests launch disposable MongoDB and Redis processes. The Prisma runner installs its dependencies in a temporary directory.

```sh
bun test lib/tq/src/test/{v2-recovery,mongo-claims,redis-flow-barrier}.test.ts
bun test lib/mq/src/test/{delivery-v2,kinesis-batching}.test.ts
bash lib/tq/integration/run-prisma.sh
bun lib/tq/bench/events.ts
WORKERS=2 SECONDS_TO_RUN=60 node lib/tq/bench/soak.mjs
```

The benchmarks use local transports. Measure latency, throughput, redelivery and recovery under production-like network and database load before setting capacity. For an AWS smoke test, use a dedicated empty stream. Set `MQ_TEST_QUEUE` to its base name and `MQ_TEST_CONFIRM` to the environment-qualified stream name. Running `node lib/mq/integration/kinesis.mjs` writes a canary.
