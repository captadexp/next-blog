import type {QueueName} from '../../../core';

/** Spaces logical GetRecords calls within one process, independently per stream and shard. */
export class KinesisReadPacer {
    private readonly lastStarted = new Map<string, number>();

    constructor(private readonly intervalMs: number) {
        if (!Number.isSafeInteger(intervalMs) || intervalMs < 0) throw new Error('minReadIntervalMs must be a non-negative integer');
    }

    private key(streamId: QueueName, shardId: string): string {
        return JSON.stringify([streamId, shardId]);
    }

    async wait(streamId: QueueName, shardId: string, signal: AbortSignal): Promise<boolean> {
        const key = this.key(streamId, shardId);
        while (!signal.aborted) {
            const previous = this.lastStarted.get(key);
            if (previous === undefined) return true;
            const remaining = this.intervalMs - (performance.now() - previous);
            if (remaining <= 0) return true;
            await new Promise<void>(resolve => {
                const finish = () => {
                    clearTimeout(timer);
                    signal.removeEventListener('abort', finish);
                    resolve();
                };
                const timer = setTimeout(finish, Math.min(Math.ceil(remaining), 2_147_483_647));
                signal.addEventListener('abort', finish, {once: true});
                if (signal.aborted) finish();
            });
        }
        return false;
    }

    markStarted(streamId: QueueName, shardId: string): void {
        this.lastStarted.set(this.key(streamId, shardId), performance.now());
    }
}
