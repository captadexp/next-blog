import type {BarrierDecrementResult, IFlowBarrierProvider} from './IFlowBarrierProvider.js';
import type {FlowStepResult} from './types.js';

export interface FlowBarrierRedisClient {
    eval(script: string, numberOfKeys: number, ...args: string[]): Promise<unknown>;
    hgetall(key: string): Promise<Record<string, string>>;
}

const INIT = `
if redis.call('EXISTS', KEYS[1], KEYS[2]) > 0 then return 0 end
redis.call('HSET', KEYS[1], 'state', 'active', 'remaining', ARGV[1], 'total', ARGV[1], 'started_at', ARGV[2])
return 1`;

const COMPLETE = `
if redis.call('HGET', KEYS[1], 'state') ~= 'active' then
  if ARGV[2] ~= '' and redis.call('HGET',KEYS[1],'pending') == ARGV[2] then return 0 end
  return -1
end
local added = 0
local total = tonumber(redis.call('HGET', KEYS[1], 'total'))
if not total then return redis.error_reply('invalid flow barrier') end
for i = 4, #ARGV, 2 do
  local index = tonumber(string.sub(ARGV[i], 6))
  if not index or index < 0 or index >= total then return redis.error_reply('invalid flow step index') end
end
for i = 4, #ARGV, 2 do
  added = added + redis.call('HSETNX', KEYS[1], ARGV[i], ARGV[i + 1])
end
local remaining = redis.call('HINCRBY', KEYS[1], 'remaining', -added)
if remaining <= 0 or ARGV[3] == 'abort' then
  remaining = 0
  redis.call('HSET', KEYS[1], 'remaining', '0', 'state', ARGV[3] == 'abort' and 'aborted' or 'complete')
  if ARGV[2] ~= '' then
    redis.call('HSET',KEYS[1],'pending',ARGV[2])
    redis.call('PERSIST',KEYS[1])
    return 0
  end
  redis.call('SET', KEYS[2], redis.call('HGET', KEYS[1], 'state'))
  redis.call('EXPIRE', KEYS[1], ARGV[1])
else
  redis.call('PERSIST', KEYS[1])
end
return remaining`;

export class RedisFlowBarrierProvider implements IFlowBarrierProvider {
    constructor(private readonly redis: FlowBarrierRedisClient, private readonly ttlSeconds: number) {
        if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1) throw new Error('Flow TTL must be a positive integer');
    }

    private key(flowId: string): string {
        if (!flowId) throw new Error('Flow ID is required');
        return `tq:flow:barrier:{${encodeURIComponent(flowId)}}`;
    }

    private evaluate(script: string, flowId: string, ...args: string[]) {
        const key = this.key(flowId);
        return this.redis.eval(script, 2, key, key + ':terminal', ...args);
    }

    async initBarrier(flowId: string, totalSteps: number): Promise<void> {
        if (!Number.isSafeInteger(totalSteps) || totalSteps < 1) throw new Error('Flow requires at least one step');
        await this.evaluate(INIT, flowId, String(totalSteps), new Date().toISOString());
    }

    async batchDecrementAndCheck(flowId: string, results: FlowStepResult[], owner?: string, abort?: boolean): Promise<BarrierDecrementResult> {
        const args: string[] = [String(this.ttlSeconds), owner ?? '', abort ? 'abort' : 'continue'];
        for (const result of results) {
            if (!Number.isSafeInteger(result.step_index) || result.step_index < 0) throw new Error('Invalid flow step index');
            args.push(`step:${result.step_index}`, JSON.stringify(result));
        }
        const remaining = await this.evaluate(COMPLETE, flowId, ...args);
        if (typeof remaining !== 'number' || !Number.isSafeInteger(remaining)) throw new Error('Invalid flow barrier response');
        return {remaining};
    }

    async getStepResults(flowId: string): Promise<FlowStepResult[]> {
        const fields = await this.redis.hgetall(this.key(flowId));
        return Object.entries(fields).filter(([key]) => key.startsWith('step:')).map(([, value]) => {
            const parsed: unknown = JSON.parse(value);
            if (typeof parsed !== 'object' || parsed === null || !('step_index' in parsed) || typeof parsed.step_index !== 'number' ||
                !('status' in parsed) || (parsed.status !== 'success' && parsed.status !== 'fail')) throw new Error('Invalid stored flow step');
            const result: FlowStepResult = {step_index: parsed.step_index, status: parsed.status};
            if ('result' in parsed) result.result = parsed.result;
            if ('error' in parsed) {
                if (typeof parsed.error !== 'string') throw new Error('Invalid stored flow step error');
                result.error = parsed.error;
            }
            return result;
        }).sort((a, b) => a.step_index - b.step_index);
    }

    async markAborted(flowId: string, owner?: string): Promise<boolean> {
        return (await this.batchDecrementAndCheck(flowId, [], owner, true)).remaining === 0;
    }

    async confirmJoin(flowId: string, owner: string) {
        await this.evaluate(`
            if redis.call('HGET',KEYS[1],'pending') == ARGV[1] then
                redis.call('SET',KEYS[2],redis.call('HGET',KEYS[1],'state'))
                redis.call('HDEL',KEYS[1],'pending')
                redis.call('EXPIRE',KEYS[1],ARGV[2])
            end
            return 1`, flowId, owner, String(this.ttlSeconds));
    }

    async isComplete(flowId: string): Promise<boolean> {
        const state = await this.evaluate("return redis.call('GET',KEYS[2]) or redis.call('HGET',KEYS[1],'state')", flowId);
        return state === 'complete';
    }

    async getStartedAt(flowId: string): Promise<Date | null> {
        const value = (await this.redis.hgetall(this.key(flowId))).started_at;
        if (value === undefined) return null;
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) throw new Error('Invalid flow start time');
        return date;
    }
}
