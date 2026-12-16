export interface TaskLease {
    renew(): Promise<boolean>;
    release(): Promise<void>;
}
export interface ITaskLockProvider {
    acquire(key: string, ttlMs: number): Promise<TaskLease | null>;
}

export class MemoryTaskLockProvider implements ITaskLockProvider {
    private owners = new Map<string, {until: number}>();
    async acquire(key: string, ttlMs: number) {
        if ((this.owners.get(key)?.until ?? 0) > Date.now()) return null;
        const owner = {until: Date.now() + ttlMs};
        this.owners.set(key, owner);
        return {
            renew: async () => {
                if (this.owners.get(key) !== owner || owner.until <= Date.now()) return false;
                owner.until = Date.now() + ttlMs;
                return true;
            },
            release: async () => {
                if (this.owners.get(key) === owner) this.owners.delete(key);
            },
        };
    }
}

export class RedisTaskLockProvider implements ITaskLockProvider {
    constructor(
        private redis: {
            eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
        },
    ) {}
    async acquire(key: string, ttlMs: number) {
        const token = crypto.randomUUID();
        const run = (script: string) => this.redis.eval(script, 1, 'tq:resource:' + key, token, String(ttlMs));
        if (!(await run("return redis.call('SET',KEYS[1],ARGV[1],'NX','PX',ARGV[2])"))) return null;
        const check = "if redis.call('GET',KEYS[1]) ~= ARGV[1] then return 0 end ";
        return {
            renew: async () => (await run(check + "return redis.call('PEXPIRE',KEYS[1],ARGV[2])")) === 1,
            release: async () => {
                await run(check + "return redis.call('DEL',KEYS[1])");
            },
        };
    }
}
