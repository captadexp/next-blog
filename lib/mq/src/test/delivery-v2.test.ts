import {test, expect} from 'bun:test';
import {decodeBatch} from '../queues/implementations/_kinesis/delivery';
import {acknowledgeAll} from '../core';

function record(sequence: string, valid = true) {
    const now = new Date();
    return {
        SequenceNumber: sequence,
        PartitionKey: 'key',
        Data: new TextEncoder().encode(
            valid
                ? JSON.stringify({type: 'task', created_at: now, updated_at: now, execute_at: now, payload: {}})
                : 'invalid',
        ),
    };
}

test('Kinesis advances only through a contiguous acknowledged prefix', async () => {
    const batch = await decodeBatch('events:s1', [record('1'), record('2'), record('3')]);
    expect(batch.prefix({acknowledged: ['events:s1:1', 'events:s1:3'], retry: ['events:s1:2']})).toBe(1);
    expect(batch.prefix({acknowledged: ['events:s1:1'], retry: ['events:s1:1']})).toBe(0);
    expect(() => batch.prefix(undefined)).toThrow();
    expect(batch.prefix(acknowledgeAll(batch.messages))).toBe(3);
});

test('malformed record needs successful quarantine before later records can advance', async () => {
    const records = [record('1', false), record('2')];
    await expect(decodeBatch('events:s1', records)).rejects.toThrow();
    await expect(
        decodeBatch('events:s1', records, async () => {
            throw new Error('offline');
        }),
    ).rejects.toThrow('offline');
    const isolated: string[] = [];
    const batch = await decodeBatch('events:s1', records, async (row) => {
        isolated.push(row.id);
    });
    expect(isolated).toEqual(['events:s1:1']);
    expect(batch.messages).toHaveLength(1);
    expect(batch.prefix(acknowledgeAll(batch.messages))).toBe(2);
});
