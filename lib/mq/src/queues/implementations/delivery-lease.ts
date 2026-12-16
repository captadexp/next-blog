import {acknowledgedIds, type BaseMessage, type MessageConsumer} from '../../core';

const leaseMs = 30000;
const redeliveryMs = 1000;

export function deliveryUntil() {
    return new Date(Date.now() + leaseMs);
}

export async function processClaimed<ID, Key>(
    consumer: string,
    messages: (BaseMessage<ID> & {delivery_id: string})[],
    keys: Key[],
    processor: MessageConsumer<ID>,
    update: (keys: Key[], patch: Partial<BaseMessage<ID>>) => Promise<number>,
) {
    const controller = new AbortController();
    const timer = setInterval(async () => {
        try {
            const renewed = await update(keys, {delivery_until: deliveryUntil()});
            if (renewed !== keys.length) controller.abort();
        } catch {
            controller.abort();
        }
    }, leaseMs / 3);
    let ack = new Set<string>();
    try {
        const outcome = await processor(consumer, messages, controller.signal);
        if (!controller.signal.aborted) ack = acknowledgedIds(outcome);
    } finally {
        clearInterval(timer);
        const done: Key[] = [];
        const retry: Key[] = [];
        for (const [index, key] of keys.entries()) {
            if (ack.has(messages[index].delivery_id)) done.push(key);
            else retry.push(key);
        }
        if (done.length) await update(done, {status: 'executed', updated_at: new Date()});
        if (retry.length) await update(retry, {status: 'scheduled', execute_at: new Date(Date.now() + redeliveryMs)});
    }
}
