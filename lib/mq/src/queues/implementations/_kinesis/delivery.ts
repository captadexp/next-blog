import type {GetRecordsCommandOutput} from '@aws-sdk/client-kinesis';
import {EJSON} from 'bson';
import {acknowledgedIds, type BaseMessage} from '../../../core';
import {transformTask} from './task-transformer';

export type MalformedSink = (record: {id: string; data: Uint8Array; error: unknown}) => Promise<void>;

export async function decodeBatch<ID>(
    source: string,
    records: NonNullable<GetRecordsCommandOutput['Records']>,
    sink?: MalformedSink,
) {
    const messages: BaseMessage<ID>[] = [];
    const decoder = new TextDecoder();
    const ids: string[] = [];
    const isolated = new Set<string>();
    for (const record of records) {
        if (!record.SequenceNumber || !record.Data) throw new Error('Missing Kinesis record fields');
        const id = source + ':' + record.SequenceNumber;
        ids.push(id);
        try {
            const message = transformTask<ID>(EJSON.parse(decoder.decode(record.Data)));
            if (!message.type || !Number.isFinite(message.execute_at.getTime())) throw new Error('Invalid message');
            messages.push({...message, delivery_id: id});
        } catch (error) {
            if (!sink) throw error;
            await sink({id, data: record.Data, error});
            isolated.add(id);
        }
    }
    return {
        messages,
        prefix(result: unknown) {
            const ack = messages.length ? acknowledgedIds(result) : new Set<string>();
            const index = ids.findIndex((id) => !ack.has(id) && !isolated.has(id));
            return index < 0 ? records.length : index;
        },
    };
}
